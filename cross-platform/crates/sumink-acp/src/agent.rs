use crate::{
    config::Target,
    connection::{Connection, WorkDir},
    *,
};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StateLock},
    time::Duration,
};
use tokio::sync::{oneshot, Mutex};

pub struct AcpAgent {
    conn: Connection,
    init: Value,
    /// The agent's own empty folder: the `cwd` of its process and of every session without a
    /// sandbox.
    cwd: PathBuf,
}

fn list(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}
fn values(v: &Value, key: &str) -> Vec<AcpConfigValue> {
    let mut result = Vec::new();
    for item in list(v) {
        if let Some(value) = item[key].as_str() {
            result.push(AcpConfigValue {
                value: value.into(),
                name: item["name"].as_str().unwrap_or(value).into(),
            });
        } else {
            result.extend(values(&item["options"], key));
        }
    }
    result
}
fn option(opts: &Value, model: bool) -> Option<&Value> {
    list(opts).find(|o| {
        let Some(id) = o["id"].as_str() else {
            return false;
        };
        if o["type"].as_str().unwrap_or("select") != "select" {
            return false;
        }
        if model {
            id == "model" || o["category"] == "model"
        } else {
            o["category"] == "thought_level"
                || matches!(
                    id,
                    "thought_level" | "reasoning_effort" | "effort" | "thinking_level"
                )
        }
    })
}
fn levels(opts: &Value) -> Vec<AcpConfigValue> {
    option(opts, false)
        .map(|o| values(&o["options"], "value"))
        .unwrap_or_default()
}

/// `path` as a canonical folder strictly inside `$TMPDIR/Sumink-ACP/docs`, the only place an agent
/// may be given read access to.
pub fn canonical_sandbox(path: &Path) -> Result<PathBuf, AcpError> {
    let temp = std::env::temp_dir()
        .canonicalize()
        .map_err(|_| AcpError::InvalidSandbox)?;
    let docs = temp.join("Sumink-ACP").join("docs");
    let base = docs.canonicalize().map_err(|_| AcpError::InvalidSandbox)?;
    let root = path.canonicalize().map_err(|_| AcpError::InvalidSandbox)?;
    if base != docs || !root.is_dir() || root == base || !root.starts_with(&base) {
        return Err(AcpError::InvalidSandbox);
    }
    Ok(root)
}

impl AcpAgent {
    pub async fn launch(target: &AcpTargetRequest) -> Result<Arc<Self>, AcpError> {
        Self::start(&Target::try_from(target)?).await
    }
    pub(crate) async fn start(target: &Target) -> Result<Arc<Self>, AcpError> {
        let work = WorkDir::create()?;
        let cwd = work.path().to_path_buf();
        let conn = Connection::launch(target, work)?;
        let hello = json!({
            "protocolVersion": 1,
            "clientCapabilities": {"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false},
            "clientInfo": {"name": "Sumink", "version": "1.0"}
        });
        let init = tokio::time::timeout(Duration::from_secs(60), conn.request("initialize", hello))
            .await
            .map_err(|_| AcpError::LaunchFailed("initialize 超时".into()))??;
        if init
            .pointer("/agentCapabilities/sessionCapabilities/close")
            .is_some()
        {
            conn.enable_session_close();
        }
        Ok(Arc::new(Self { conn, init, cwd }))
    }
    pub(crate) fn alive(&self) -> bool {
        self.conn.alive()
    }
    pub fn shutdown(&self) {
        self.conn.stop();
    }
    pub(crate) async fn wait_stopped(&self) {
        self.conn.wait_stopped().await;
    }
    async fn request_session(&self, params: Value) -> Result<Value, AcpError> {
        let mut pending = PendingSession {
            conn: &self.conn,
            reply: self.conn.start("session/new", params)?,
        };
        (&mut pending.reply)
            .await
            .map_err(|_| AcpError::Cancelled)?
    }
    async fn new_session(
        self: &Arc<Self>,
        sandbox: Option<PathBuf>,
    ) -> Result<(AcpSession, Value), AcpError> {
        let params = json!({"cwd":sandbox.as_deref().unwrap_or(&self.cwd),"mcpServers":[]});
        let result = match self.request_session(params.clone()).await {
            Err(AcpError::Rpc { code: -32000, .. }) => {
                let method = self.init["authMethods"][0]["id"]
                    .as_str()
                    .ok_or(AcpError::AuthenticationRequired)?;
                self.conn
                    .request("authenticate", json!({"methodId":method}))
                    .await
                    .map_err(|_| AcpError::AuthenticationRequired)?;
                self.request_session(params)
                    .await
                    .map_err(|_| AcpError::AuthenticationRequired)?
            }
            other => other?,
        };
        let id = result["sessionId"].as_str().ok_or_else(|| AcpError::Rpc {
            method: "session/new".into(),
            code: 0,
            message: "缺少 sessionId".into(),
        })?;
        self.conn.register_session(id, sandbox)?;
        Ok((
            AcpSession {
                id: id.into(),
                agent: self.clone(),
                active: Mutex::new(()),
                prompting: StateLock::new(false),
                closing: CancellationToken::new(),
            },
            result,
        ))
    }
    pub async fn open_session(
        self: &Arc<Self>,
        model: &str,
        thought_level: &str,
    ) -> Result<AcpSession, AcpError> {
        self.open_session_in(model, thought_level, None).await
    }
    pub async fn open_session_in(
        self: &Arc<Self>,
        model: &str,
        thought_level: &str,
        sandbox_root: Option<&Path>,
    ) -> Result<AcpSession, AcpError> {
        let sandbox = sandbox_root.map(canonical_sandbox).transpose()?;
        let (session, result) = self.new_session(sandbox).await?;
        let mut opts = result["configOptions"].clone();
        if !model.is_empty() {
            if let Some(o) = option(&opts, true) {
                if let Some(updated) = session.set_option(o, model, true).await? {
                    opts = updated;
                }
            } else if let Some(legacy) = result.get("models") {
                if legacy["currentModelId"] != model {
                    if !values(&legacy["availableModels"], "modelId")
                        .iter()
                        .any(|v| v.value == model)
                    {
                        return Err(AcpError::UnknownOption(model.into()));
                    }
                    self.conn
                        .request(
                            "session/set_model",
                            json!({"sessionId":session.id,"modelId":model}),
                        )
                        .await?;
                }
            }
        }
        if let Some(o) = option(&opts, false) {
            session.set_option(o, thought_level, false).await?;
        }
        Ok(session)
    }
    pub async fn model_catalog(self: &Arc<Self>) -> Result<AcpModelCatalog, AcpError> {
        let (session, result) = self.new_session(None).await?;
        let opts = &result["configOptions"];
        let mut cat = AcpModelCatalog::default();
        if let Some(o) = option(opts, true) {
            cat.models = values(&o["options"], "value");
            cat.default_model = o["currentValue"].as_str().unwrap_or_default().into();
            cat.thought_levels
                .insert(cat.default_model.clone(), levels(opts));
            for m in &cat.models {
                if m.value == cat.default_model {
                    continue;
                }
                match session.switch(o, &m.value).await {
                    Ok(r) => {
                        cat.thought_levels
                            .insert(m.value.clone(), levels(&r["configOptions"]));
                    }
                    Err(AcpError::Rpc { .. }) => continue,
                    Err(e) => return Err(e),
                }
            }
        } else if let Some(legacy) = result.get("models") {
            cat.models = values(&legacy["availableModels"], "modelId");
            cat.default_model = legacy["currentModelId"].as_str().unwrap_or_default().into();
            let levels = levels(opts);
            if !levels.is_empty() {
                for m in &cat.models {
                    cat.thought_levels.insert(m.value.clone(), levels.clone());
                }
            }
        }
        Ok(cat)
    }
}

pub struct AcpSession {
    id: String,
    agent: Arc<AcpAgent>,
    active: Mutex<()>,
    prompting: StateLock<bool>,
    closing: CancellationToken,
}
impl Drop for AcpSession {
    fn drop(&mut self) {
        self.close();
    }
}
impl AcpSession {
    async fn switch(&self, opt: &Value, value: &str) -> Result<Value, AcpError> {
        self.agent
            .conn
            .request(
                "session/set_config_option",
                json!({"sessionId":self.id,"configId":opt["id"],"value":value}),
            )
            .await
    }
    async fn set_option(
        &self,
        opt: &Value,
        value: &str,
        strict: bool,
    ) -> Result<Option<Value>, AcpError> {
        if value.is_empty() || opt["currentValue"] == value {
            return Ok(None);
        }
        if !values(&opt["options"], "value")
            .iter()
            .any(|v| v.value == value)
        {
            return if strict {
                Err(AcpError::UnknownOption(value.into()))
            } else {
                Ok(None)
            };
        }
        Ok(self
            .switch(opt, value)
            .await?
            .get("configOptions")
            .filter(|v| list(v).next().is_some())
            .cloned())
    }
    pub fn close(&self) {
        let mut prompting = self.prompting.lock().unwrap();
        if self.closing.is_cancelled() {
            return;
        }
        self.agent.conn.unregister_session(&self.id);
        self.closing.cancel();
        if *prompting {
            self.agent
                .conn
                .notify("session/cancel", json!({"sessionId": self.id}));
            self.agent.conn.take_text(&self.id);
            *prompting = false;
        }
        self.agent.conn.close_remote_session(&self.id);
    }
    pub async fn turn(
        &self,
        parts: Vec<PromptPart>,
        cancel_token: CancellationToken,
    ) -> Result<String, AcpError> {
        let _turn = tokio::select! {
            biased;
            _ = cancel_token.cancelled() => return Err(AcpError::Cancelled),
            _ = self.closing.cancelled() => return Err(AcpError::Cancelled),
            guard = self.active.lock() => guard,
        };
        let supports_image = self
            .agent
            .init
            .pointer("/agentCapabilities/promptCapabilities/image")
            .and_then(Value::as_bool)
            != Some(false);
        let mut prompt = Vec::with_capacity(parts.len());
        for p in parts {
            prompt.push(match p {
                PromptPart::Text { text } => json!({"type":"text","text":text}),
                PromptPart::Png { data_base64 } if supports_image => {
                    json!({"type":"image","mimeType":"image/png","data":data_base64})
                }
                PromptPart::Png { .. } => return Err(AcpError::ImageNotSupported),
            });
        }
        let conn = &self.agent.conn;
        let response = {
            let mut prompting = self.prompting.lock().unwrap();
            if self.closing.is_cancelled() || cancel_token.is_cancelled() {
                return Err(AcpError::Cancelled);
            }
            conn.collect(&self.id);
            let response = conn.start(
                "session/prompt",
                json!({"sessionId":self.id,"prompt":prompt}),
            );
            if response.is_err() {
                conn.take_text(&self.id);
            }
            let rx = response?;
            *prompting = true;
            rx
        };
        let mut pending = PendingTurn {
            session: self,
            armed: true,
        };
        let result = tokio::select! {
            biased;
            _=cancel_token.cancelled()=>return Err(AcpError::Cancelled),
            _=self.closing.cancelled()=>return Err(AcpError::Cancelled),
            result=response=>result.map_err(|_|AcpError::Cancelled)?,
        };
        pending.armed = false;
        let mut prompting = self.prompting.lock().unwrap();
        *prompting = false;
        if self.closing.is_cancelled() {
            return Err(AcpError::Cancelled);
        }
        let text = conn.take_text(&self.id);
        match result?["stopReason"].as_str() {
            Some("cancelled") => Err(AcpError::Cancelled),
            Some("refusal") => Err(AcpError::Refused),
            _ if text.trim().is_empty() => Err(AcpError::EmptyReply),
            _ => Ok(text),
        }
    }
}

// A `session/new` on its way. Dropped by a cancelled request, it closes the session the agent may
// already have answered with; `dispatch` closes one that is answered later.
struct PendingSession<'a> {
    conn: &'a Connection,
    reply: oneshot::Receiver<Result<Value, AcpError>>,
}
impl Drop for PendingSession<'_> {
    fn drop(&mut self) {
        self.reply.close();
        if let Ok(Ok(result)) = self.reply.try_recv() {
            if let Some(id) = result["sessionId"].as_str() {
                self.conn.close_remote_session(id);
            }
        }
    }
}

// A dropped HTTP/IPC future also cancels the agent's in-flight turn.
struct PendingTurn<'a> {
    session: &'a AcpSession,
    armed: bool,
}
impl Drop for PendingTurn<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.session.close();
        }
    }
}
