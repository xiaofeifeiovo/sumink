//! Shell tests. The IPC tests drive the real command table through Tauri's mock runtime with the
//! exact command names and camelCase argument objects `web/src/platform/tauriAdapter.ts` sends, so
//! a renamed command or argument fails here instead of in the webview.

use super::*;
use crate::keychain::MemorySecretStore;
use serde_json::{json, Value};
use std::time::Duration;
use tauri::{
    ipc::{CallbackFn, InvokeBody},
    test::{get_ipc_response, mock_builder, mock_context, noop_assets, MockRuntime, INVOKE_KEY},
    webview::InvokeRequest,
    WebviewWindow, WebviewWindowBuilder,
};

const MOCK_AGENT: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../crates/sumink-acp/tests/fixtures/mock_agent.py"
);
/// Legacy `.inkboard` regression sample; reading it also covers backward compatibility.
const SAMPLE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../test/test.inkboard"
);

fn test_state() -> AppState {
    AppState::new(Arc::new(MemorySecretStore::default()))
}

fn mock_app() -> (tauri::App<MockRuntime>, WebviewWindow<MockRuntime>) {
    let app = register(mock_builder(), test_state())
        .build(mock_context(noop_assets()))
        .expect("mock app builds");
    let window = WebviewWindowBuilder::new(&app, MAIN_WINDOW, Default::default())
        .build()
        .expect("mock window builds");
    (app, window)
}

/// `invoke(cmd, args)` as the webview does it.
fn invoke(window: &WebviewWindow<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
    get_ipc_response(
        window,
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            // The app's own origin (`tauri://localhost`; `http://tauri.localhost` on Windows/Android).
            url: if cfg!(any(windows, target_os = "android")) {
                "http://tauri.localhost/"
            } else {
                "tauri://localhost/"
            }
            .parse()
            .unwrap(),
            body: InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    )
    .map(|body| body.deserialize::<Value>().expect("JSON response"))
}

fn python_target() -> Option<Value> {
    Path::new("/usr/bin/python3")
        .exists()
        .then(|| json!({ "command": "/usr/bin/python3", "arguments": MOCK_AGENT }))
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "sumink-desktop-ipc-{}-{name}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

// MARK: - Plain state

#[test]
fn platform_info_matches_host() {
    let info = platform_info();
    assert!(!info.is_mobile);
    assert!(info.supports_acp && info.supports_bridge_server && info.supports_keychain);
    #[cfg(target_os = "macos")]
    assert_eq!(info.platform, "macos");
    assert_eq!(
        serde_json::to_value(&info).unwrap(),
        json!({
            "platform": info.platform,
            "isMobile": false,
            "supportsAcp": true,
            "supportsKeychain": true,
            "supportsBridgeServer": true
        })
    );
}

#[test]
fn pending_open_files_queue_then_events() {
    let state = test_state();
    assert!(state
        .receive_open_files(vec!["/a.sumink".into()])
        .is_empty());
    assert!(state
        .receive_open_files(vec!["/b.sumink".into()])
        .is_empty());
    assert_eq!(
        state.take_pending_open_files(),
        vec!["/a.sumink", "/b.sumink"]
    );
    assert!(state.take_pending_open_files().is_empty());
    // Once the frontend has drained the queue, opens are handed back for emitting instead.
    assert_eq!(
        state.receive_open_files(vec!["/c.sumink".into()]),
        vec!["/c.sumink"]
    );
    assert!(state.take_pending_open_files().is_empty());
}

#[test]
fn board_paths_from_cli_args() {
    let dir = scratch("args");
    std::fs::write(dir.join("笔记.sumink"), "{}").unwrap();
    // Backward compatibility: legacy `.inkboard` boards passed on the command line still open.
    std::fs::write(dir.join("旧笔记.inkboard"), "{}").unwrap();
    std::fs::write(dir.join("notes.md"), "").unwrap();
    let paths = board_paths_from_args(
        [
            "--flag",
            "笔记.sumink",
            "notes.md",
            "旧笔记.inkboard",
            "missing.sumink",
            "missing.inkboard",
            "-psn_0_123",
        ],
        &dir,
    );
    assert_eq!(
        paths,
        vec![
            dir.join("笔记.sumink").to_string_lossy().into_owned(),
            dir.join("旧笔记.inkboard").to_string_lossy().into_owned(),
        ]
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn bridge_lifecycle_on_ephemeral_port() {
    let state = test_state();
    assert!(!state.bridge_status().await.running);
    let status = state
        .bridge_start(sumink_bridge::BridgeStartRequest {
            port: 0,
            lan: false,
            token: Some("test-token".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(status.running && status.bind_address.starts_with("127.0.0.1:"));
    assert_eq!(status.token, "test-token");
    assert_eq!(state.bridge_status().await.local_url, status.local_url);

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let health: Value = client
        .get(format!("{}/health", status.local_url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["ok"], true);
    let denied = client
        .get(format!("{}/v1/presets", status.local_url))
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 401);
    let presets: Value = client
        .get(format!("{}/v1/presets", status.local_url))
        .bearer_auth("test-token")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ids: Vec<_> = presets["presets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["acp.antigravity", "acp.claude-code", "acp.codex"]);

    // Restarting replaces the old server (fresh token) instead of failing on a busy slot.
    let restarted = state
        .bridge_start(sumink_bridge::BridgeStartRequest {
            port: 0,
            lan: false,
            token: None,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(restarted.token.len(), 64);
    assert!(
        client
            .get(format!("{}/health", status.local_url))
            .send()
            .await
            .is_err()
            || status.local_url == restarted.local_url
    );

    let stopped = state.bridge_stop().await;
    assert!(!stopped.running && stopped.token.is_empty());
    assert!(client
        .get(format!("{}/health", restarted.local_url))
        .send()
        .await
        .is_err());
    assert!(!state.bridge_status().await.running);
    state.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn acp_pool_against_mock_agent_and_clean_shutdown() {
    let Some(_) = python_target() else { return };
    let state = test_state();
    let target = sumink_acp::AcpTargetRequest {
        command: "/usr/bin/python3".into(),
        arguments: MOCK_AGENT.into(),
    };
    let catalog = state.acp_pool.catalog(target.clone()).await.unwrap();
    assert_eq!(catalog.default_model, "alpha");
    let reply = state
        .acp_pool
        .send(sumink_acp::AcpSendRequest {
            command: target.command.clone(),
            arguments: target.arguments.clone(),
            model: "alpha".into(),
            thought_level: "high".into(),
            parts: vec![sumink_acp::PromptPart::Text { text: "hi".into() }],
            sandbox_dir: None,
        })
        .await
        .unwrap();
    assert!(
        reply.contains("model=alpha level=high images=0 permission=no"),
        "{reply}"
    );
    state.shutdown().await;
    // The agent is gone: a closed conversation id is unknown and the pool restarts on demand.
    assert!(state
        .acp_pool
        .send_conversation("nope", vec![])
        .await
        .is_err());
}

// MARK: - IPC (mock runtime, exact adapter command + argument names)

#[test]
fn ipc_platform_keychain_and_pending_files() {
    let (app, window) = mock_app();
    let info = invoke(&window, "platform_info", json!({})).unwrap();
    assert_eq!(info["isMobile"], false);
    assert_eq!(info["supportsAcp"], true);

    assert_eq!(
        invoke(&window, "keychain_get", json!({ "account": "provider:p1" })).unwrap(),
        Value::Null
    );
    assert_eq!(
        invoke(
            &window,
            "keychain_set",
            json!({ "account": "provider:p1", "secret": "sk-1" })
        )
        .unwrap(),
        Value::Null
    );
    assert_eq!(
        invoke(&window, "keychain_get", json!({ "account": "provider:p1" })).unwrap(),
        json!("sk-1")
    );
    invoke(
        &window,
        "keychain_delete",
        json!({ "account": "provider:p1" }),
    )
    .unwrap();
    assert_eq!(
        invoke(&window, "keychain_get", json!({ "account": "provider:p1" })).unwrap(),
        Value::Null
    );
    // Wrong argument name → rejected (proves the names are checked).
    assert!(invoke(&window, "keychain_get", json!({ "key": "provider:p1" })).is_err());

    app.state::<AppState>()
        .receive_open_files(vec!["/x/草稿.sumink".into()]);
    assert_eq!(
        invoke(&window, "take_pending_open_files", json!({})).unwrap(),
        json!(["/x/草稿.sumink"])
    );
    assert_eq!(
        invoke(&window, "take_pending_open_files", json!({})).unwrap(),
        json!([])
    );
}

#[test]
fn ipc_clipboard_write_text_uses_injected_writer() {
    use crate::clipboard::MemoryClipboard;
    let clipboard = Arc::new(MemoryClipboard::default());
    let app = register(
        mock_builder(),
        test_state().with_clipboard(clipboard.clone()),
    )
    .build(mock_context(noop_assets()))
    .expect("mock app builds");
    let window = WebviewWindowBuilder::new(&app, MAIN_WINDOW, Default::default())
        .build()
        .expect("mock window builds");

    assert_eq!(
        invoke(
            &window,
            "clipboard_write_text",
            json!({ "text": "\\frac{a}{b}" })
        )
        .unwrap(),
        Value::Null
    );
    assert_eq!(clipboard.last().as_deref(), Some("\\frac{a}{b}"));
    invoke(
        &window,
        "clipboard_write_text",
        json!({ "text": "$$x^2$$" }),
    )
    .unwrap();
    assert_eq!(
        clipboard.writes(),
        vec!["\\frac{a}{b}".to_string(), "$$x^2$$".to_string()]
    );
    // Wrong argument name → rejected, nothing written.
    assert!(invoke(&window, "clipboard_write_text", json!({ "value": "x" })).is_err());
    assert_eq!(clipboard.writes().len(), 2);
}

#[test]
fn ipc_clipboard_without_plugin_or_writer_errors_instead_of_panicking() {
    // The mock app registers no clipboard plugin and no test writer: a clean error comes back
    // (and the host clipboard is never touched).
    let (_app, window) = mock_app();
    let err = invoke(&window, "clipboard_write_text", json!({ "text": "x" })).unwrap_err();
    assert_eq!(err, json!(crate::clipboard::CLIPBOARD_UNAVAILABLE));
}

#[test]
fn ipc_files_and_native_pdf() {
    let (_app, window) = mock_app();
    let dir = scratch("files");
    let board = dir.join("多元 统计.sumink");
    std::fs::write(&board, r#"{"version":2,"strokes":[]}"#).unwrap();

    let read = invoke(&window, "file_read_path", json!({ "path": board })).unwrap();
    assert_eq!(read["name"], "多元 统计.sumink");
    assert_eq!(read["content"], r#"{"version":2,"strokes":[]}"#);

    // Backward compatibility: a legacy `.inkboard` board reads through the same command.
    let legacy = dir.join("旧 白板.inkboard");
    std::fs::write(&legacy, r#"{"version":1,"strokes":[]}"#).unwrap();
    let read = invoke(&window, "file_read_path", json!({ "path": legacy })).unwrap();
    assert_eq!(read["name"], "旧 白板.inkboard");
    assert_eq!(read["content"], r#"{"version":1,"strokes":[]}"#);

    let md = invoke(
        &window,
        "file_save_sibling_markdown",
        json!({ "boardPath": board, "content": "# 转写" }),
    )
    .unwrap();
    assert_eq!(md["name"], "多元 统计.md");
    let written = md["sha256"].clone();
    assert_eq!(written, references::sha256_bytes("# 转写".as_bytes()));
    assert_eq!(
        std::fs::read_to_string(dir.join("多元 统计.md")).unwrap(),
        "# 转写"
    );

    // The next conversion updates its own file, and leaves an attached one alone.
    let mut next = json!({
        "boardPath": board, "content": "# 转写 2",
        "avoidPaths": [], "previousPath": md["path"], "previousSha256": written, "overwrite": false,
    });
    let again = invoke(&window, "file_save_sibling_markdown", next.clone()).unwrap();
    assert_eq!(again["path"], md["path"]);
    next["previousSha256"] = again["sha256"].clone();
    next["avoidPaths"] = json!([md["path"]]);
    next["overwrite"] = json!(true);
    let moved = invoke(&window, "file_save_sibling_markdown", next).unwrap();
    assert_eq!(moved["name"], "多元 统计（转写）.md");
    assert_eq!(
        std::fs::read_to_string(dir.join("多元 统计.md")).unwrap(),
        "# 转写 2"
    );

    // `file_save_text` with a known path writes in place (no dialog) — the adapter's ⌘S path.
    let saved = invoke(
        &window,
        "file_save_text",
        json!({ "path": board, "suggestedName": "x.sumink", "filterName": "Sumink", "extensions": ["sumink"], "content": "{}" }),
    )
    .unwrap();
    assert_eq!(saved["path"], board.to_string_lossy().as_ref());
    assert!(saved.get("sha256").is_none());
    assert_eq!(std::fs::read_to_string(&board).unwrap(), "{}");

    let json = std::fs::read_to_string(SAMPLE).unwrap();
    let pdf = invoke(
        &window,
        "export_pdf_native",
        json!({ "boardJson": json, "options": null }),
    )
    .unwrap();
    let bytes: Vec<u8> = serde_json::from_value(pdf).unwrap();
    assert!(bytes.starts_with(b"%PDF-1.4"));
    let titled = invoke(
        &window,
        "export_pdf_native",
        json!({ "boardJson": json, "options": { "title": "测试" } }),
    )
    .unwrap();
    assert!(titled.is_array());
    assert_eq!(
        invoke(
            &window,
            "export_pdf_native",
            json!({ "boardJson": r#"{"version":2,"strokes":[]}"#, "options": null })
        )
        .unwrap(),
        Value::Null
    );
    assert!(invoke(
        &window,
        "file_read_path",
        json!({ "path": dir.join("缺失.sumink") })
    )
    .is_err());
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn ipc_openai_proxy_validates_requests() {
    let (_app, window) = mock_app();
    let err = invoke(
        &window,
        "openai_http_request",
        json!({ "request": { "baseUrl": "https://api.example.com/v1", "path": "files", "method": "DELETE", "apiKey": null, "body": null } }),
    )
    .unwrap_err();
    assert!(err.as_str().unwrap().contains("不支持"), "{err}");
}

/// Starts `cmd` on another thread, cancels it with `cancel` once `started` returns, and gives back
/// its result. Fails when the cancel does not end the request at once.
fn invoke_and_cancel(
    window: &WebviewWindow<MockRuntime>,
    (cmd, args): (&str, Value),
    cancel: &str,
    started: impl FnOnce(),
) -> Result<Value, Value> {
    let mut args = args;
    args["requestId"] = json!("req-1");
    std::thread::scope(|scope| {
        let request = scope.spawn(|| invoke(window, cmd, args));
        started();
        let at = std::time::Instant::now();
        invoke(window, cancel, json!({ "requestId": "req-1" })).unwrap();
        let result = request.join().unwrap();
        assert!(
            at.elapsed() < Duration::from_secs(5),
            "{cmd}: {:?}",
            at.elapsed()
        );
        assert_eq!(window.state::<AppState>().inflight.running(), 0);
        result
    })
}

#[test]
fn ipc_openai_cancel_aborts_the_http_request() {
    use std::io::Read;
    let (_app, window) = mock_app();
    // A model server that accepts the request and never answers.
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/v1", server.local_addr().unwrap());
    let request = json!({ "request": { "baseUrl": base, "path": "chat/completions", "method": "POST", "apiKey": null, "body": {} } });
    let mut connection = None;
    let result = invoke_and_cancel(
        &window,
        ("openai_http_request", request),
        "openai_cancel",
        || {
            let (mut stream, _) = server.accept().unwrap();
            assert!(stream.read(&mut [0; 64]).unwrap() > 0);
            connection = Some(stream);
        },
    );
    assert_eq!(result, Err(json!(REQUEST_CANCELLED)));
    // The connection itself is closed, so the server stops generating.
    let mut stream = connection.unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    std::io::copy(&mut stream, &mut std::io::sink()).unwrap();

    // Unknown and finished requests: nothing to do.
    for id in ["req-1", "never-started"] {
        invoke(&window, "openai_cancel", json!({ "requestId": id })).unwrap();
        invoke(&window, "acp_cancel", json!({ "requestId": id })).unwrap();
    }
    assert!(invoke(&window, "openai_cancel", json!({})).is_err());
}

#[test]
fn ipc_openai_proxy_refuses_metadata_hosts() {
    let (_app, window) = mock_app();
    let err = invoke(
        &window,
        "openai_http_request",
        json!({ "request": { "baseUrl": "http://169.254.169.254/latest", "path": "models", "method": "GET", "body": null } }),
    )
    .unwrap_err();
    assert!(err.as_str().unwrap().contains("元数据"), "{err}");
}

#[test]
fn ipc_acp_cancel_stops_requests_at_any_stage() {
    let Some(target) = python_target() else {
        return;
    };
    let (_app, window) = mock_app();
    assert_eq!(
        sumink_acp::AcpError::Cancelled.to_string(),
        REQUEST_CANCELLED
    );
    let mut open = target.clone();
    open["model"] = json!("alpha");
    open["thoughtLevel"] = json!("high");
    let wait = || std::thread::sleep(Duration::from_millis(300));
    let slow = json!([{ "type": "text", "text": "SLOW" }]);

    let mut send = open.clone();
    send["parts"] = slow.clone();
    assert_eq!(
        invoke_and_cancel(
            &window,
            ("acp_send", json!({ "request": send })),
            "acp_cancel",
            wait
        ),
        Err(json!(REQUEST_CANCELLED))
    );

    let id = invoke(&window, "acp_conversation_open", json!({ "request": open })).unwrap();
    let turn = json!({ "request": { "conversationId": id, "parts": slow } });
    assert_eq!(
        invoke_and_cancel(
            &window,
            ("acp_conversation_send", turn.clone()),
            "acp_cancel",
            wait
        ),
        Err(json!(REQUEST_CANCELLED))
    );
    // The cancelled turn ended its conversation.
    assert_eq!(
        invoke(&window, "acp_conversation_send", turn),
        Err(json!("找不到会话"))
    );

    // Agents that take their time to start.
    let program = target["command"].as_str().unwrap();
    let sleepy = json!({ "command": program, "arguments": "-c \"import time; time.sleep(30)\"" });
    let mut sleepy_open = sleepy.clone();
    sleepy_open["model"] = json!("");
    sleepy_open["thoughtLevel"] = json!("");
    for (cmd, request) in [
        ("acp_catalog", sleepy),
        ("acp_conversation_open", sleepy_open),
    ] {
        assert_eq!(
            invoke_and_cancel(
                &window,
                (cmd, json!({ "request": request })),
                "acp_cancel",
                wait
            ),
            Err(json!(REQUEST_CANCELLED)),
            "{cmd}"
        );
    }
    invoke(&window, "acp_shutdown", json!({})).unwrap();
}

// MARK: - Quitting

mod quit_tests {
    use super::*;
    use crate::quit::{hold_quit, QuitStep};
    use std::sync::mpsc;
    use tauri::Listener;

    #[test]
    fn nobody_to_ask_quits_at_once() {
        let gate = QuitGate::default();
        for _ in 0..2 {
            assert_eq!(gate.begin(false), QuitStep::Proceed);
        }
        // … even while a flush runs whose window is gone.
        assert_eq!(gate.begin(true), QuitStep::Flush);
        assert_eq!(gate.begin(false), QuitStep::Proceed);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn one_flush_until_the_frontend_confirms() {
        let state = Arc::new(test_state());
        // A confirmation nobody asked for does not skip the flush.
        state.quit.confirm();
        assert_eq!(state.quit.begin(true), QuitStep::Flush);
        let waiting = tokio::spawn({
            let state = state.clone();
            async move { state.quit.wait(Duration::from_secs(30)).await }
        });
        // More close / quit signals meanwhile join the running flush.
        for _ in 0..3 {
            assert_eq!(state.quit.begin(true), QuitStep::Wait);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiting.is_finished());
        state.quit.confirm();
        assert!(waiting.await.unwrap());
        assert_eq!(state.quit.begin(true), QuitStep::Proceed);
        state.quit.confirm();
        assert_eq!(state.quit.begin(true), QuitStep::Proceed);
    }

    #[tokio::test]
    async fn a_silent_frontend_is_not_waited_for_longer_than_the_timeout() {
        let gate = QuitGate::default();
        assert_eq!(gate.begin(true), QuitStep::Flush);
        assert!(!gate.wait(Duration::from_millis(50)).await);
        assert_eq!(gate.begin(true), QuitStep::Proceed);

        // Confirmed before anybody waits: not lost.
        let gate = QuitGate::default();
        assert_eq!(gate.begin(true), QuitStep::Flush);
        gate.confirm();
        assert!(gate.wait(Duration::ZERO).await);
    }

    #[test]
    fn app_quit_announces_the_flush_once_and_leaves_after_the_confirmation() {
        let (app, window) = mock_app();
        let handle = app.handle();
        let (announced, announcements) = mpsc::channel();
        window.listen(quit::BEFORE_QUIT_EVENT, move |_| {
            announced.send(()).unwrap();
        });
        let (left, leaving) = mpsc::channel();
        let signal = || {
            let left = left.clone();
            hold_quit(handle, move |_| left.send(()).unwrap())
        };

        // The page has not loaded yet: nothing to flush.
        assert!(!signal());
        invoke(&window, "take_pending_open_files", json!({})).unwrap();
        assert!(signal());
        assert!(signal());
        announcements.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(leaving.recv_timeout(Duration::from_millis(100)).is_err());

        invoke(&window, "confirm_quit_ready", json!({})).unwrap();
        leaving.recv_timeout(Duration::from_secs(2)).unwrap();
        // The exit it triggers goes through, and neither step happened twice.
        assert!(!signal());
        assert!(announcements.try_recv().is_err() && leaving.try_recv().is_err());
    }

    #[test]
    fn closing_without_a_main_window_is_not_held_back() {
        let app = register(mock_builder(), test_state())
            .build(mock_context(noop_assets()))
            .unwrap();
        app.state::<AppState>().take_pending_open_files();
        assert!(!hold_quit(app.handle(), |_| panic!("must not run")));
    }
}

#[test]
fn ipc_bridge_and_acp_commands() {
    let (_app, window) = mock_app();
    let presets = invoke(&window, "acp_presets", json!({})).unwrap();
    assert_eq!(presets.as_array().unwrap().len(), 3);
    assert!(presets[0].get("resolvedPath").is_some() && presets[0].get("isNpx").is_some());

    assert_eq!(
        invoke(&window, "bridge_status", json!({})).unwrap()["running"],
        false
    );
    let started = invoke(
        &window,
        "bridge_start",
        json!({ "request": { "port": 0, "lan": false, "token": null, "allowedTargets": [{ "command": "my-agent", "arguments": "acp" }], "allowPrivateOpenai": null } }),
    )
    .unwrap();
    assert_eq!(started["running"], true);
    assert_eq!(started["token"].as_str().unwrap().len(), 64);
    assert!(started["localUrl"]
        .as_str()
        .unwrap()
        .starts_with("http://127.0.0.1:"));
    assert_eq!(
        invoke(&window, "bridge_status", json!({})).unwrap()["bindAddress"],
        started["bindAddress"]
    );
    let stopped = invoke(&window, "bridge_stop", json!({})).unwrap();
    assert_eq!(stopped["running"], false);

    invoke(
        &window,
        "acp_conversation_close",
        json!({ "conversationId": "unknown" }),
    )
    .unwrap();
    invoke(&window, "acp_prune", json!({ "active": [] })).unwrap();

    if let Some(target) = python_target() {
        let catalog = invoke(&window, "acp_catalog", json!({ "request": target })).unwrap();
        assert_eq!(catalog["defaultModel"], "alpha");
        assert_eq!(catalog["thoughtLevels"]["alpha"][1]["value"], "high");

        let mut send = target.clone();
        send["model"] = json!("beta");
        send["thoughtLevel"] = json!("low");
        send["parts"] = json!([{ "type": "text", "text": "hello" }, { "type": "png", "dataBase64": "iVBORw0KGgo=" }]);
        let reply = invoke(&window, "acp_send", json!({ "request": send })).unwrap();
        assert!(
            reply
                .as_str()
                .unwrap()
                .contains("model=beta level=low images=1"),
            "{reply}"
        );

        let mut open = target.clone();
        open["model"] = json!("alpha");
        open["thoughtLevel"] = json!("high");
        let id = invoke(&window, "acp_conversation_open", json!({ "request": open })).unwrap();
        let id = id.as_str().unwrap().to_owned();
        for turn in 1..=2 {
            let reply = invoke(
                &window,
                "acp_conversation_send",
                json!({ "request": { "conversationId": id, "parts": [{ "type": "text", "text": "next" }] } }),
            )
            .unwrap();
            let reply = reply.as_str().unwrap();
            assert!(reply.contains("model=alpha level=high"), "{reply}");
            assert_eq!(reply.contains("turn=2"), turn == 2, "{reply}");
        }
        invoke(
            &window,
            "acp_conversation_close",
            json!({ "conversationId": id }),
        )
        .unwrap();
        assert!(invoke(
            &window,
            "acp_conversation_send",
            json!({ "request": { "conversationId": id, "parts": [{ "type": "text", "text": "x" }] } })
        )
        .is_err());
        invoke(&window, "acp_prune", json!({ "active": [target] })).unwrap();
    }
    invoke(&window, "acp_shutdown", json!({})).unwrap();
}

// MARK: - Reference material (参考资料)

mod reference_tests {
    use super::*;
    use crate::references::{self, SandboxEntry};
    use std::fs;

    fn write(path: &Path, bytes: &[u8]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, bytes).unwrap();
    }

    #[test]
    fn suggest_board_name_falls_back_with_counters() {
        let dir = scratch("names");
        assert_eq!(references::suggest_board_name(&dir, "paper", None), "paper.sumink");
        assert_eq!(
            references::suggest_board_name(&dir, "paper.pdf", Some("pdf")),
            "paper.sumink"
        );
        assert_eq!(
            references::suggest_board_name(&dir, "Paper.PDF", Some(".pdf")),
            "Paper.sumink"
        );
        write(&dir.join("paper.sumink"), b"{}");
        assert_eq!(
            references::suggest_board_name(&dir, "paper", None),
            "paper (2).sumink"
        );
        write(&dir.join("paper (2).sumink"), b"{}");
        write(&dir.join("paper (3).sumink"), b"{}");
        assert_eq!(
            references::suggest_board_name(&dir, "paper", Some("pdf")),
            "paper (4).sumink"
        );
        // Chinese names, unsafe characters and blank stems.
        assert_eq!(
            references::suggest_board_name(&dir, "线性代数 讲义", None),
            "线性代数 讲义.sumink"
        );
        assert_eq!(references::suggest_board_name(&dir, "a/b:c", None), "a_b_c.sumink");
        assert_eq!(references::suggest_board_name(&dir, "  ", None), "未命名.sumink");
        assert_eq!(references::board_file_name("x?y"), "x_y.sumink");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reference_kinds_and_hashes() {
        assert_eq!(references::reference_kind(Path::new("a.PDF")), Some("pdf"));
        assert_eq!(references::reference_kind(Path::new("a.md")), Some("markdown"));
        assert_eq!(references::reference_kind(Path::new("a.markdown")), Some("markdown"));
        assert_eq!(references::reference_kind(Path::new("a.txt")), Some("text"));
        assert_eq!(references::reference_kind(Path::new("a.tex")), Some("text"));
        assert_eq!(references::reference_kind(Path::new("a.docx")), None);
        assert_eq!(references::reference_kind(Path::new("id_rsa")), None);
        assert_eq!(
            references::sha256_bytes(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let dir = scratch("hash");
        write(&dir.join("a.txt"), b"abc");
        let dto = references::describe_reference_file(&dir.join("a.txt")).unwrap();
        assert_eq!(dto.sha256, references::sha256_bytes(b"abc"));
        assert_eq!((dto.kind.as_str(), dto.size, dto.name.as_str()), ("text", 3, "a.txt"));
        assert!(references::describe_reference_file(&dir.join("missing.pdf")).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn scan_respects_depth_cap_hidden_and_extensions() {
        let dir = scratch("scan");
        let root = dir.join("课程");
        write(&root.join("a.pdf"), b"%PDF");
        write(&root.join("b.md"), b"# B");
        write(&root.join("notes.docx"), b"x");
        write(&root.join(".hidden.md"), b"x");
        write(&root.join(".git/c.md"), b"x");
        write(&root.join("node_modules/d.md"), b"x");
        write(&root.join("l1/l2/l3/deep.txt"), b"ok");
        write(&root.join("l1/l2/l3/l4/too-deep.txt"), b"no");
        let single = dir.join("单独.tex");
        write(&single, b"\\frac");

        let scan = references::scan_reference_sources(&[root.clone(), single.clone(), dir.join("missing")]);
        let rels: Vec<_> = scan
            .files
            .iter()
            .map(|f| f.relative_path.clone().unwrap_or_else(|| f.name.clone()))
            .collect();
        assert_eq!(rels, ["a.pdf", "b.md", "l1/l2/l3/deep.txt", "单独.tex"]);
        assert!(!scan.truncated);
        // The too-deep folder and the missing root are reported.
        assert_eq!(scan.skipped_count, 2, "{:?}", scan.skipped);
        assert!(scan.skipped.iter().any(|s| s.ends_with("l4")));
        let a = &scan.files[0];
        assert_eq!(a.kind, "pdf");
        assert_eq!(a.root_path.as_deref(), Some(root.to_string_lossy().as_ref()));
        assert_eq!(scan.files[3].root_path, None);

        // The same file reached twice is listed once.
        let twice = references::scan_reference_sources(&[root.join("a.pdf"), root.clone()]);
        assert_eq!(twice.files.len(), 3);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn scan_caps_file_count_and_size() {
        let dir = scratch("cap");
        for i in 0..45 {
            write(&dir.join(format!("f{i:02}.txt")), b"x");
        }
        let scan = references::scan_reference_sources(&[dir.clone()]);
        assert_eq!(scan.files.len(), references::MAX_SCAN_FILES);
        assert!(scan.truncated);
        assert!(scan.skipped_count >= 1);
        assert_eq!(scan.files[0].name, "f00.txt");

        // > 50 MB is skipped (sparse file: no real disk use).
        let big_dir = scratch("big");
        let big = big_dir.join("huge.pdf");
        let f = fs::File::create(&big).unwrap();
        f.set_len(references::MAX_REFERENCE_BYTES + 1).unwrap();
        write(&big_dir.join("ok.pdf"), b"%PDF");
        let scan = references::scan_reference_sources(&[big_dir.clone()]);
        assert_eq!(scan.files.len(), 1);
        assert_eq!(scan.skipped_count, 1);
        assert!(references::read_reference_bytes(&big, None).is_err());
        assert_eq!(references::read_reference_bytes(&big_dir.join("ok.pdf"), None).unwrap(), b"%PDF");
        assert!(references::read_reference_bytes(&big_dir.join("ok.pdf"), Some(2)).is_err());
        fs::remove_dir_all(dir).unwrap();
        fs::remove_dir_all(big_dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn scan_and_reads_never_follow_symlinks() {
        use std::os::unix::fs::symlink;
        let dir = scratch("links");
        let outside = scratch("links-outside");
        write(&outside.join("secret.md"), b"secret");
        write(&outside.join("deep/inner.md"), b"inner");
        let root = dir.join("root");
        write(&root.join("real.md"), b"real");
        symlink(outside.join("secret.md"), root.join("link.md")).unwrap();
        symlink(outside.join("deep"), root.join("linked-dir")).unwrap();
        symlink(&root, dir.join("root-link")).unwrap();

        let scan = references::scan_reference_sources(&[root.clone(), dir.join("root-link")]);
        let names: Vec<_> = scan.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["real.md"]);
        assert_eq!(scan.skipped_count, 3, "{:?}", scan.skipped);
        assert!(references::read_reference_bytes(&root.join("link.md"), None)
            .unwrap_err()
            .contains("符号链接"));
        // Not a reference type → refused even when it exists.
        write(&dir.join("id_rsa"), b"key");
        assert!(references::read_reference_bytes(&dir.join("id_rsa"), None).is_err());
        fs::remove_dir_all(dir).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    fn read_image_bytes_checks_type_and_size() {
        let dir = scratch("images");
        write(&dir.join("a.png"), b"\x89PNG");
        write(&dir.join("Photo.JPEG"), b"\xff\xd8");
        write(&dir.join("notes.txt"), b"text");
        write(&dir.join("noext"), b"x");
        assert_eq!(references::read_image_bytes(&dir.join("a.png"), None).unwrap(), b"\x89PNG");
        assert_eq!(references::read_image_bytes(&dir.join("Photo.JPEG"), None).unwrap(), b"\xff\xd8");
        for ext in ["gif", "webp", "heic", "heif", "bmp", "avif", "tif", "TIFF", "jpg"] {
            assert!(references::is_image_path(Path::new(&format!("x.{ext}"))), "{ext}");
        }
        // Not a picture → refused even when it exists.
        assert!(references::read_image_bytes(&dir.join("notes.txt"), None)
            .unwrap_err()
            .contains("不是支持的图片类型"));
        assert!(references::read_image_bytes(&dir.join("noext"), None).is_err());
        assert!(references::read_image_bytes(&dir.join("missing.png"), None).is_err());
        // A folder named like a picture is not a regular file.
        fs::create_dir_all(dir.join("folder.png")).unwrap();
        assert!(references::read_image_bytes(&dir.join("folder.png"), None).is_err());
        // Caller limit, and the 25 MB hard cap even when the caller asks for more (sparse file).
        assert!(references::read_image_bytes(&dir.join("a.png"), Some(2)).is_err());
        let big = dir.join("huge.png");
        fs::File::create(&big)
            .unwrap()
            .set_len(references::MAX_IMAGE_BYTES + 1)
            .unwrap();
        assert!(references::read_image_bytes(&big, None).unwrap_err().contains("25 MB"));
        assert!(references::read_image_bytes(&big, Some(u64::MAX)).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn read_image_bytes_refuses_symlinks() {
        use std::os::unix::fs::symlink;
        let dir = scratch("image-links");
        write(&dir.join("real.png"), b"png");
        symlink(dir.join("real.png"), dir.join("link.png")).unwrap();
        assert_eq!(references::read_image_bytes(&dir.join("real.png"), None).unwrap(), b"png");
        assert!(references::read_image_bytes(&dir.join("link.png"), None)
            .unwrap_err()
            .contains("符号链接"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn relative_paths_round_trip() {
        let (board, target) = if cfg!(windows) {
            (r"C:\notes\course\week1.sumink", r"C:\notes\papers\a.pdf")
        } else {
            ("/notes/course/week1.sumink", "/notes/papers/a.pdf")
        };
        assert_eq!(
            references::compute_relative_path(Path::new(board), Path::new(target)).as_deref(),
            Some("../papers/a.pdf")
        );
        let same = if cfg!(windows) { r"C:\notes\course\refs\b.md" } else { "/notes/course/refs/b.md" };
        assert_eq!(
            references::compute_relative_path(Path::new(board), Path::new(same)).as_deref(),
            Some("refs/b.md")
        );
        assert_eq!(references::compute_relative_path(Path::new("rel.sumink"), Path::new(target)), None);
        #[cfg(windows)]
        assert_eq!(
            references::compute_relative_path(Path::new(board), Path::new(r"D:\x.pdf")),
            None
        );

        let dir = scratch("resolve");
        let board = dir.join("course").join("week1.sumink");
        write(&board, b"{}");
        write(&dir.join("papers").join("a.pdf"), b"%PDF");
        let abs = dir.join("papers").join("a.pdf");
        let rel = references::compute_relative_path(&board, &abs).unwrap();
        assert_eq!(rel, "../papers/a.pdf");
        assert_eq!(
            references::resolve_reference_path(Some(&board), Some(&rel), None).map(PathBuf::from),
            Some(abs.clone())
        );
        // Relative path stale → absolute fallback; both missing → None.
        assert_eq!(
            references::resolve_reference_path(Some(&board), Some("gone.pdf"), Some(&abs.to_string_lossy()))
                .map(PathBuf::from),
            Some(abs.clone())
        );
        assert_eq!(
            references::resolve_reference_path(Some(&board), Some("gone.pdf"), Some("/definitely/missing.pdf")),
            None
        );
        assert_eq!(references::resolve_reference_path(None, None, Some("relative.pdf")), None);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn sandbox_paths_are_sanitized_and_traversal_rejected() {
        assert_eq!(references::sanitize_doc_hash("abc-DEF_123").as_deref(), Some("abc-DEF_123"));
        assert_eq!(references::sanitize_doc_hash("../../etc").as_deref(), Some("etc"));
        assert_eq!(references::sanitize_doc_hash("../.."), None);
        assert_eq!(references::sanitize_doc_hash(""), None);
        assert_eq!(references::sanitize_doc_hash(&"a".repeat(100)).unwrap().len(), 64);

        assert!(references::safe_relative_path("refs/a.pdf").is_some());
        assert!(references::safe_relative_path("a\\b.md").is_some());
        for bad in [
            "../a.pdf", "a/../../b.pdf", "/abs/a.pdf", "./a.pdf", ".hidden/a.pdf", "C:/a.pdf",
            "", "a//b.pdf", "a.exe", "manifest.json",
        ] {
            assert!(references::safe_relative_path(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn sandbox_build_copy_manifest_budget_and_cleanup() {
        let base = scratch("sandbox-root");
        let src = scratch("sandbox-src");
        write(&src.join("a.pdf"), b"%PDF-a");
        write(&src.join("b.md"), b"# b");
        let entry = |id: &str, source: PathBuf, rel: &str| SandboxEntry {
            ref_id: id.into(),
            source_path: source.to_string_lossy().into_owned(),
            relative_path: rel.into(),
        };
        let entries = vec![
            entry("ref_1", src.join("a.pdf"), "a.pdf"),
            entry("ref_2", src.join("b.md"), "notes/b.md"),
            entry("ref_3", src.join("b.md"), "../escape.md"),
            entry("ref_4", src.join("missing.pdf"), "missing.pdf"),
            entry("ref_5", src.join("b.md"), "a.pdf"),
            entry("ref_6", PathBuf::from("relative.md"), "rel.md"),
        ];
        let dto = references::prepare_acp_sandbox_in(&base, "doc/../hash", &entries).unwrap();
        let sandbox = PathBuf::from(&dto.sandbox_dir);
        assert!(sandbox.ends_with(Path::new("dochash").join("ref")), "{}", dto.sandbox_dir);
        assert!(sandbox.starts_with(fs::canonicalize(&base).unwrap()));
        assert_eq!(dto.files.len(), 2);
        assert_eq!(dto.total_bytes, 6 + 3);
        assert_eq!(dto.skipped.len(), 4, "{:?}", dto.skipped);
        assert_eq!(fs::read(sandbox.join("notes/b.md")).unwrap(), b"# b");
        assert!(!base.join("escape.md").exists() && !base.join("dochash").join("escape.md").exists());
        let manifest: Value = serde_json::from_slice(&fs::read(sandbox.join("manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest["docHash"], "dochash");
        assert_eq!(manifest["files"][1]["refId"], "ref_2");
        assert_eq!(manifest["files"][1]["relativePath"], "notes/b.md");
        assert_eq!(manifest["files"][0]["sha256"], references::sha256_bytes(b"%PDF-a"));
        // Copies are read-only.
        assert!(fs::metadata(sandbox.join("a.pdf")).unwrap().permissions().readonly());

        // The same material again: the folder an agent may be reading is left alone …
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let inode = || fs::metadata(&sandbox).unwrap().ino();
            let before = inode();
            let same = references::prepare_acp_sandbox_in(&base, "dochash", &entries).unwrap();
            assert_eq!((inode(), same.files.len(), same.skipped.len()), (before, 2, 4));
            // … but an edited file replaces it.
            write(&src.join("b.md"), b"# c");
            references::prepare_acp_sandbox_in(&base, "dochash", &entries).unwrap();
            assert_ne!(inode(), before);
            assert_eq!(fs::read(sandbox.join("notes/b.md")).unwrap(), b"# c");
        }

        // Rebuilding swaps the whole folder atomically (old files gone, no staging left).
        let dto2 = references::prepare_acp_sandbox_in(&base, "dochash", &entries[1..2]).unwrap();
        assert_eq!(dto2.files.len(), 1);
        assert!(!sandbox.join("a.pdf").exists());
        let leftovers: Vec<_> = fs::read_dir(base.join("dochash"))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(leftovers, ["ref"]);

        // Total budget: sparse 50 MB files, the fourth no longer fits in 150 MB.
        let big = scratch("sandbox-big");
        let mut budget = Vec::new();
        for i in 0..4 {
            let p = big.join(format!("p{i}.pdf"));
            fs::File::create(&p).unwrap().set_len(references::MAX_REFERENCE_BYTES).unwrap();
            budget.push(entry(&format!("ref_{i}"), p, &format!("p{i}.pdf")));
        }
        let dto3 = references::prepare_acp_sandbox_in(&base, "budget", &budget).unwrap();
        assert_eq!(dto3.files.len(), 3);
        assert_eq!(dto3.total_bytes, 3 * references::MAX_REFERENCE_BYTES);
        assert_eq!(dto3.skipped, ["p3.pdf (ref_3)"]);
        assert!(dto3.total_bytes <= references::MAX_SANDBOX_BYTES);

        assert!(references::prepare_acp_sandbox_in(&base, "..", &entries).is_err());
        references::cleanup_acp_sandbox_in(&base, "dochash").unwrap();
        assert!(!base.join("dochash").exists());
        references::cleanup_acp_sandbox_in(&base, "dochash").unwrap();
        references::cleanup_all_sandboxes_in(&base);
        assert!(!base.exists());
        fs::remove_dir_all(src).unwrap();
        fs::remove_dir_all(big).unwrap();
    }

    #[test]
    fn processes_do_not_touch_each_others_sandboxes() {
        assert_eq!(
            references::process_sandbox_root().parent(),
            Some(references::sandbox_root().as_path())
        );
        // Two instances of the app with the same document open, below the real `docs` so that the
        // ACP client's own check applies.
        let src = scratch("instances-src");
        write(&src.join("a.md"), b"# a");
        let entries = [SandboxEntry {
            ref_id: "ref_1".into(),
            source_path: src.join("a.md").to_string_lossy().into_owned(),
            relative_path: "a.md".into(),
        }];
        let root =
            |n: u32| references::sandbox_root().join(format!("test{}-p{n}", std::process::id()));
        let (p1, p2) = (root(1), root(2));
        let prepare = |root: &Path| {
            let dto = references::prepare_acp_sandbox_in(root, "doc", &entries).unwrap();
            let dir = PathBuf::from(dto.sandbox_dir);
            assert_eq!(sumink_acp::canonical_sandbox(&dir).unwrap(), dir);
            dir
        };
        let (first, second) = (prepare(&p1), prepare(&p2));
        assert_ne!(first, second);

        references::cleanup_acp_sandbox_in(&p1, "doc").unwrap();
        assert!(!first.exists() && second.join("a.md").is_file());
        prepare(&p1);
        // One instance quits.
        references::cleanup_all_sandboxes_in(&p1);
        assert!(!p1.exists() && second.join("a.md").is_file());
        references::cleanup_all_sandboxes_in(&p2);
        fs::remove_dir_all(src).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn sandbox_refuses_symlinked_sources() {
        use std::os::unix::fs::symlink;
        let base = scratch("sandbox-links");
        let src = scratch("sandbox-links-src");
        write(&src.join("real.md"), b"x");
        symlink(src.join("real.md"), src.join("link.md")).unwrap();
        let dto = references::prepare_acp_sandbox_in(
            &base,
            "links",
            &[SandboxEntry {
                ref_id: "ref_1".into(),
                source_path: src.join("link.md").to_string_lossy().into_owned(),
                relative_path: "link.md".into(),
            }],
        )
        .unwrap();
        assert!(dto.files.is_empty());
        assert_eq!(dto.skipped.len(), 1);
        references::cleanup_all_sandboxes_in(&base);
        fs::remove_dir_all(src).unwrap();
    }

    // MARK: IPC (exact adapter command + argument names)

    #[test]
    fn ipc_reference_commands() {
        let (_app, window) = mock_app();
        let dir = scratch("ipc-refs");
        write(&dir.join("课程/a.pdf"), b"%PDF-1.4");
        write(&dir.join("课程/b.md"), b"# B");
        let scan = invoke(
            &window,
            "scan_reference_sources",
            json!({ "roots": [dir.join("课程")] }),
        )
        .unwrap();
        assert_eq!(scan["files"].as_array().unwrap().len(), 2);
        assert_eq!(scan["files"][0]["kind"], "pdf");
        assert_eq!(scan["files"][0]["relativePath"], "a.pdf");
        assert_eq!(scan["files"][0]["sha256"].as_str().unwrap().len(), 64);
        assert_eq!(scan["truncated"], false);
        assert_eq!(scan["skippedCount"], 0);

        // Raw bytes come back as a binary response.
        let raw = get_ipc_response(
            &window,
            InvokeRequest {
                cmd: "read_reference_bytes".into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: if cfg!(any(windows, target_os = "android")) {
                    "http://tauri.localhost/"
                } else {
                    "tauri://localhost/"
                }
                .parse()
                .unwrap(),
                body: InvokeBody::Json(json!({ "path": dir.join("课程/a.pdf"), "maxBytes": null })),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        )
        .unwrap();
        match raw {
            tauri::ipc::InvokeResponseBody::Raw(bytes) => assert_eq!(bytes, b"%PDF-1.4"),
            other => panic!("expected raw bytes, got {other:?}"),
        }
        assert!(invoke(
            &window,
            "read_reference_bytes",
            json!({ "path": dir.join("课程/a.pdf"), "maxBytes": 3 })
        )
        .is_err());

        // Dropped pictures: binary bytes back; other types refused.
        write(&dir.join("pic.PNG"), b"\x89PNG");
        let raw = get_ipc_response(
            &window,
            InvokeRequest {
                cmd: "read_image_bytes".into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: if cfg!(any(windows, target_os = "android")) {
                    "http://tauri.localhost/"
                } else {
                    "tauri://localhost/"
                }
                .parse()
                .unwrap(),
                body: InvokeBody::Json(json!({ "path": dir.join("pic.PNG"), "maxBytes": null })),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        )
        .unwrap();
        match raw {
            tauri::ipc::InvokeResponseBody::Raw(bytes) => assert_eq!(bytes, b"\x89PNG"),
            other => panic!("expected raw bytes, got {other:?}"),
        }
        assert!(invoke(
            &window,
            "read_image_bytes",
            json!({ "path": dir.join("课程/a.pdf"), "maxBytes": null })
        )
        .is_err());

        let name = invoke(
            &window,
            "suggest_board_name",
            json!({ "dir": dir.join("课程"), "refStem": "a.pdf", "refExt": "pdf" }),
        )
        .unwrap();
        assert_eq!(name, "a.sumink");

        let board = dir.join("notes").join("a.sumink");
        let rel = invoke(
            &window,
            "compute_relative_path",
            json!({ "boardPath": board, "targetPath": dir.join("课程/a.pdf") }),
        )
        .unwrap();
        assert_eq!(rel, "../课程/a.pdf");
        write(&board, b"{}");
        let resolved = invoke(
            &window,
            "resolve_reference_path",
            json!({ "boardPath": board, "relPath": rel, "absPath": null }),
        )
        .unwrap();
        assert_eq!(PathBuf::from(resolved.as_str().unwrap()), dir.join("课程/a.pdf"));

        let doc = format!("ipc-{}", std::process::id());
        let sandbox = invoke(
            &window,
            "prepare_acp_sandbox",
            json!({ "docHash": doc, "entries": [{ "refId": "ref_1", "sourcePath": dir.join("课程/b.md"), "relativePath": "b.md" }] }),
        )
        .unwrap();
        assert_eq!(sandbox["files"][0]["refId"], "ref_1");
        let sandbox_dir = PathBuf::from(sandbox["sandboxDir"].as_str().unwrap());
        assert!(sandbox_dir.join("manifest.json").is_file());
        assert_eq!(
            sandbox_dir,
            references::process_sandbox_root()
                .join(&doc)
                .join("ref")
                .canonicalize()
                .unwrap()
        );
        invoke(&window, "cleanup_acp_sandbox", json!({ "docHash": doc })).unwrap();
        assert!(!sandbox_dir.exists());

        invoke(
            &window,
            "menu_set_enabled",
            json!({ "action": "formula", "enabled": false }),
        )
        .unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cleaning_a_sandbox_stops_the_agent_working_in_it() {
        let Some(target) = python_target() else { return };
        let dir = scratch("sandbox-agent");
        write(&dir.join("a.md"), b"# a");
        let (_app, window) = mock_app();
        let doc = format!("agent-{}", std::process::id());
        let ask = || {
            let sandbox = invoke(
                &window,
                "prepare_acp_sandbox",
                json!({ "docHash": doc, "entries": [{ "refId": "ref_1", "sourcePath": dir.join("a.md"), "relativePath": "a.md" }] }),
            )
            .unwrap();
            let mut request = target.clone();
            request["model"] = json!("");
            request["thoughtLevel"] = json!("");
            request["sandboxDir"] = sandbox["sandboxDir"].clone();
            request["parts"] = json!([{ "type": "text", "text": "PID" }]);
            invoke(&window, "acp_send", json!({ "request": request })).unwrap()
        };
        let first = ask();
        assert_eq!(ask(), first);
        invoke(&window, "cleanup_acp_sandbox", json!({ "docHash": doc })).unwrap();
        assert_ne!(ask(), first);
        invoke(&window, "cleanup_acp_sandbox", json!({ "docHash": doc })).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn menu_actions_match_the_web_contract() {
        // The ids are shared with the webview, which reads them from this very list.
        let contract = include_str!("../../../../web/src/platform/types.ts");
        let list = contract
            .split_once("export const MENU_ACTIONS")
            .and_then(|(_, rest)| rest.split_once("= ["))
            .and_then(|(_, rest)| rest.split_once(']'))
            .map(|(list, _)| list)
            .expect("MENU_ACTIONS in platform/types.ts");
        let web: Vec<&str> = list.split('\'').skip(1).step_by(2).collect();
        assert_eq!(web, crate::menu::MENU_ACTIONS);
    }

    /// Reads the source: a real menu can only be built on the main thread, where no test runs.
    #[test]
    fn every_menu_action_has_its_menu_item() {
        let menu: String = include_str!("menu.rs")
            .split_once("pub fn build")
            .map(|(_, build)| build.split_whitespace().collect())
            .unwrap();
        for id in crate::menu::MENU_ACTIONS {
            assert_eq!(menu.matches(&format!("app,\"{id}\",")).count(), 1, "{id}");
        }
        assert!(menu.contains(r#"item(app,"settings","设置…",Some("CmdOrCtrl+,"))"#));
        assert!(menu.contains(r#""shortcuts","快捷键说明",Some("CmdOrCtrl+/")"#));
    }
}
