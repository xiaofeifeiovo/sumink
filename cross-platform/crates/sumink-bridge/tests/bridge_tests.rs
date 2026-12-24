use axum::{
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use sumink_acp::{config, AcpPool, AcpTargetRequest};
use sumink_bridge::*;
use reqwest::{Client, Method};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

async fn start() -> (BridgeHandle, Client, BridgeStatusDto) {
    start_with(BridgeStartRequest::default()).await
}
async fn start_with(req: BridgeStartRequest) -> (BridgeHandle, Client, BridgeStatusDto) {
    let server = BridgeServer::start(
        Arc::new(AcpPool::new()),
        BridgeStartRequest { port: 0, ..req },
    )
    .await
    .unwrap();
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap();
    let status = server.status();
    (server, client, status)
}
fn python() -> std::path::PathBuf {
    ["/usr/bin/python3", "python3", "python"]
        .iter()
        .find_map(|p| config::locate(p))
        .unwrap()
}
fn mock_agent() -> AcpTargetRequest {
    AcpTargetRequest {
        command: python().to_string_lossy().into_owned(),
        arguments: format!(
            "-B \"{}/../sumink-acp/tests/fixtures/mock_agent.py\"",
            env!("CARGO_MANIFEST_DIR")
        ),
    }
}
async fn call(c: &Client, s: &BridgeStatusDto, path: &str, body: Value) -> (StatusCode, Value) {
    let r = c
        .post(format!("{}{path}", s.local_url))
        .bearer_auth(&s.token)
        .json(&body)
        .send()
        .await
        .unwrap();
    (r.status(), r.json().await.unwrap())
}
#[tokio::test]
async fn access_status_and_shutdown() {
    let (server, c, s) = start().await;
    assert!(s.running && !s.lan_enabled && s.lan_urls.is_empty());
    assert_eq!(s.token.len(), 64);
    assert!(s.token.bytes().all(|c| c.is_ascii_hexdigit()));
    assert!(s.bind_address.starts_with("127.0.0.1:"));
    let health: Value = c
        .get(format!("{}/health", s.local_url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        health,
        json!({"name":"Sumink Bridge","version":"0.1.0","ok":true,"requiresAuth":true})
    );
    let url = format!("{}/v1/presets", s.local_url);
    for token in [None, Some("wrong")] {
        let req = c.get(&url);
        let req = if let Some(t) = token {
            req.bearer_auth(t)
        } else {
            req
        };
        let r = req.send().await.unwrap();
        assert_eq!(r.status(), 401);
        assert_eq!(r.headers()["access-control-allow-origin"], "*");
        assert_eq!(
            r.json::<Value>().await.unwrap(),
            json!({"error":"unauthorized"})
        );
    }
    let r = c.request(Method::OPTIONS, &url).send().await.unwrap();
    assert_eq!(r.status(), 204);
    assert_eq!(
        r.headers()["access-control-allow-methods"],
        "GET, POST, DELETE, OPTIONS"
    );
    assert_eq!(
        r.headers()["access-control-allow-headers"],
        "Authorization, Content-Type"
    );
    let r = c
        .get(&url)
        .bearer_auth(&s.token)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(r["presets"].as_array().unwrap().len(), 3);
    let (status, body) = call(&c, &s, "/v1/acp/send", json!({})).await;
    assert_eq!(status, 400);
    assert!(body["error"].is_string());
    server.shutdown().await;
    assert!(tokio::net::TcpStream::connect(&s.bind_address)
        .await
        .is_err());
}
#[tokio::test]
async fn acp_over_http() {
    // As the desktop does it with the ACP providers of its settings.
    let (server, c, s) = start_with(BridgeStartRequest {
        allowed_targets: vec![mock_agent()],
        ..Default::default()
    })
    .await;
    let target = serde_json::to_value(mock_agent()).unwrap();
    let (status, catalog) = call(&c, &s, "/v1/acp/catalog", target.clone()).await;
    assert_eq!(status, 200);
    assert_eq!(catalog["defaultModel"], "alpha");
    assert!(catalog["thoughtLevels"]["beta"].is_array());
    let mut req = target;
    req["model"] = json!("beta");
    req["thoughtLevel"] = json!("low");
    let (status, id) = call(&c, &s, "/v1/acp/conversations", req.clone()).await;
    assert_eq!(status, 200);
    let endpoint = format!(
        "/v1/acp/conversations/{}",
        id["conversationId"].as_str().unwrap()
    );
    let parts = json!([{"type":"text","text":"hi"},{"type":"png","dataBase64":"AA=="}]);
    req["parts"] = parts.clone();
    let (status, text) = call(&c, &s, "/v1/acp/send", req).await;
    assert_eq!(status, 200);
    assert!(text["text"]
        .as_str()
        .unwrap()
        .contains("model=beta level=low images=1 permission=no"));
    for second in [false, true] {
        let (status, r) = call(&c, &s, &format!("{endpoint}/send"), json!({"parts":parts})).await;
        assert_eq!(status, 200);
        assert_eq!(r["text"].as_str().unwrap().contains("turn=2"), second);
    }
    let r = c
        .delete(format!("{}{endpoint}", s.local_url))
        .bearer_auth(&s.token)
        .send()
        .await
        .unwrap();
    assert_eq!(r.json::<Value>().await.unwrap(), json!({"ok":true}));
    assert_eq!(
        call(&c, &s, &format!("{endpoint}/send"), json!({"parts":parts}))
            .await
            .0,
        404
    );
    server.shutdown().await;
}
#[tokio::test]
async fn openai_proxy_preserves_status_headers_and_body() {
    let stub = Router::new()
        .route(
            "/v1/models",
            get(|headers: HeaderMap| async move {
                if headers.get(header::AUTHORIZATION).is_none() {
                    (StatusCode::UNAUTHORIZED, Json(json!({"error":"key"}))).into_response()
                } else {
                    Json(json!({"data":["alpha"]})).into_response()
                }
            }),
        )
        .route(
            "/v1/chat/completions",
            post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                assert_eq!(headers[header::AUTHORIZATION], "Bearer upstream-key");
                (
                    if body["model"] == "limited" {
                        StatusCode::TOO_MANY_REQUESTS
                    } else {
                        StatusCode::OK
                    },
                    Json(body),
                )
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1/", listener.local_addr().unwrap());
    let upstream = tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
    let (server, c, s) = start().await;
    for (path, method, model, key, status, expected) in [
        ("models", "GET", "", None, 401, json!({"error":"key"})),
        (
            "models",
            "GET",
            "",
            Some("upstream-key"),
            200,
            json!({"data":["alpha"]}),
        ),
        (
            "chat/completions",
            "POST",
            "alpha",
            Some("upstream-key"),
            200,
            json!({"model":"alpha"}),
        ),
        (
            "chat/completions",
            "POST",
            "limited",
            Some("upstream-key"),
            429,
            json!({"model":"limited"}),
        ),
    ] {
        let body = if method == "POST" {
            json!({"model":model})
        } else {
            Value::Null
        };
        let (code, result) = call(
            &c,
            &s,
            "/v1/openai/proxy",
            json!({"baseUrl":base,"path":path,"method":method,"apiKey":key,"body":body}),
        )
        .await;
        assert_eq!(code, 200);
        assert_eq!(result["status"], status);
        assert_eq!(result["contentType"], "application/json");
        assert_eq!(
            serde_json::from_str::<Value>(result["body"].as_str().unwrap()).unwrap(),
            expected
        );
    }
    for (url, path) in [
        ("file:///private", "models"),
        (&base, "../models"),
        (&base, "//example.com"),
    ] {
        assert_eq!(
            call(
                &c,
                &s,
                "/v1/openai/proxy",
                json!({"baseUrl":url,"path":path,"method":"GET"})
            )
            .await
            .0,
            400
        );
    }
    server.shutdown().await;
    upstream.abort();
}

#[tokio::test]
async fn only_allowed_acp_commands_run() {
    let marker = std::env::temp_dir().join(format!("sumink-bridge-marker-{}", std::process::id()));
    let _ = std::fs::remove_file(&marker);
    let agent = mock_agent();
    let (server, c, s) = start_with(BridgeStartRequest {
        allowed_targets: vec![agent.clone()],
        ..Default::default()
    })
    .await;
    let touch = format!("touch '{}'", marker.display());
    let script = format!("-c \"open(r'{}','w')\"", marker.display());
    for (command, arguments) in [
        ("/bin/sh".to_owned(), format!("-c \"{touch}\"")),
        ("sh".to_owned(), format!("-c \"{touch}\"")),
        // The program is allowed, but not with these arguments.
        (agent.command.clone(), script),
        (agent.command.clone(), format!("{} extra", agent.arguments)),
        ("npx".to_owned(), "-y some-other-package".to_owned()),
        ("no-such-command".to_owned(), String::new()),
        (String::new(), String::new()),
    ] {
        for path in ["catalog", "send", "conversations"] {
            let (status, body) = call(
                &c,
                &s,
                &format!("/v1/acp/{path}"),
                json!({"command":command,"arguments":arguments,"model":"","thoughtLevel":"","parts":[]}),
            )
            .await;
            assert_eq!(status, 403, "{path} {command} {arguments}");
            assert_eq!(body, json!({"error":"该 ACP 命令未在桌面端允许列表中"}));
        }
    }
    assert!(!marker.exists());
    // The allowed one runs, however its command line is spelled.
    let (status, _) = call(
        &c,
        &s,
        "/v1/acp/catalog",
        json!({"command":format!(" {} ", agent.command),"arguments":agent.arguments.replace("-B ", "  '-B'   ")}),
    )
    .await;
    assert_eq!(status, 200);
    server.shutdown().await;

    // Without the setting only the built-in presets are left.
    let (server, c, s) = start().await;
    let (status, _) = call(&c, &s, "/v1/acp/catalog", json!(agent)).await;
    assert_eq!(status, 403);
    server.shutdown().await;
}

#[tokio::test]
async fn openai_proxy_blocks_unsafe_and_private_hosts() {
    let stub = Router::new().route("/v1/models", get(|| async { Json(json!({"data":[]})) }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let upstream = tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
    let local = [
        format!("http://127.0.0.1:{port}/v1"),
        format!("http://localhost:{port}/v1"),
    ];
    // (LAN, allowPrivateOpenai) -> whether this machine's own services can be reached.
    for (lan, setting, reachable) in [
        (false, None, true),
        (false, Some(false), false),
        (true, None, false),
        (true, Some(false), false),
        (true, Some(true), true),
    ] {
        let (server, c, s) = start_with(BridgeStartRequest {
            lan,
            allow_private_openai: setting,
            ..Default::default()
        })
        .await;
        assert_eq!(s.lan_enabled, lan);
        let proxy = async |base: &str| {
            let body = json!({"baseUrl":base,"path":"models","method":"GET"});
            call(&c, &s, "/v1/openai/proxy", body).await
        };
        for base in &local {
            let (status, body) = proxy(base).await;
            let label = format!("lan={lan} setting={setting:?} {base}: {body}");
            if reachable {
                assert_eq!(
                    (status.as_u16(), &body["status"]),
                    (200, &json!(200)),
                    "{label}"
                );
            } else {
                assert_eq!(status, 403, "{label}");
                assert!(body["error"].as_str().unwrap().contains("内网"), "{label}");
            }
        }
        if !reachable {
            for base in ["http://192.168.1.10/v1", "http://[fd12::1]/v1"] {
                assert_eq!(proxy(base).await.0, 403, "{base}");
            }
        }
        for base in [
            "http://169.254.169.254/latest/meta-data",
            "http://[::ffff:169.254.169.254]/v1",
            &format!("http://0.0.0.0:{port}/v1"),
        ] {
            let (status, body) = proxy(base).await;
            assert_eq!(status, 403, "{base}");
            assert!(body["error"].as_str().unwrap().contains("元数据"), "{body}");
        }
        server.shutdown().await;
    }
    upstream.abort();
}

#[test]
fn start_request_wire_format() {
    let req: BridgeStartRequest = serde_json::from_value(json!({"port":1,"lan":true,"token":null,
        "allowedTargets":[{"command":"my-agent","arguments":"acp"}],"allowPrivateOpenai":true}))
    .unwrap();
    assert_eq!(req.allowed_targets[0].command, "my-agent");
    assert_eq!(req.allow_private_openai, Some(true));
    // What clients sent before these fields existed.
    let old: BridgeStartRequest =
        serde_json::from_value(json!({"port":1,"lan":false,"token":null})).unwrap();
    assert!(old.allowed_targets.is_empty() && old.allow_private_openai.is_none());
}
