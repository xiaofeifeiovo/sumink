use crate::{
    config::{self, Target},
    *,
};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio::sync::OnceCell;
use uuid::Uuid;

#[derive(Default)]
struct Slot {
    agent: OnceCell<Arc<AcpAgent>>,
    stop: CancellationToken,
}
impl Slot {
    fn stop(&self) {
        self.stop.cancel();
        if let Some(agent) = self.agent.get() {
            agent.shutdown();
        }
    }
    /// A request cut short because its agent was stopped on purpose is cancelled, not a crash.
    fn failure(&self, error: AcpError) -> AcpError {
        if self.stop.is_cancelled() {
            AcpError::Cancelled
        } else {
            error
        }
    }
}
#[derive(Default)]
struct Registry {
    agents: HashMap<(Target, Option<PathBuf>), Arc<Slot>>,
    conversations: HashMap<String, (Arc<Slot>, Arc<AcpSession>)>,
}
impl Registry {
    fn clean(
        &mut self,
        keep: impl Fn(&Target, Option<&Path>, &Slot) -> bool,
    ) -> Vec<Arc<AcpAgent>> {
        let mut retired = Vec::new();
        self.agents.retain(|(target, sandbox), slot| {
            if keep(target, sandbox.as_deref(), slot) {
                true
            } else {
                slot.stop();
                retired.extend(slot.agent.get().cloned());
                false
            }
        });
        self.conversations.retain(|_, (slot, session)| {
            if slot.stop.is_cancelled() {
                session.close();
                false
            } else {
                true
            }
        });
        retired
    }
}
#[derive(Default)]
pub struct AcpPool {
    registry: Mutex<Registry>,
}
impl AcpPool {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn presets(&self) -> Vec<AcpPresetDto> {
        config::default_presets()
    }
    async fn agent(
        &self,
        req: AcpTargetRequest,
        sandbox: Option<&Path>,
    ) -> Result<(Arc<Slot>, Arc<AcpAgent>), AcpError> {
        let key = Target::try_from(&req)?;
        let slot = {
            let mut state = self.registry.lock().unwrap();
            state.clean(|_, _, s| s.agent.get().is_none_or(|a| a.alive()));
            state
                .agents
                .entry((key.clone(), sandbox.map(Path::to_path_buf)))
                .or_default()
                .clone()
        };
        let agent = tokio::select! {
            biased;
            _=slot.stop.cancelled()=>return Err(AcpError::Cancelled),
            result=slot.agent.get_or_try_init(||AcpAgent::start(&key))=>result?.clone(),
        };
        if slot.stop.is_cancelled() {
            agent.shutdown();
            return Err(AcpError::Cancelled);
        }
        Ok((slot, agent))
    }
    pub async fn catalog(&self, target: AcpTargetRequest) -> Result<AcpModelCatalog, AcpError> {
        self.agent(target, None).await?.1.model_catalog().await
    }
    async fn session(
        &self,
        target: AcpTargetRequest,
        model: &str,
        thought_level: &str,
        sandbox_dir: Option<&str>,
    ) -> Result<(Arc<Slot>, AcpSession), AcpError> {
        let sandbox = sandbox_dir
            .map(Path::new)
            .map(agent::canonical_sandbox)
            .transpose()?;
        let (slot, agent) = self.agent(target, sandbox.as_deref()).await?;
        let session = agent
            .open_session_in(model, thought_level, sandbox.as_deref())
            .await
            .map_err(|e| slot.failure(e))?;
        Ok((slot, session))
    }
    pub async fn send(&self, req: AcpSendRequest) -> Result<String, AcpError> {
        let target = AcpTargetRequest {
            command: req.command,
            arguments: req.arguments,
        };
        let (slot, session) = self
            .session(
                target,
                &req.model,
                &req.thought_level,
                req.sandbox_dir.as_deref(),
            )
            .await?;
        session
            .turn(req.parts, CancellationToken::new())
            .await
            .map_err(|e| slot.failure(e))
    }
    pub async fn open_conversation(
        &self,
        req: AcpConversationOpenRequest,
    ) -> Result<String, AcpError> {
        let target = AcpTargetRequest {
            command: req.command,
            arguments: req.arguments,
        };
        let (slot, session) = self
            .session(
                target,
                &req.model,
                &req.thought_level,
                req.sandbox_dir.as_deref(),
            )
            .await?;
        let mut registry = self.registry.lock().unwrap();
        if slot.stop.is_cancelled() {
            return Err(AcpError::Cancelled);
        }
        let id = Uuid::new_v4().to_string();
        registry
            .conversations
            .insert(id.clone(), (slot, Arc::new(session)));
        Ok(id)
    }
    pub async fn send_conversation(
        &self,
        id: &str,
        parts: Vec<PromptPart>,
    ) -> Result<String, AcpError> {
        let session = self
            .registry
            .lock()
            .unwrap()
            .conversations
            .get(id)
            .map(|(_, s)| s.clone())
            .ok_or(AcpError::UnknownConversation)?;
        let result = session.turn(parts, CancellationToken::new()).await;
        if result.is_err() {
            let _ = self.close_conversation(id).await;
        }
        result
    }
    pub async fn close_conversation(&self, id: &str) -> Result<(), AcpError> {
        self.registry
            .lock()
            .unwrap()
            .conversations
            .remove(id)
            .ok_or(AcpError::UnknownConversation)?
            .1
            .close();
        Ok(())
    }
    pub async fn prune(&self, keeping: &[AcpTargetRequest]) {
        let keep: HashSet<_> = keeping
            .iter()
            .filter_map(|r| Target::try_from(r).ok())
            .collect();
        let retired = self
            .registry
            .lock()
            .unwrap()
            .clean(|k, _, _| keep.contains(k));
        for agent in retired {
            agent.wait_stopped().await;
        }
    }
    /// Stops every agent working in a sandbox at or below `dir` and waits for the processes to
    /// exit. Call it before deleting `dir`: each sandbox has agents of its own, which nothing else
    /// would ever stop, and Windows refuses to delete a folder a process works in.
    pub async fn release_sandboxes(&self, dir: &Path) {
        // Pool keys are canonical; `dir` itself may be gone already, its parent usually is not.
        let canonical = dir.canonicalize().ok().or_else(|| {
            let parent = dir.parent()?.canonicalize().ok()?;
            Some(parent.join(dir.file_name()?))
        });
        let dir = canonical.as_deref().unwrap_or(dir);
        let retired = self
            .registry
            .lock()
            .unwrap()
            .clean(|_, sandbox, _| !sandbox.is_some_and(|s| s.starts_with(dir)));
        for agent in retired {
            agent.wait_stopped().await;
        }
    }
    pub async fn shutdown_all(&self) {
        self.prune(&[]).await;
    }
}
