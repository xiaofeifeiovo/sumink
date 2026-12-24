use crate::{
    config::{self, Target},
    *,
};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::OnceCell;
use uuid::Uuid;

/// How long an open conversation may go unused before the pool closes it.
const CONVERSATION_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// Runs `work` until `cancel` fires. Every step of a request cleans up after itself when its future
/// is dropped: a starting agent is killed, a session on its way or a running turn is closed.
async fn cancellable<T>(
    cancel: &CancellationToken,
    work: impl Future<Output = Result<T, AcpError>>,
) -> Result<T, AcpError> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(AcpError::Cancelled),
        result = work => result,
    }
}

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
struct Conversation {
    slot: Arc<Slot>,
    session: Arc<AcpSession>,
    last_used: Instant,
}
impl Conversation {
    /// Each running `send_conversation` holds its own clone of the session (taken under the
    /// registry lock), so a turn that outlasts the idle timeout is never cut off.
    fn in_use(&self) -> bool {
        Arc::strong_count(&self.session) > 1
    }
}
#[derive(Default)]
struct Registry {
    agents: HashMap<(Target, Option<PathBuf>), Arc<Slot>>,
    conversations: HashMap<String, Conversation>,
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
        self.conversations.retain(|_, c| {
            if c.slot.stop.is_cancelled() {
                c.session.close();
                false
            } else {
                true
            }
        });
        retired
    }
}
pub struct AcpPool {
    registry: Mutex<Registry>,
    idle_timeout: Duration,
}
impl Default for AcpPool {
    fn default() -> Self {
        Self::with_idle_timeout(CONVERSATION_IDLE_TIMEOUT)
    }
}
impl AcpPool {
    pub fn new() -> Self {
        Self::default()
    }
    /// A pool that closes conversations unused for `idle_timeout` (30 minutes by default).
    pub fn with_idle_timeout(idle_timeout: Duration) -> Self {
        Self {
            registry: Mutex::default(),
            idle_timeout,
        }
    }
    /// Closes every conversation left unused for longer than the idle timeout and returns how many.
    /// Runs before each request; the Bridge also calls it on a timer, since a client that vanished
    /// sends no more requests.
    pub fn reap_idle_conversations(&self) -> usize {
        let mut registry = self.registry.lock().unwrap();
        let before = registry.conversations.len();
        registry.conversations.retain(|_, c| {
            let keep = c.in_use() || c.last_used.elapsed() < self.idle_timeout;
            if !keep {
                c.session.close();
            }
            keep
        });
        before - registry.conversations.len()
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
        self.reap_idle_conversations();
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
        self.catalog_with_cancel(target, CancellationToken::new())
            .await
    }
    pub async fn catalog_with_cancel(
        &self,
        target: AcpTargetRequest,
        cancel: CancellationToken,
    ) -> Result<AcpModelCatalog, AcpError> {
        cancellable(&cancel, async {
            self.agent(target, None).await?.1.model_catalog().await
        })
        .await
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
        self.send_with_cancel(req, CancellationToken::new()).await
    }
    /// Like [`Self::send`]; `cancel` stops it at any point (agent startup, session or turn) with
    /// [`AcpError::Cancelled`].
    pub async fn send_with_cancel(
        &self,
        req: AcpSendRequest,
        cancel: CancellationToken,
    ) -> Result<String, AcpError> {
        let target = AcpTargetRequest {
            command: req.command,
            arguments: req.arguments,
        };
        cancellable(&cancel, async {
            let (slot, session) = self
                .session(
                    target,
                    &req.model,
                    &req.thought_level,
                    req.sandbox_dir.as_deref(),
                )
                .await?;
            session
                .turn(req.parts, cancel.clone())
                .await
                .map_err(|e| slot.failure(e))
        })
        .await
    }
    pub async fn open_conversation(
        &self,
        req: AcpConversationOpenRequest,
    ) -> Result<String, AcpError> {
        self.open_conversation_with_cancel(req, CancellationToken::new())
            .await
    }
    /// Like [`Self::open_conversation`]. Cancelled before it returns an id, it leaves no
    /// conversation behind: the session is closed on the agent as well.
    pub async fn open_conversation_with_cancel(
        &self,
        req: AcpConversationOpenRequest,
        cancel: CancellationToken,
    ) -> Result<String, AcpError> {
        let target = AcpTargetRequest {
            command: req.command,
            arguments: req.arguments,
        };
        let (slot, session) = cancellable(
            &cancel,
            self.session(
                target,
                &req.model,
                &req.thought_level,
                req.sandbox_dir.as_deref(),
            ),
        )
        .await?;
        let mut registry = self.registry.lock().unwrap();
        if cancel.is_cancelled() || slot.stop.is_cancelled() {
            // Dropping `session` closes it.
            return Err(AcpError::Cancelled);
        }
        let id = Uuid::new_v4().to_string();
        registry.conversations.insert(
            id.clone(),
            Conversation {
                slot,
                session: Arc::new(session),
                last_used: Instant::now(),
            },
        );
        Ok(id)
    }
    pub async fn send_conversation(
        &self,
        id: &str,
        parts: Vec<PromptPart>,
    ) -> Result<String, AcpError> {
        self.send_conversation_with_cancel(id, parts, CancellationToken::new())
            .await
    }
    /// Any failure ends the conversation, a cancelled turn included: the agent may still be
    /// answering it.
    pub async fn send_conversation_with_cancel(
        &self,
        id: &str,
        parts: Vec<PromptPart>,
        cancel: CancellationToken,
    ) -> Result<String, AcpError> {
        self.reap_idle_conversations();
        let session = {
            let mut registry = self.registry.lock().unwrap();
            let conversation = registry
                .conversations
                .get_mut(id)
                .ok_or(AcpError::UnknownConversation)?;
            conversation.last_used = Instant::now();
            conversation.session.clone()
        };
        let result = session.turn(parts, cancel).await;
        if result.is_err() {
            let _ = self.close_conversation(id).await;
        } else if let Some(c) = self.registry.lock().unwrap().conversations.get_mut(id) {
            c.last_used = Instant::now();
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
            .session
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
