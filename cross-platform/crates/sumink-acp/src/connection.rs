use crate::{
    config::{search_path, Target},
    AcpError, CancellationToken,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{mpsc, oneshot},
};

type Reply = Result<Value, AcpError>;
type Waiter = oneshot::Sender<Reply>;
#[derive(Default)]
struct State {
    serial: u64,
    pending: HashMap<u64, (String, Waiter)>,
    chunks: HashMap<String, String>,
    sessions: HashMap<String, Option<PathBuf>>,
    /// The agent advertised `session/close`.
    closes_sessions: bool,
    failure: Option<AcpError>,
}

/// An empty folder of its own for one agent process (`$TMPDIR/Sumink-ACP/work/<uuid>`), deleted
/// once the process is gone. Agents take their working directory for the project they may read, so
/// it must never contain the reference copies under `$TMPDIR/Sumink-ACP/docs`.
pub(crate) struct WorkDir(PathBuf);

impl WorkDir {
    pub fn create() -> Result<Self, AcpError> {
        let dir = std::env::temp_dir()
            .join("Sumink-ACP")
            .join("work")
            .join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&dir).map_err(|e| AcpError::LaunchFailed(e.to_string()))?;
        Ok(Self(dir))
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for WorkDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(crate) struct Connection {
    state: Arc<Mutex<State>>,
    out: mpsc::UnboundedSender<Value>,
    stop: CancellationToken,
    finished: CancellationToken,
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

impl Connection {
    pub fn launch(target: &Target, cwd: WorkDir) -> Result<Self, AcpError> {
        let mut cmd = Command::new(&target.path);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let path = std::env::join_paths(search_path())
            .map_err(|e| AcpError::LaunchFailed(e.to_string()))?;
        let mut child = cmd
            .args(&target.args)
            .env("PATH", path)
            .current_dir(cwd.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| AcpError::LaunchFailed(format!("{}: {e}", target.path.display())))?;
        let mut input = child.stdin.take().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut stderr = child.stderr.take().unwrap();
        let tail = Arc::new(Mutex::new(Vec::new()));
        let buffer = tail.clone();
        let mut err_task = tokio::spawn(async move {
            let mut buf = [0; 4096];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let mut tail = buffer.lock().unwrap();
                tail.extend_from_slice(&buf[..n]);
                let excess = tail.len().saturating_sub(4096);
                tail.drain(..excess);
            }
        });
        let (out, mut queue) = mpsc::unbounded_channel::<Value>();
        let state = Arc::new(Mutex::new(State::default()));
        let stop = CancellationToken::new();
        let writer = tokio::spawn(async move {
            while let Some(msg) = queue.recv().await {
                let mut line = serde_json::to_vec(&msg).unwrap();
                line.push(b'\n');
                if input.write_all(&line).await.is_err() {
                    break;
                }
            }
        });
        let reader_state = state.clone();
        let responses = out.clone();
        let shutdown = stop.clone();
        let finished = CancellationToken::new();
        let done = finished.clone();
        tokio::spawn(async move {
            let read = async {
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Ok(msg) = serde_json::from_str::<Value>(&line) {
                        dispatch(msg, &mut reader_state.lock().unwrap(), &responses);
                    }
                }
            };
            let mut writer = writer;
            tokio::select! { _ = shutdown.cancelled()=>{}, _ = read=>{}, _ = &mut writer=>{} }
            writer.abort();
            let _ = child.start_kill();
            let _ = child.wait().await;
            if tokio::time::timeout(Duration::from_millis(200), &mut err_task)
                .await
                .is_err()
            {
                err_task.abort();
            }
            // Only now: Windows refuses to delete a folder a process works in.
            drop(cwd);
            let error =
                AcpError::AgentExited(String::from_utf8_lossy(&tail.lock().unwrap()).into_owned());
            let mut state = reader_state.lock().unwrap();
            state.failure = Some(error.clone());
            for (_, (_, reply)) in state.pending.drain() {
                let _ = reply.send(Err(error.clone()));
            }
            done.cancel();
        });
        Ok(Self {
            state,
            out,
            stop,
            finished,
        })
    }
    pub fn alive(&self) -> bool {
        !self.stop.is_cancelled() && self.state.lock().unwrap().failure.is_none()
    }
    pub fn stop(&self) {
        self.stop.cancel();
    }
    pub async fn wait_stopped(&self) {
        self.finished.cancelled().await;
    }
    pub fn start(&self, method: &str, params: Value) -> Result<oneshot::Receiver<Reply>, AcpError> {
        let (tx, rx) = oneshot::channel();
        let mut s = self.state.lock().unwrap();
        if let Some(err) = &s.failure {
            return Err(err.clone());
        }
        if self.stop.is_cancelled() {
            return Err(AcpError::Cancelled);
        }
        s.serial += 1;
        let id = s.serial;
        self.out
            .send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .map_err(|_| AcpError::AgentExited(String::new()))?;
        s.pending.insert(id, (method.into(), tx));
        Ok(rx)
    }
    pub async fn request(&self, method: &str, params: Value) -> Reply {
        self.start(method, params)?
            .await
            .map_err(|_| AcpError::Cancelled)?
    }
    pub fn notify(&self, method: &str, params: Value) {
        let _ = self
            .out
            .send(json!({"jsonrpc":"2.0","method":method,"params":params}));
    }
    /// The agent understands `session/close`, so a session nobody waits for any more gets closed.
    pub fn enable_session_close(&self) {
        self.state.lock().unwrap().closes_sessions = true;
    }
    pub fn close_remote_session(&self, id: &str) {
        if self.state.lock().unwrap().closes_sessions {
            let _ = self.start("session/close", json!({"sessionId": id}));
        }
    }
    pub fn register_session(&self, id: &str, sandbox: Option<PathBuf>) -> Result<(), AcpError> {
        let mut state = self.state.lock().unwrap();
        if state.sessions.contains_key(id) {
            return Err(AcpError::Rpc {
                method: "session/new".into(),
                code: 0,
                message: "重复的会话标识".into(),
            });
        }
        state.sessions.insert(id.into(), sandbox);
        Ok(())
    }
    pub fn unregister_session(&self, id: &str) {
        self.state.lock().unwrap().sessions.remove(id);
    }
    pub fn collect(&self, sid: &str) {
        self.state
            .lock()
            .unwrap()
            .chunks
            .insert(sid.into(), String::new());
    }
    pub fn take_text(&self, sid: &str) -> String {
        self.state
            .lock()
            .unwrap()
            .chunks
            .remove(sid)
            .unwrap_or_default()
    }
}

fn read_permitted(params: &Value, state: &State) -> bool {
    let Some(root) = params["sessionId"]
        .as_str()
        .and_then(|id| state.sessions.get(id))
        .and_then(Option::as_ref)
    else {
        return false;
    };
    let call = &params["toolCall"];
    if !matches!(
        call["kind"].as_str(),
        Some("read" | "search" | "glob" | "grep")
    ) {
        return false;
    }
    call["locations"].as_array().is_some_and(|locations| {
        !locations.is_empty()
            && locations.iter().all(|location| {
                let Some(path) = location["path"].as_str().map(Path::new) else {
                    return false;
                };
                if path.as_os_str().is_empty()
                    || path.components().any(|p| p == Component::ParentDir)
                {
                    return false;
                }
                root.join(path)
                    .canonicalize()
                    .is_ok_and(|target| target != *root && target.starts_with(root))
            })
    })
}

fn permission_choice<'a>(params: &'a Value, state: &State) -> Option<&'a str> {
    let options = params["options"].as_array()?;
    let kinds: &[&str] = if read_permitted(params, state) {
        &["allow_once", "reject_once", "reject_always"]
    } else {
        &["reject_once", "reject_always"]
    };
    kinds.iter().find_map(|kind| {
        options
            .iter()
            .filter(|option| option["kind"] == *kind)
            .find_map(|option| {
                let id = option["optionId"].as_str()?;
                // An ambiguous ID could select an option of a different kind.
                (!id.is_empty() && options.iter().filter(|o| o["optionId"] == id).count() == 1)
                    .then_some(id)
            })
    })
}

fn dispatch(msg: Value, state: &mut State, out: &mpsc::UnboundedSender<Value>) {
    let p = &msg["params"];
    if let Some(method) = msg["method"].as_str() {
        if let Some(id) = msg.get("id") {
            let reply = if method == "session/request_permission" {
                let outcome = permission_choice(p, state)
                    .map(|id| json!({"outcome":"selected","optionId":id}))
                    .unwrap_or(json!({"outcome":"cancelled"}));
                json!({"jsonrpc":"2.0","id":id,"result":{"outcome":outcome}})
            } else {
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Unsupported client method"}})
            };
            let _ = out.send(reply);
        } else if method == "session/update"
            && p["update"]["sessionUpdate"] == "agent_message_chunk"
            && p["update"]["content"]["type"] == "text"
        {
            if let (Some(sid), Some(text)) = (
                p["sessionId"].as_str(),
                p["update"]["content"]["text"].as_str(),
            ) {
                if let Some(buf) = state.chunks.get_mut(sid) {
                    buf.push_str(text);
                }
            }
        }
    } else if let Some((method, tx)) = msg["id"].as_u64().and_then(|id| state.pending.remove(&id)) {
        let opened = method == "session/new";
        let result = if let Some(err) = msg.get("error") {
            Err(AcpError::Rpc {
                method,
                code: err["code"].as_i64().unwrap_or(0),
                message: err["message"].as_str().unwrap_or("未知错误").into(),
            })
        } else {
            Ok(msg["result"].clone())
        };
        let unread = tx.send(result).err();
        // The request was cancelled before the agent answered: do not leave its session open.
        if let (true, Some(Ok(result))) = (opened && state.closes_sessions, unread) {
            if let Some(sid) = result["sessionId"].as_str() {
                state.serial += 1;
                let _ = out.send(json!({"jsonrpc":"2.0","id":state.serial,"method":"session/close","params":{"sessionId":sid}}));
            }
        }
    }
}
