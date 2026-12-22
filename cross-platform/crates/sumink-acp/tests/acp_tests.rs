use std::time::Duration;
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
