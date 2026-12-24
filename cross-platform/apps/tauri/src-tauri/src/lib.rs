//! Sumink Tauri v2 shell: hosts the `web/` frontend and implements the IPC commands of
//! STAGE3_CONTRACT §4 (invoked from `web/src/platform/tauriAdapter.ts`).
//!
//! Desktop (macOS / Windows / Linux) links the Rust ACP client (`sumink-acp`) and can run the
//! Companion Bridge (`sumink-bridge`) in-process; mobile (iPadOS / Android) only keeps the
//! CORS-free OpenAI proxy and file commands, and answers the ACP/bridge commands with a clean
//! "unsupported" result.

pub mod clipboard;
mod commands;
pub mod files;
pub mod inflight;
pub mod keychain;
#[cfg(desktop)]
mod menu;
#[cfg(target_os = "macos")]
mod pressure;
pub mod quit;
pub mod references;
#[cfg(target_os = "macos")]
mod terminate;

#[cfg(desktop)]
use sumink_bridge::BridgeStatusDto;
use clipboard::ClipboardWriter;
use inflight::InflightRequests;
use keychain::SecretStore;
use quit::QuitGate;
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{Emitter, Manager, Runtime};

pub const MAIN_WINDOW: &str = "main";
pub const OPEN_FILE_EVENT: &str = "sumink://open-file";

/// The error of a request stopped with `openai_cancel` / `acp_cancel` (same text as
/// `sumink_acp::AcpError::Cancelled`).
pub const REQUEST_CANCELLED: &str = "请求已取消";
/// Shown when a mobile shell is asked for a desktop-only service.
pub const ACP_UNSUPPORTED: &str =
    "此平台无法运行本地 ACP agent，请在设置里连接桌面端的 Companion Bridge";
pub const BRIDGE_UNSUPPORTED: &str = "此平台无法运行 Companion Bridge 服务";
/// Shown when a mobile shell is asked for a folder picker / file-manager reveal.
pub const FOLDER_UNSUPPORTED: &str = "此平台不支持选择或显示文件夹";

/// Contract `PlatformInfoDto`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfoDto {
    pub platform: &'static str,
    pub is_mobile: bool,
    pub supports_acp: bool,
    pub supports_keychain: bool,
    pub supports_bridge_server: bool,
}

pub fn platform_info() -> PlatformInfoDto {
    let platform = if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "android") {
        "android"
    } else {
        "linux"
    };
    let mobile = cfg!(any(target_os = "ios", target_os = "android"));
    PlatformInfoDto {
        platform,
        is_mobile: mobile,
        supports_acp: !mobile,
        supports_keychain: keychain::PLATFORM_HAS_KEYCHAIN,
        supports_bridge_server: !mobile,
    }
}

#[derive(Clone, Serialize)]
pub struct OpenFilePayload {
    pub path: String,
}

/// State shared by every IPC command.
pub struct AppState {
    /// OpenAI-compatible proxy client ([`sumink_bridge::openai_client`]: bounded waiting, no
    /// redirects, local model servers allowed).
    pub http_client: reqwest::Client,
    /// Running AI requests the frontend may cancel by id.
    pub inflight: InflightRequests,
    /// Holds quitting back until the frontend has saved.
    pub quit: QuitGate,
    #[cfg(desktop)]
    pub acp_pool: Arc<sumink_acp::AcpPool>,
    /// Held while a document's ACP sandbox is built or removed: requests started together share one
    /// folder, and a removal waits for agents to exit before it deletes anything.
    #[cfg(desktop)]
    pub sandbox_lock: tokio::sync::Mutex<()>,
    /// The in-process Companion Bridge, when started from Settings.
    #[cfg(desktop)]
    pub bridge: tokio::sync::Mutex<Option<sumink_bridge::BridgeHandle>>,
    pub keychain: Arc<dyn SecretStore>,
    /// Clipboard override (tests install a [`clipboard::MemoryClipboard`]); `None` → the
    /// `tauri-plugin-clipboard-manager` system clipboard.
    pub clipboard: Option<Arc<dyn ClipboardWriter>>,
    /// `.sumink` / legacy `.inkboard` files opened before the frontend drained the queue (CLI args, Finder launch).
    pub pending_open_files: Mutex<Vec<String>>,
    /// Set by the first `take_pending_open_files`: from then on opens go out as events.
    frontend_ready: AtomicBool,
}

impl AppState {
    pub fn new(keychain: Arc<dyn SecretStore>) -> Self {
        Self {
            http_client: sumink_bridge::openai_client(true).expect("TLS backend initializes"),
            inflight: InflightRequests::default(),
            quit: QuitGate::default(),
            #[cfg(desktop)]
            acp_pool: Arc::new(sumink_acp::AcpPool::new()),
            #[cfg(desktop)]
            sandbox_lock: tokio::sync::Mutex::new(()),
            #[cfg(desktop)]
            bridge: tokio::sync::Mutex::new(None),
            keychain,
            clipboard: None,
            pending_open_files: Mutex::new(Vec::new()),
            frontend_ready: AtomicBool::new(false),
        }
    }

    /// Routes `clipboard_write_text` to `writer` instead of the system clipboard (tests).
    pub fn with_clipboard(mut self, writer: Arc<dyn ClipboardWriter>) -> Self {
        self.clipboard = Some(writer);
        self
    }

    /// Queues `paths` until the frontend has drained the queue once; afterwards returns them so
    /// the caller emits `sumink://open-file`. Each path is delivered exactly once either way
    /// (the frontend subscribes to the event and then drains the queue).
    pub fn receive_open_files(&self, paths: Vec<String>) -> Vec<String> {
        let mut pending = self.pending_open_files.lock().unwrap();
        if self.frontend_ready.load(Ordering::SeqCst) {
            paths
        } else {
            pending.extend(paths);
            Vec::new()
        }
    }

    pub fn take_pending_open_files(&self) -> Vec<String> {
        let mut pending = self.pending_open_files.lock().unwrap();
        self.frontend_ready.store(true, Ordering::SeqCst);
        std::mem::take(&mut *pending)
    }

    /// The frontend has loaded and listens to app events.
    pub fn frontend_ready(&self) -> bool {
        self.frontend_ready.load(Ordering::SeqCst)
    }

    // MARK: Bridge

    #[cfg(desktop)]
    pub async fn bridge_status(&self) -> BridgeStatusDto {
        self.bridge
            .lock()
            .await
            .as_ref()
            .map(|h| h.status())
            .unwrap_or_default()
    }

    /// (Re)starts the in-process Bridge; a running one is stopped first so its port is free.
    #[cfg(desktop)]
    pub async fn bridge_start(
        &self,
        request: sumink_bridge::BridgeStartRequest,
    ) -> Result<BridgeStatusDto, String> {
        let mut slot = self.bridge.lock().await;
        if let Some(old) = slot.take() {
            old.shutdown().await;
        }
        let handle = sumink_bridge::BridgeServer::start(self.acp_pool.clone(), request)
            .await
            .map_err(|e| format!("无法启动桥接服务：{e}"))?;
        let status = handle.status();
        *slot = Some(handle);
        Ok(status)
    }

    #[cfg(desktop)]
    pub async fn bridge_stop(&self) -> BridgeStatusDto {
        if let Some(handle) = self.bridge.lock().await.take() {
            handle.shutdown().await;
        }
        BridgeStatusDto::default()
    }

    /// Stops the Bridge and every ACP agent process (app exit), bounded so quitting never hangs.
    pub async fn shutdown(&self) {
        #[cfg(desktop)]
        {
            let work = async {
                self.bridge_stop().await;
                self.acp_pool.shutdown_all().await;
            };
            let _ = tokio::time::timeout(std::time::Duration::from_secs(5), work).await;
        }
    }
}

/// `.sumink` (and legacy `.inkboard`) paths among command-line arguments (Windows / Linux file
/// associations, `sumink-desktop a.sumink`).
pub fn board_paths_from_args<I, S>(args: I, cwd: &Path) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: Into<std::ffi::OsString>,
{
    args.into_iter()
        .map(|a| PathBuf::from(a.into()))
        .filter(|p| files::is_board_path(p))
        .map(|p| if p.is_absolute() { p } else { cwd.join(p) })
        .filter(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
}

fn deliver_open_files<R: Runtime>(app: &tauri::AppHandle<R>, paths: Vec<String>) {
    let state = app.state::<AppState>();
    let ready = state.receive_open_files(paths);
    #[cfg(desktop)]
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        if !ready.is_empty() {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
    for path in ready {
        let _ = app.emit_to(MAIN_WINDOW, OPEN_FILE_EVENT, OpenFilePayload { path });
    }
}

/// Registers state and every IPC command (shared by [`run`] and the mock-runtime tests).
pub fn register<R: Runtime>(builder: tauri::Builder<R>, state: AppState) -> tauri::Builder<R> {
    builder
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            commands::platform_info,
            commands::keychain_get,
            commands::keychain_set,
            commands::keychain_delete,
            commands::openai_http_request,
            commands::acp_presets,
            commands::acp_catalog,
            commands::acp_send,
            commands::acp_conversation_open,
            commands::acp_conversation_send,
            commands::acp_conversation_close,
            commands::acp_prune,
            commands::acp_shutdown,
            commands::acp_cancel,
            commands::openai_cancel,
            commands::confirm_quit_ready,
            commands::bridge_status,
            commands::bridge_start,
            commands::bridge_stop,
            commands::file_open_dialog,
            commands::file_read_path,
            commands::file_save_text,
            commands::file_save_sibling_markdown,
            commands::file_save_bytes,
            commands::export_pdf_native,
            commands::take_pending_open_files,
            commands::pick_reference_files,
            commands::pick_reference_folder,
            commands::scan_reference_sources,
            commands::read_reference_bytes,
            commands::read_image_bytes,
            commands::create_board_file,
            commands::suggest_board_name,
            commands::prepare_acp_sandbox,
            commands::cleanup_acp_sandbox,
            commands::compute_relative_path,
            commands::resolve_reference_path,
            commands::reveal_in_folder,
            commands::menu_set_enabled,
            commands::clipboard_write_text,
        ])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = register(
        tauri::Builder::default()
            .plugin(tauri_plugin_dialog::init())
            .plugin(tauri_plugin_clipboard_manager::init()),
        AppState::new(keychain::platform_store()),
    )
    .setup(|app| {
        #[cfg(target_os = "macos")]
        if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
            pressure::install(&window);
        }
        #[cfg(target_os = "macos")]
        {
            let handle = app.handle().clone();
            terminate::install(move || quit::hold_quit(&handle, quit::leave));
        }
        let cwd = std::env::current_dir().unwrap_or_default();
        let paths = board_paths_from_args(std::env::args_os().skip(1), &cwd);
        if !paths.is_empty() {
            deliver_open_files(app.handle(), paths);
        }
        Ok(())
    });
    #[cfg(desktop)]
    let builder = builder
        .menu(menu::build)
        .on_menu_event(|app, event| menu::handle_event(app, event.id().as_ref()))
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == MAIN_WINDOW
                    && quit::hold_quit(window.app_handle(), quit::leave)
                {
                    api.prevent_close();
                }
            }
        });

    let app = builder
        .build(tauri::generate_context!())
        .expect("failed to build the Sumink app");
    app.run(|app, event| match event {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        tauri::RunEvent::Opened { urls } => {
            let paths: Vec<String> = urls
                .iter()
                .filter_map(|u| u.to_file_path().ok())
                .filter(|p| files::is_board_path(p))
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            if !paths.is_empty() {
                deliver_open_files(app, paths);
            }
        }
        #[cfg(desktop)]
        tauri::RunEvent::ExitRequested { api, .. } => {
            if quit::hold_quit(app, quit::leave) {
                api.prevent_exit();
            }
        }
        tauri::RunEvent::Exit => {
            #[cfg(target_os = "macos")]
            pressure::uninstall();
            let state = app.state::<AppState>();
            tauri::async_runtime::block_on(state.shutdown());
            // Read-only reference copies handed to ACP agents never outlive the app. Only this
            // process's own: another running instance has agents reading theirs.
            #[cfg(desktop)]
            references::cleanup_all_sandboxes_in(&references::process_sandbox_root());
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests;
