use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use sumink_acp::*;
fn target(env: &[(&str, &str)]) -> AcpTargetRequest {
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/mock_agent.py");
    let env = env
        .iter()
        .map(|(k, v)| format!("os.environ['{k}']='{v}';"))
        .collect::<String>();
    AcpTargetRequest {
        command: python(),
        arguments: format!(
            "-B -c \"import runpy,os,sys;{env}runpy.run_path(sys.argv[1])\" \"{script}\""
        ),
    }
}
fn python() -> String {
    ["/usr/bin/python3", "python3", "python"]
        .iter()
        .find_map(|s| config::locate(s))
        .unwrap()
        .to_string_lossy()
        .into()
}
fn parts(text: &str) -> Vec<PromptPart> {
    vec![PromptPart::Text { text: text.into() }]
}
fn open(t: &AcpTargetRequest) -> AcpConversationOpenRequest {
    AcpConversationOpenRequest {
        command: t.command.clone(),
        arguments: t.arguments.clone(),
        model: "alpha".into(),
        thought_level: "high".into(),
        sandbox_dir: None,
    }
}
fn request(t: &AcpTargetRequest, text: &str) -> AcpSendRequest {
    let o = open(t);
    AcpSendRequest {
        command: o.command,
        arguments: o.arguments,
        model: o.model,
        thought_level: o.thought_level,
        sandbox_dir: o.sandbox_dir,
        parts: parts(text),
    }
}
#[tokio::test]
async fn image_permissions_and_catalog() {
    let pool = AcpPool::new();
    let t = target(&[("MOCK_FAIL_MODEL", "bad")]);
    let catalog = pool.catalog(t.clone()).await.unwrap();
    assert_eq!(catalog.default_model, "alpha");
    assert_eq!(
        catalog
            .models
            .iter()
            .map(|v| v.value.as_str())
            .collect::<Vec<_>>(),
        ["alpha", "beta", "bad"]
    );
    assert_eq!(catalog.thought_levels["beta"].len(), 1);
    assert_eq!(catalog.thought_levels["alpha"].len(), 2);
    assert!(!catalog.thought_levels.contains_key("bad"));
    let mut req = request(&t, "hello");
    req.parts.push(PromptPart::Png {
        data_base64: "AA==".into(),
    });
    assert_eq!(
        pool.send(req).await.unwrap(),
        "```latex\nmodel=alpha level=high images=1 permission=no\n```"
    );
}
#[tokio::test]
async fn conversations_isolate_serialize_and_prune() {
    let pool = AcpPool::new();
    let t = target(&[]);
    let (a, b) = tokio::join!(
        pool.open_conversation(open(&t)),
        pool.open_conversation(open(&t))
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_ne!(a, b);
    let (x, y, z) = tokio::join!(
        pool.send_conversation(&a, parts("x")),
        pool.send_conversation(&a, parts("y")),
        pool.send_conversation(&b, parts("z"))
    );
    let replies = [x.unwrap(), y.unwrap()];
    assert_eq!(replies.iter().filter(|s| s.contains("turn=2")).count(), 1);
    assert!(!z.unwrap().contains("turn="));
    pool.close_conversation(&b).await.unwrap();
    assert!(matches!(
        pool.send_conversation(&b, parts("closed")).await,
        Err(AcpError::UnknownConversation)
    ));
    pool.prune(std::slice::from_ref(&t)).await;
    assert!(pool
        .send_conversation(&a, parts("again"))
        .await
        .unwrap()
        .contains("turn=3"));
    pool.prune(&[]).await;
    assert!(matches!(
        pool.close_conversation(&a).await,
        Err(AcpError::UnknownConversation)
    ));
    let c = pool.open_conversation(open(&t)).await.unwrap();
    pool.shutdown_all().await;
    assert!(matches!(
        pool.close_conversation(&c).await,
        Err(AcpError::UnknownConversation)
    ));
}
#[tokio::test]
async fn alternate_efforts_and_unsupported_options() {
    let pool = AcpPool::new();
    for id in ["reasoning_effort", "effort", "thinking_level"] {
        let t = target(&[("MOCK_EFFORT_ID", id), ("MOCK_EFFORT_CATEGORY", "")]);
        assert!(pool
            .send(request(&t, "effort"))
            .await
            .unwrap()
            .contains("level=high"));
        let mut req = request(&t, "ignored");
        req.model = "beta".into();
        assert!(pool
            .send(req)
            .await
            .unwrap()
            .contains("model=beta level=low"));
    }
    let t = target(&[("MOCK_IMAGE_CAP", "false")]);
    let mut req = request(&t, "no image");
    req.parts.push(PromptPart::Png {
        data_base64: String::new(),
    });
    assert!(matches!(
        pool.send(req).await,
        Err(AcpError::ImageNotSupported)
    ));
    let mut req = request(&t, "unknown");
    req.model = "absent".into();
    assert!(matches!(
        pool.send(req).await,
        Err(AcpError::UnknownOption(_))
    ));
}
#[tokio::test]
async fn crash_reports_stderr_and_relaunches() {
    let pool = AcpPool::new();
    let t = target(&[]);
    assert!(
        matches!(pool.send(request(&t,"CRASH")).await,Err(AcpError::AgentExited(s)) if s.contains("mock agent crashed"))
    );
    assert!(pool
        .send(request(&t, "retry"))
        .await
        .unwrap()
        .contains("permission=no"));
}
fn legacy(mode: &str) -> AcpTargetRequest {
    let script = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/legacy_agent.py"
    );
    AcpTargetRequest {
        command: python(),
        arguments: format!("-B \"{script}\" {mode}"),
    }
}

#[tokio::test]
async fn legacy_models_authentication_and_refusal() {
    let pool = AcpPool::new();
    let target = legacy("success");
    let catalog = pool.catalog(target.clone()).await.unwrap();
    assert_eq!(catalog.default_model, "default");
    assert_eq!(catalog.models[1].name, "Legacy");
    let mut req = request(&target, "check");
    req.model = "legacy".into();
    assert_eq!(pool.send(req.clone()).await.unwrap(), "legacy");
    req.parts = parts("empty");
    assert!(matches!(
        pool.send(req.clone()).await,
        Err(AcpError::EmptyReply)
    ));
    req.parts = parts("refusal");
    assert!(matches!(pool.send(req).await, Err(AcpError::Refused)));
    for mode in ["noauth", "denied"] {
        assert!(matches!(
            pool.catalog(legacy(mode)).await,
            Err(AcpError::AuthenticationRequired)
        ));
    }
}

#[tokio::test]
async fn cancellation_reaches_agent() {
    let t = legacy("success");
    let agent = AcpAgent::launch(&t).await.unwrap();
    let session = agent.open_session("", "").await.unwrap();
    let token = CancellationToken::new();
    let (_, out) = tokio::join!(
        async {
            tokio::time::sleep(Duration::from_millis(25)).await;
            token.cancel();
        },
        session.turn(parts("SLOW"), token.clone())
    );
    assert!(matches!(out, Err(AcpError::Cancelled)));
    let reply = agent
        .open_session("", "")
        .await
        .unwrap()
        .turn(parts("CHECK"), CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(reply, "default");
    agent.shutdown();
}
#[test]
fn command_discovery_and_arguments() {
    assert_eq!(
        config::split_arguments("a \"two words\" x'y z' ''"),
        ["a", "two words", "xy z", ""]
    );
    assert!(config::locate(&python()).unwrap().is_absolute());
    assert!(config::locate("sumink-nonexistent-test-command").is_none());
    assert_eq!(
        config::default_presets()
            .iter()
            .map(|p| p.id.as_str())
            .collect::<Vec<_>>(),
        ["acp.antigravity", "acp.claude-code", "acp.codex"]
    );
}

struct TestSandboxes(std::path::PathBuf);
impl TestSandboxes {
    fn new() -> Self {
        let path = std::env::temp_dir()
            .join("Sumink-ACP/docs")
            .join(uuid::Uuid::new_v4().to_string());
        for child in ["a", "b"] {
            std::fs::create_dir_all(path.join(child)).unwrap();
            std::fs::write(path.join(child).join("note.txt"), "sample").unwrap();
        }
        Self(path.canonicalize().unwrap())
    }
}
impl Drop for TestSandboxes {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}

fn probe(call: serde_json::Value) -> String {
    format!("PROBE {}", serde_json::json!({"toolCall":call}))
}

#[tokio::test]
async fn sandbox_paths_and_permission_kinds() {
    use serde_json::json;
    let fixture = TestSandboxes::new();
    let root = fixture.0.join("a");
    let path = root.to_str().unwrap();
    let t = target(&[]);
    let pool = AcpPool::new();
    let read = json!({"kind":"read","locations":[{"path":"note.txt"}]});
    assert!(pool
        .send(request(&t, &probe(read.clone())))
        .await
        .unwrap()
        .contains("permission=no"));
    let mut once = request(&t, &probe(read.clone()));
    once.sandbox_dir = Some(path.into());
    assert!(pool.send(once).await.unwrap().contains("permission=yes"));
    let mut req = open(&t);
    req.sandbox_dir = Some(path.into());
    let id = pool.open_conversation(req).await.unwrap();
    for kind in ["read", "search", "glob", "grep"] {
        let call =
            json!({"kind":kind,"locations":[{"path":"note.txt"},{"path":root.join("note.txt")}]});
        let prompt = format!("PROBE {}", json!({"cwd":path,"toolCall":call}));
        assert!(pool
            .send_conversation(&id, parts(&prompt))
            .await
            .unwrap()
            .contains("permission=yes"));
    }
    let mut denied = vec![
        json!({"locations":[{"path":"note.txt"}]}),
        json!({"kind":"read"}),
        json!({"kind":"read","locations":[]}),
        json!({"kind":"read","locations":[{}]}),
        json!({"kind":"read","locations":[{"path":"note.txt"},{"path":"../b/note.txt"}]}),
    ];
    for kind in [
        "write", "edit", "delete", "execute", "terminal", "fetch", "other",
    ] {
        denied.push(json!({"kind":kind,"locations":[{"path":"note.txt"}]}));
    }
    for bad in ["", ".", "missing.txt", "../a/note.txt", "../b/note.txt"] {
        denied.push(json!({"kind":"read","locations":[{"path":bad}]}));
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(fixture.0.join("b"), root.join("other")).unwrap();
        denied.push(json!({"kind":"read","locations":[{"path":"other/note.txt"}]}));
    }
    for call in denied {
        let reply = pool
            .send_conversation(&id, parts(&probe(call.clone())))
            .await
            .unwrap();
        assert!(reply.contains("permission=no"), "call={call}: {reply}");
    }
    let options = json!([{"kind":"allow_always","optionId":"always"}]);
    let prompt = format!("PROBE {}", json!({"toolCall":read,"options":options}));
    assert!(pool
        .send_conversation(&id, parts(&prompt))
        .await
        .unwrap()
        .contains("permission=cancelled"));
    let ambiguous =
        json!([{"kind":"allow_once","optionId":"same"},{"kind":"allow_always","optionId":"same"}]);
    let prompt = format!("PROBE {}", json!({"toolCall":read,"options":ambiguous}));
    assert!(pool
        .send_conversation(&id, parts(&prompt))
        .await
        .unwrap()
        .contains("permission=cancelled"));
    for bad in [
        std::env::current_dir().unwrap(),
        fixture.0.parent().unwrap().to_owned(),
        root.join("missing"),
        root.join("note.txt"),
    ] {
        let mut req = open(&t);
        req.sandbox_dir = Some(bad.to_string_lossy().into_owned());
        assert!(
            matches!(
                pool.open_conversation(req).await,
                Err(AcpError::InvalidSandbox)
            ),
            "{bad:?}"
        );
    }
    pool.shutdown_all().await;
}

#[tokio::test]
async fn shared_agent_sessions_have_independent_revocable_permissions() {
    use serde_json::json;
    let fixture = TestSandboxes::new();
    let agent = AcpAgent::launch(&target(&[])).await.unwrap();
    let a = agent
        .open_session_in("", "", Some(&fixture.0.join("a")))
        .await
        .unwrap();
    let b = agent
        .open_session_in("", "", Some(&fixture.0.join("b")))
        .await
        .unwrap();
    let call = json!({"kind":"read","locations":[{"path":fixture.0.join("a/note.txt")}]});
    let prompt = probe(call.clone());
    let (first, second) = tokio::join!(
        a.turn(parts(&prompt), CancellationToken::new()),
        b.turn(parts(&prompt), CancellationToken::new()),
    );
    assert!(first.unwrap().contains("permission=yes"));
    assert!(second.unwrap().contains("permission=no"));
    a.close();
    let closed = format!("PROBE {}", json!({"sessionId":"s1","toolCall":call}));
    assert!(b
        .turn(parts(&closed), CancellationToken::new())
        .await
        .unwrap()
        .contains("permission=no"));
    let ephemeral = agent
        .open_session_in("", "", Some(&fixture.0.join("a")))
        .await
        .unwrap();
    assert!(ephemeral
        .turn(parts(&prompt), CancellationToken::new())
        .await
        .unwrap()
        .contains("permission=yes"));
    drop(ephemeral);
    let dropped = format!("PROBE {}", json!({"sessionId":"s3","toolCall":call}));
    assert!(b
        .turn(parts(&dropped), CancellationToken::new())
        .await
        .unwrap()
        .contains("permission=no"));
    agent.shutdown();
}

#[tokio::test]
async fn process_pool_reuses_only_matching_sandboxes() {
    let fixture = TestSandboxes::new();
    let pool = AcpPool::new();
    let t = target(&[]);
    let mut pids = Vec::new();
    for scope in [Some("a"), Some("b"), None, Some("a/.")] {
        let mut req = request(&t, "PID");
        req.sandbox_dir = scope.map(|child| fixture.0.join(child).to_string_lossy().into_owned());
        pids.push(pool.send(req).await.unwrap().parse::<u32>().unwrap());
    }
    assert_ne!(pids[0], pids[1]);
    assert_ne!(pids[0], pids[2]);
    assert_eq!(pids[0], pids[3]);
    pool.shutdown_all().await;
}

#[tokio::test]
async fn releasing_a_sandbox_stops_only_its_agents() {
    let fixture = TestSandboxes::new();
    let pool = AcpPool::new();
    let t = target(&[]);
    let pid = |scope: Option<&str>| {
        let mut req = request(&t, "PID");
        req.sandbox_dir = scope.map(|child| fixture.0.join(child).to_string_lossy().into_owned());
        let pool = &pool;
        async move { pool.send(req).await.unwrap().parse::<u32>().unwrap() }
    };
    let (a, b, plain) = (pid(Some("a")).await, pid(Some("b")).await, pid(None).await);
    let mut conversation = open(&t);
    conversation.sandbox_dir = Some(fixture.0.join("a").to_string_lossy().into_owned());
    let id = pool.open_conversation(conversation).await.unwrap();

    // A request still running in it ends as cancelled, not as a crashed agent.
    let mut slow = request(&t, "SLOW");
    slow.sandbox_dir = Some(fixture.0.join("a").to_string_lossy().into_owned());
    let (_, stopped) = tokio::join!(
        async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            pool.release_sandboxes(&fixture.0.join("a")).await;
        },
        pool.send(slow)
    );
    assert!(matches!(stopped, Err(AcpError::Cancelled)), "{stopped:?}");
    assert!(matches!(
        pool.send_conversation(&id, parts("PID")).await,
        Err(AcpError::UnknownConversation)
    ));
    assert_eq!(pid(Some("b")).await, b);
    assert_eq!(pid(None).await, plain);
    let again = pid(Some("a")).await;
    assert_ne!(again, a);

    // The folder of a whole document (`docs/<hash>`), even when it was deleted first.
    let moved = fixture.0.with_extension("gone");
    std::fs::rename(&fixture.0, &moved).unwrap();
    pool.release_sandboxes(&fixture.0).await;
    std::fs::rename(&moved, &fixture.0).unwrap();
    assert_ne!(pid(Some("a")).await, again);
    assert_ne!(pid(Some("b")).await, b);
    assert_eq!(pid(None).await, plain);
    pool.shutdown_all().await;
}

// MARK: - Isolated working directory

#[derive(serde::Deserialize)]
struct Cwd {
    session: PathBuf,
    process: PathBuf,
    entries: Vec<String>,
}

/// The working folder must not give an agent any path down to the reference copies.
fn assert_outside_docs(dir: &Path) {
    let docs = std::env::temp_dir()
        .join("Sumink-ACP/docs")
        .canonicalize()
        .unwrap();
    let dir = dir.canonicalize().unwrap();
    assert!(!docs.starts_with(&dir), "{dir:?} contains {docs:?}");
    assert!(!dir.starts_with(&docs), "{dir:?} is inside {docs:?}");
    assert!(!dir.join("docs").exists());
}

#[tokio::test]
async fn agents_without_a_sandbox_work_in_an_empty_folder_outside_docs() {
    // A document's reference copy exists while the agents run.
    let fixture = TestSandboxes::new();
    let pool = AcpPool::new();
    let t = target(&[]);
    let cwd = |text: String| serde_json::from_str::<Cwd>(&text).unwrap();

    let once = cwd(pool.send(request(&t, "CWD")).await.unwrap());
    let id = pool.open_conversation(open(&t)).await.unwrap();
    let conversation = cwd(pool.send_conversation(&id, parts("CWD")).await.unwrap());
    for c in [&once, &conversation] {
        assert_outside_docs(&c.session);
        assert_outside_docs(&c.process);
        assert_eq!(c.entries, Vec::<String>::new());
    }

    // An agent with a sandbox works in it, but its process does not start above it either.
    let mut req = request(&t, "CWD");
    let sandbox = fixture.0.join("a");
    req.sandbox_dir = Some(sandbox.to_string_lossy().into_owned());
    let sandboxed = cwd(pool.send(req).await.unwrap());
    assert_eq!(sandboxed.session, sandbox);
    assert_outside_docs(&sandboxed.process);
    // Every agent process has a folder of its own, which goes away with it.
    assert_ne!(sandboxed.process, once.process);
    pool.shutdown_all().await;
    assert!(!once.process.exists() && !sandboxed.process.exists());
}

#[test]
fn only_folders_strictly_inside_docs_are_sandboxes() {
    let fixture = TestSandboxes::new();
    let docs = fixture.0.parent().unwrap();
    // `docs/p<pid>/<doc-hash>/ref`, as the desktop app lays them out.
    let nested = fixture.0.join("a/ref");
    std::fs::create_dir_all(&nested).unwrap();
    assert_eq!(canonical_sandbox(&nested).unwrap(), nested);
    for bad in [
        docs,
        docs.parent().unwrap(),
        &docs.parent().unwrap().join("work"),
        &std::env::temp_dir(),
        &docs.join("missing"),
        &nested.join("../../../.."),
    ] {
        assert!(
            matches!(canonical_sandbox(bad), Err(AcpError::InvalidSandbox)),
            "{bad:?}"
        );
    }
}

// MARK: - Cancellation

/// Runs `work` with a token cancelled after `delay` and checks that it ends right then.
async fn cancelled_after<T: std::fmt::Debug>(
    delay: u64,
    work: impl AsyncFnOnce(CancellationToken) -> Result<T, AcpError>,
) {
    let token = CancellationToken::new();
    let trigger = token.clone();
    let started = Instant::now();
    let (_, result) = tokio::join!(
        async {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            trigger.cancel();
        },
        work(token)
    );
    assert!(matches!(result, Err(AcpError::Cancelled)), "{result:?}");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "{:?}",
        started.elapsed()
    );
}

#[tokio::test]
async fn cancelling_a_running_turn_keeps_the_agent_and_drops_the_session() {
    let pool = AcpPool::new();
    let t = target(&[]);
    let keeper = pool.open_conversation(open(&t)).await.unwrap();
    let pid = pool.send_conversation(&keeper, parts("PID")).await.unwrap();

    cancelled_after(150, async |cancel| {
        pool.send_with_cancel(request(&t, "SLOW"), cancel).await
    })
    .await;
    let id = pool.open_conversation(open(&t)).await.unwrap();
    cancelled_after(150, async |cancel| {
        pool.send_conversation_with_cancel(&id, parts("SLOW"), cancel)
            .await
    })
    .await;
    // A cancelled turn ends its conversation; the others and the agent live on.
    assert!(matches!(
        pool.close_conversation(&id).await,
        Err(AcpError::UnknownConversation)
    ));
    assert_eq!(
        pool.send_conversation(&keeper, parts("PID")).await.unwrap(),
        pid
    );
    assert_eq!(
        pool.send_conversation(&keeper, parts("SESSIONS"))
            .await
            .unwrap(),
        "s1"
    );
    pool.shutdown_all().await;
}

#[tokio::test]
async fn cancelling_before_a_conversation_opens_leaves_no_session_behind() {
    let pool = AcpPool::new();
    let t = target(&[("MOCK_SLOW_NEW", "0.6")]);
    let keeper = pool.open_conversation(open(&t)).await.unwrap();
    // The agent answers `session/new` only after the request was cancelled.
    cancelled_after(150, async |cancel| {
        pool.open_conversation_with_cancel(open(&t), cancel).await
    })
    .await;
    cancelled_after(150, async |cancel| {
        pool.catalog_with_cancel(t.clone(), cancel).await
    })
    .await;
    // Messages are answered in order: once this turn ends, both late answers have arrived and
    // their sessions were told to close.
    pool.send_conversation(&keeper, parts("SESSIONS"))
        .await
        .unwrap();
    assert_eq!(
        pool.send_conversation(&keeper, parts("SESSIONS"))
            .await
            .unwrap(),
        "s1"
    );
    pool.shutdown_all().await;
}

#[tokio::test]
async fn cancelling_agent_startup_returns_at_once_and_the_next_request_starts_over() {
    let pool = AcpPool::new();
    let t = target(&[("MOCK_SLOW_INIT", "0.5")]);
    let done = CancellationToken::new();
    done.cancel();
    assert!(matches!(
        pool.send_with_cancel(request(&t, "hello"), done).await,
        Err(AcpError::Cancelled)
    ));
    cancelled_after(100, async |cancel| {
        pool.open_conversation_with_cancel(open(&t), cancel).await
    })
    .await;
    assert!(pool
        .send(request(&t, "hello"))
        .await
        .unwrap()
        .contains("permission=no"));
    pool.shutdown_all().await;
}

// MARK: - Idle conversations

#[tokio::test]
async fn idle_conversations_expire_and_close_their_session() {
    let pool = AcpPool::with_idle_timeout(Duration::from_millis(300));
    let t = target(&[]);
    let idle = pool.open_conversation(open(&t)).await.unwrap();
    assert_eq!(pool.reap_idle_conversations(), 0);
    tokio::time::sleep(Duration::from_millis(400)).await;
    // Any request reaps first, so the forgotten session is gone by the time a new one answers.
    let next = pool.open_conversation(open(&t)).await.unwrap();
    assert_eq!(
        pool.send_conversation(&next, parts("SESSIONS"))
            .await
            .unwrap(),
        "s2"
    );
    assert!(matches!(
        pool.send_conversation(&idle, parts("late")).await,
        Err(AcpError::UnknownConversation)
    ));
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(pool.reap_idle_conversations(), 1);
    assert_eq!(pool.reap_idle_conversations(), 0);
    pool.shutdown_all().await;
}

#[tokio::test]
async fn used_and_busy_conversations_do_not_expire() {
    let pool = Arc::new(AcpPool::with_idle_timeout(Duration::from_millis(1200)));
    let t = target(&[]);
    let id = pool.open_conversation(open(&t)).await.unwrap();
    for turn in ["", "turn=2"] {
        tokio::time::sleep(Duration::from_millis(800)).await;
        let reply = pool.send_conversation(&id, parts("still here")).await;
        assert!(reply.unwrap().contains(turn));
    }

    // A turn longer than the timeout is in use, not idle.
    let cancel = CancellationToken::new();
    let turn = tokio::spawn({
        let (pool, id, cancel) = (pool.clone(), id.clone(), cancel.clone());
        async move {
            pool.send_conversation_with_cancel(&id, parts("SLOW"), cancel)
                .await
        }
    });
    tokio::time::sleep(Duration::from_millis(1400)).await;
    assert_eq!(pool.reap_idle_conversations(), 0);
    assert!(!turn.is_finished());
    cancel.cancel();
    assert!(matches!(turn.await.unwrap(), Err(AcpError::Cancelled)));
    pool.shutdown_all().await;
}

// MARK: - Resolved targets

#[test]
fn targets_resolve_to_one_program_and_argument_list() {
    let command = python();
    let resolve = |command: &str, arguments: &str| {
        config::resolve_target(&AcpTargetRequest {
            command: command.into(),
            arguments: arguments.into(),
        })
    };
    let (path, args) = resolve(&command, "-B 'two words'").unwrap();
    assert_eq!(path, PathBuf::from(&command));
    assert_eq!(args, ["-B", "two words"]);
    // Spelled differently, still the same process.
    assert_eq!(
        resolve(&format!(" {command} "), "  \"-B\"  \"two words\"").unwrap(),
        (path, args)
    );
    assert!(matches!(
        resolve("sumink-nonexistent-test-command", ""),
        Err(AcpError::LaunchFailed(_))
    ));
    // Whatever `presets()` offers is one of the built-in command lines.
    let known = config::preset_targets();
    for preset in config::default_presets() {
        assert!(known
            .iter()
            .any(|t| t.command == preset.command && t.arguments == preset.arguments));
    }
}
