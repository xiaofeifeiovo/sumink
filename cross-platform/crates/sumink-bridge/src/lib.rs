mod allow;
mod proxy;
use allow::AllowList;
use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit, Path, Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use sumink_acp::*;
pub use proxy::{forward_openai_request, openai_client, OpenAiProxyRequest, OpenAiProxyResponse};
/// Re-exported for the mobile shells, which link this crate but not `sumink-acp` itself.
pub use sumink_acp::CancellationToken;
use proxy::ProxyError;
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    net::{Ipv4Addr, SocketAddr, UdpSocket},
    sync::Arc,
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{net::TcpListener, task::JoinHandle};

#[derive(Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BridgeStartRequest {
    pub port: u16,
    pub lan: bool,
    pub token: Option<String>,
    /// ACP command lines remote clients may run besides the built-in presets: the providers
    /// configured on the desktop.
    pub allowed_targets: Vec<AcpTargetRequest>,
    /// Whether `/v1/openai/proxy` may reach this machine and its local networks. Unset, that is
    /// allowed only while the Bridge itself listens on this machine alone.
    pub allow_private_openai: Option<bool>,
}
impl Default for BridgeStartRequest {
    fn default() -> Self {
        Self {
            port: 18420,
            lan: false,
            token: None,
            allowed_targets: Vec::new(),
            allow_private_openai: None,
        }
    }
}
/// How often abandoned conversations are looked for.
const REAP_INTERVAL: Duration = Duration::from_secs(60);
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStatusDto {
    pub running: bool,
    pub bind_address: String,
    pub local_url: String,
    pub lan_urls: Vec<String>,
    pub lan_enabled: bool,
    pub token: String,
}
#[derive(Clone)]
struct App {
    pool: Arc<AcpPool>,
    token: Arc<str>,
    http: reqwest::Client,
    allow_private_openai: bool,
    allowed: Arc<AllowList>,
    stop: CancellationToken,
}
impl App {
    fn check_target(&self, command: &str, arguments: &str) -> Result<(), ApiError> {
        let target = AcpTargetRequest {
            command: command.into(),
            arguments: arguments.into(),
        };
        if self.allowed.permits(&target) {
            Ok(())
        } else {
            Err(ApiError(
                StatusCode::FORBIDDEN,
                "该 ACP 命令未在桌面端允许列表中".into(),
            ))
        }
    }
}
pub struct BridgeServer;
pub struct BridgeHandle {
    info: BridgeStatusDto,
    stop: CancellationToken,
    task: Option<JoinHandle<()>>,
}
impl BridgeHandle {
    pub fn status(&self) -> BridgeStatusDto {
        let mut info = self.info.clone();
        info.running = self.task.as_ref().is_some_and(|t| !t.is_finished());
        info
    }
    pub async fn shutdown(mut self) {
        self.stop.cancel();
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}
impl Drop for BridgeHandle {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}
fn lan_url(port: u16) -> Option<String> {
    let sock = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    // connect() only consults the routing table for a UDP socket.
    sock.connect(("192.0.2.1", 9)).ok()?;
    let ip = sock.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then(|| format!("http://{ip}:{port}"))
}
impl BridgeServer {
    pub async fn start(
        pool: Arc<AcpPool>,
        req: BridgeStartRequest,
    ) -> Result<BridgeHandle, String> {
        let token = match req.token.filter(|t| !t.is_empty()) {
            Some(t) if !t.bytes().all(|b| b.is_ascii_graphic()) => {
                return Err("令牌含无效字符".into())
            }
            Some(t) => t,
            None => {
                let mut bytes = [0u8; 32];
                OsRng
                    .try_fill_bytes(&mut bytes)
                    .map_err(|e| e.to_string())?;
                bytes.iter().map(|b| format!("{b:02x}")).collect()
            }
        };
        let addr = SocketAddr::from((
            if req.lan {
                Ipv4Addr::UNSPECIFIED
            } else {
                Ipv4Addr::LOCALHOST
            },
            req.port,
        ));
        let listener = TcpListener::bind(addr).await.map_err(|e| e.to_string())?;
        let bound = listener.local_addr().map_err(|e| e.to_string())?;
        let port = bound.port();
        let info = BridgeStatusDto {
            running: true,
            bind_address: bound.to_string(),
            local_url: format!("http://127.0.0.1:{port}"),
            lan_urls: if req.lan {
                lan_url(port).into_iter().collect()
            } else {
                vec![]
            },
            lan_enabled: req.lan,
            token: token.clone(),
        };
        let stop = CancellationToken::new();
        let allow_private_openai = req.allow_private_openai.unwrap_or(!req.lan);
        let state = App {
            allowed: Arc::new(AllowList::new(&pool, &req.allowed_targets)),
            pool: pool.clone(),
            token: token.into(),
            http: openai_client(allow_private_openai).map_err(|e| e.to_string())?,
            allow_private_openai,
            stop: stop.clone(),
        };
        let app = Router::new()
            .route("/health", get(health))
            .route("/v1/presets", get(presets))
            .route("/v1/acp/catalog", post(catalog))
            .route("/v1/acp/send", post(send))
            .route("/v1/acp/conversations", post(open))
            .route("/v1/acp/conversations/{id}/send", post(turn))
            .route("/v1/acp/conversations/{id}", delete(close))
            .route("/v1/openai/proxy", post(openai))
            .fallback(|| async { error(StatusCode::NOT_FOUND, "路径不存在") })
            .method_not_allowed_fallback(|| async {
                error(StatusCode::METHOD_NOT_ALLOWED, "方法不受支持")
            })
            .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
            .layer(middleware::from_fn_with_state(state.clone(), access))
            .with_state(state);
        let closing = stop.clone();
        tokio::spawn(async move {
            // A client that vanished never closes its conversations.
            let mut tick = tokio::time::interval(REAP_INTERVAL);
            loop {
                tokio::select! {
                    _ = closing.cancelled() => break,
                    _ = tick.tick() => pool.reap_idle_conversations(),
                };
            }
        });
        let signal = stop.clone();
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(signal.cancelled_owned())
                .await;
        });
        Ok(BridgeHandle {
            info,
            stop,
            task: Some(task),
        })
    }
}

async fn health() -> Json<Value> {
    Json(json!({"ok": true, "name": "Sumink Bridge", "version": "0.1.0", "requiresAuth": true}))
}

async fn presets(State(s): State<App>) -> Json<Value> {
    Json(json!({"presets": s.pool.presets()}))
}

fn error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({"error":message}))).into_response()
}
async fn access(State(s): State<App>, req: Request, next: Next) -> Response {
    let mut res = if req.method() == Method::OPTIONS {
        StatusCode::NO_CONTENT.into_response()
    } else if req.uri().path().starts_with("/v1/")
        && !req
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split_once(' '))
            .is_some_and(|(scheme, token)| {
                scheme.eq_ignore_ascii_case("bearer")
                    && bool::from(token.as_bytes().ct_eq(s.token.as_bytes()))
            })
    {
        error(StatusCode::UNAUTHORIZED, "unauthorized")
    } else {
        tokio::select! {_ = s.stop.cancelled()=>error(StatusCode::SERVICE_UNAVAILABLE,"服务已关闭"), res=next.run(req)=>res}
    };
    for (k, v) in [
        (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
        (
            header::ACCESS_CONTROL_ALLOW_METHODS,
            "GET, POST, DELETE, OPTIONS",
        ),
        (
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            "Authorization, Content-Type",
        ),
    ] {
        res.headers_mut().insert(k, HeaderValue::from_static(v));
    }
    res
}
struct ApiError(StatusCode, String);
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        error(self.0, &self.1)
    }
}
impl From<AcpError> for ApiError {
    fn from(e: AcpError) -> Self {
        let status = match e {
            AcpError::UnknownConversation => StatusCode::NOT_FOUND,
            AcpError::UnknownOption(_) | AcpError::ImageNotSupported => StatusCode::BAD_REQUEST,
            _ => StatusCode::BAD_GATEWAY,
        };
        Self(status, e.to_string())
    }
}
impl From<ProxyError> for ApiError {
    fn from(e: ProxyError) -> Self {
        let status = match e {
            ProxyError::Invalid(_) => StatusCode::BAD_REQUEST,
            ProxyError::Blocked(_) => StatusCode::FORBIDDEN,
            ProxyError::Upstream(_) => StatusCode::BAD_GATEWAY,
        };
        Self(status, e.to_string())
    }
}
impl From<JsonRejection> for ApiError {
    fn from(e: JsonRejection) -> Self {
        Self(StatusCode::BAD_REQUEST, e.body_text())
    }
}
type Input<T> = Result<Json<T>, JsonRejection>;
type Output<T> = Result<Json<T>, ApiError>;
async fn catalog(State(s): State<App>, req: Input<AcpTargetRequest>) -> Output<AcpModelCatalog> {
    let target = req?.0;
    s.check_target(&target.command, &target.arguments)?;
    Ok(Json(s.pool.catalog(target).await?))
}
async fn send(State(s): State<App>, req: Input<AcpSendRequest>) -> Output<Value> {
    let mut request = req?.0;
    s.check_target(&request.command, &request.arguments)?;
    // Remote clients cannot grant access to desktop reference copies.
    request.sandbox_dir = None;
    Ok(Json(json!({"text":s.pool.send(request).await?})))
}
async fn open(State(s): State<App>, req: Input<AcpConversationOpenRequest>) -> Output<Value> {
    let mut request = req?.0;
    s.check_target(&request.command, &request.arguments)?;
    request.sandbox_dir = None;
    Ok(Json(
        json!({"conversationId":s.pool.open_conversation(request).await?}),
    ))
}
#[derive(Deserialize)]
struct Turn {
    parts: Vec<PromptPart>,
}
async fn turn(State(s): State<App>, Path(id): Path<String>, req: Input<Turn>) -> Output<Value> {
    Ok(Json(
        json!({"text":s.pool.send_conversation(&id,req?.0.parts).await?}),
    ))
}
async fn close(State(s): State<App>, Path(id): Path<String>) -> Output<Value> {
    s.pool.close_conversation(&id).await?;
    Ok(Json(json!({"ok":true})))
}
async fn openai(
    State(s): State<App>,
    req: Input<OpenAiProxyRequest>,
) -> Output<OpenAiProxyResponse> {
    Ok(Json(
        proxy::forward(&s.http, req?.0, s.allow_private_openai).await?,
    ))
}
