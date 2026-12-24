//! `#[tauri::command]` wrappers. Names and argument names match `web/src/platform/tauriAdapter.ts`
//! exactly (Tauri maps the JS camelCase keys, e.g. `conversationId`, onto these snake_case
//! parameters). Errors cross the IPC boundary as plain localized strings.

use crate::{
    files::{self, NativeFile, PdfExportOptions, SavedFile, SiblingMarkdownOptions},
    AppState, PlatformInfoDto,
};
use sumink_bridge::{
    BridgeStartRequest, BridgeStatusDto, OpenAiProxyRequest, OpenAiProxyResponse,
};
use std::path::PathBuf;
use tauri::{AppHandle, Runtime, State};

#[cfg(desktop)]
use sumink_acp::{
    AcpConversationOpenRequest, AcpConversationSendRequest, AcpError, AcpModelCatalog,
    AcpPresetDto, AcpSendRequest, AcpTargetRequest,
};
// Mobile keeps the same wire shapes without linking the ACP client.
#[cfg(mobile)]
use serde_json::Value as AcpConversationOpenRequest;
#[cfg(mobile)]
use serde_json::Value as AcpConversationSendRequest;
#[cfg(mobile)]
use serde_json::Value as AcpModelCatalog;
#[cfg(mobile)]
use serde_json::Value as AcpPresetDto;
#[cfg(mobile)]
use serde_json::Value as AcpSendRequest;
#[cfg(mobile)]
use serde_json::Value as AcpTargetRequest;

type CmdResult<T> = Result<T, String>;

#[cfg(desktop)]
fn acp_error(e: AcpError) -> String {
    e.to_string()
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("内部错误：{e}"))?
}

// MARK: - Platform

#[tauri::command]
pub fn platform_info() -> PlatformInfoDto {
    crate::platform_info()
}

// MARK: - Keychain (blocking OS calls run off the async workers; a Keychain prompt never stalls the UI)

#[tauri::command]
pub async fn keychain_get(
    state: State<'_, AppState>,
    account: String,
) -> CmdResult<Option<String>> {
    let store = state.keychain.clone();
    blocking(move || store.get(&account)).await
}

#[tauri::command]
pub async fn keychain_set(
    state: State<'_, AppState>,
    account: String,
    secret: String,
) -> CmdResult<()> {
    let store = state.keychain.clone();
    blocking(move || store.set(&account, &secret)).await
}

#[tauri::command]
pub async fn keychain_delete(state: State<'_, AppState>, account: String) -> CmdResult<()> {
    let store = state.keychain.clone();
    blocking(move || store.delete(&account)).await
}

// MARK: - OpenAI-compatible proxy (same code path as the Bridge's `/v1/openai/proxy`)

/// `request_id` (unique per request) makes it cancellable with `openai_cancel`, which aborts the
/// HTTP call.
#[tauri::command]
pub async fn openai_http_request(
    state: State<'_, AppState>,
    request: OpenAiProxyRequest,
    request_id: Option<String>,
) -> CmdResult<OpenAiProxyResponse> {
    let call = state.inflight.register(request_id);
    let cancel = call.token();
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(crate::REQUEST_CANCELLED.into()),
        response = sumink_bridge::forward_openai_request(&state.http_client, request) => response,
    }
}

/// Aborts the `openai_http_request` started with this id; a no-op when it is unknown or finished.
#[tauri::command]
pub fn openai_cancel(state: State<'_, AppState>, request_id: String) {
    state.inflight.cancel(&request_id);
}

// MARK: - ACP (each `request_id` makes its request cancellable with `acp_cancel`)

/// Stops the ACP request started with this id, whatever it is doing (agent startup, opening the
/// session, waiting for the answer); a no-op when it is unknown or finished. A cancelled
/// `acp_conversation_send` ends its conversation.
#[tauri::command]
pub fn acp_cancel(state: State<'_, AppState>, request_id: String) {
    state.inflight.cancel(&request_id);
}

#[tauri::command]
pub async fn acp_presets(state: State<'_, AppState>) -> CmdResult<Vec<AcpPresetDto>> {
    #[cfg(desktop)]
    {
        let pool = state.acp_pool.clone();
        // Resolving presets probes PATH; keep it off the async workers.
        blocking(move || Ok(pool.presets())).await
    }
    #[cfg(mobile)]
    {
        let _ = state;
        Ok(Vec::new())
    }
}

#[tauri::command]
pub async fn acp_catalog(
    state: State<'_, AppState>,
    request: AcpTargetRequest,
    request_id: Option<String>,
) -> CmdResult<AcpModelCatalog> {
    #[cfg(desktop)]
    {
        let call = state.inflight.register(request_id);
        let work = state.acp_pool.catalog_with_cancel(request, call.token());
        work.await.map_err(acp_error)
    }
    #[cfg(mobile)]
    {
        let _ = (state, request, request_id);
        Err(crate::ACP_UNSUPPORTED.into())
    }
}

#[tauri::command]
pub async fn acp_send(
    state: State<'_, AppState>,
    request: AcpSendRequest,
    request_id: Option<String>,
) -> CmdResult<String> {
    #[cfg(desktop)]
    {
        let call = state.inflight.register(request_id);
        let work = state.acp_pool.send_with_cancel(request, call.token());
        work.await.map_err(acp_error)
    }
    #[cfg(mobile)]
    {
        let _ = (state, request, request_id);
        Err(crate::ACP_UNSUPPORTED.into())
    }
}

#[tauri::command]
pub async fn acp_conversation_open(
    state: State<'_, AppState>,
    request: AcpConversationOpenRequest,
    request_id: Option<String>,
) -> CmdResult<String> {
    #[cfg(desktop)]
    {
        let call = state.inflight.register(request_id);
        let pool = &state.acp_pool;
        let work = pool.open_conversation_with_cancel(request, call.token());
        work.await.map_err(acp_error)
    }
    #[cfg(mobile)]
    {
        let _ = (state, request, request_id);
        Err(crate::ACP_UNSUPPORTED.into())
    }
}

#[tauri::command]
pub async fn acp_conversation_send(
    state: State<'_, AppState>,
    request: AcpConversationSendRequest,
    request_id: Option<String>,
) -> CmdResult<String> {
    #[cfg(desktop)]
    {
        let call = state.inflight.register(request_id);
        let id = &request.conversation_id;
        let pool = &state.acp_pool;
        let work = pool.send_conversation_with_cancel(id, request.parts, call.token());
        work.await.map_err(acp_error)
    }
    #[cfg(mobile)]
    {
        let _ = (state, request, request_id);
        Err(crate::ACP_UNSUPPORTED.into())
    }
}

/// Idempotent: a conversation the pool already dropped (after a failed turn) closes cleanly.
#[tauri::command]
pub async fn acp_conversation_close(
    state: State<'_, AppState>,
    conversation_id: String,
) -> CmdResult<()> {
    #[cfg(desktop)]
    return match state.acp_pool.close_conversation(&conversation_id).await {
        Ok(()) | Err(AcpError::UnknownConversation) => Ok(()),
        Err(e) => Err(acp_error(e)),
    };
    #[cfg(mobile)]
    {
        let _ = (state, conversation_id);
        Ok(())
    }
}

/// Stops agent processes no longer referenced by any module's settings.
#[tauri::command]
pub async fn acp_prune(state: State<'_, AppState>, active: Vec<AcpTargetRequest>) -> CmdResult<()> {
    #[cfg(desktop)]
    state.acp_pool.prune(&active).await;
    #[cfg(mobile)]
    let _ = (state, active);
    Ok(())
}

#[tauri::command]
pub async fn acp_shutdown(state: State<'_, AppState>) -> CmdResult<()> {
    #[cfg(desktop)]
    state.acp_pool.shutdown_all().await;
    #[cfg(mobile)]
    let _ = state;
    Ok(())
}

// MARK: - Companion Bridge (in-process server sharing the app's ACP pool)

#[tauri::command]
pub async fn bridge_status(state: State<'_, AppState>) -> CmdResult<BridgeStatusDto> {
    #[cfg(desktop)]
    return Ok(state.bridge_status().await);
    #[cfg(mobile)]
    {
        let _ = state;
        Ok(BridgeStatusDto::default())
    }
}

#[tauri::command]
pub async fn bridge_start(
    state: State<'_, AppState>,
    request: BridgeStartRequest,
) -> CmdResult<BridgeStatusDto> {
    #[cfg(desktop)]
    return state.bridge_start(request).await;
    #[cfg(mobile)]
    {
        let _ = (state, request);
        Err(crate::BRIDGE_UNSUPPORTED.into())
    }
}

#[tauri::command]
pub async fn bridge_stop(state: State<'_, AppState>) -> CmdResult<BridgeStatusDto> {
    #[cfg(desktop)]
    return Ok(state.bridge_stop().await);
    #[cfg(mobile)]
    {
        let _ = state;
        Ok(BridgeStatusDto::default())
    }
}

// MARK: - Files

#[tauri::command]
pub async fn file_open_dialog<R: Runtime>(app: AppHandle<R>) -> CmdResult<Option<NativeFile>> {
    files::open_board_dialog(&app).await
}

#[tauri::command]
pub async fn file_read_path(path: String) -> CmdResult<NativeFile> {
    blocking(move || files::read_text_file(&PathBuf::from(path))).await
}

/// Writes `content` to `path`, or asks for a location first when `path` is `null` (new document
/// or 另存为). Returns `null` when the save panel is cancelled.
#[tauri::command]
pub async fn file_save_text<R: Runtime>(
    app: AppHandle<R>,
    path: Option<String>,
    suggested_name: String,
    filter_name: String,
    extensions: Vec<String>,
    content: String,
) -> CmdResult<Option<SavedFile>> {
    let target = match path.filter(|p| !p.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => match files::save_dialog(&app, &suggested_name, &filter_name, &extensions).await? {
            Some(p) => p,
            None => return Ok(None),
        },
    };
    blocking(move || files::write_text_file(&target, &content).map(Some)).await
}

/// Writes the transcript next to the board and returns where it went, with its `sha256`. It never
/// replaces a file it does not own: see [`files::save_sibling_markdown`].
#[tauri::command]
pub async fn file_save_sibling_markdown(
    board_path: String,
    content: String,
    avoid_paths: Option<Vec<String>>,
    previous_path: Option<String>,
    previous_sha256: Option<String>,
    overwrite: Option<bool>,
) -> CmdResult<SavedFile> {
    let options = SiblingMarkdownOptions {
        avoid_paths: avoid_paths
            .unwrap_or_default()
            .into_iter()
            .map(PathBuf::from)
            .collect(),
        previous_path: previous_path.map(PathBuf::from),
        previous_sha256,
        overwrite: overwrite.unwrap_or(false),
    };
    blocking(move || files::save_sibling_markdown(&PathBuf::from(board_path), &content, &options))
        .await
}

#[tauri::command]
pub async fn file_save_bytes<R: Runtime>(
    app: AppHandle<R>,
    suggested_name: String,
    filter_name: String,
    extensions: Vec<String>,
    bytes: Vec<u8>,
) -> CmdResult<Option<SavedFile>> {
    let Some(target) = files::save_dialog(&app, &suggested_name, &filter_name, &extensions).await?
    else {
        return Ok(None);
    };
    blocking(move || files::write_bytes_file(&target, &bytes).map(Some)).await
}

/// Vector PDF straight from the board JSON (images embedded natively); `null` for an empty board.
#[tauri::command]
pub async fn export_pdf_native(
    board_json: String,
    options: Option<PdfExportOptions>,
) -> CmdResult<Option<Vec<u8>>> {
    blocking(move || files::export_pdf_native(&board_json, options)).await
}

#[tauri::command]
pub fn take_pending_open_files(state: State<'_, AppState>) -> Vec<String> {
    state.take_pending_open_files()
}

/// The answer to `sumink://before-quit`: autosave and secrets are written, the app may leave.
#[tauri::command]
pub fn confirm_quit_ready(state: State<'_, AppState>) {
    state.quit.confirm();
}

// MARK: - Reference material (参考资料)

use crate::references::{
    self, ReferenceFolderDto, ReferenceScanDto, SandboxDto, SandboxEntry,
};

/// Multi-select panel for `.pdf/.md/.markdown/.txt/.tex`; each file with kind, size and SHA-256.
#[tauri::command]
pub async fn pick_reference_files<R: Runtime>(app: AppHandle<R>) -> CmdResult<ReferenceScanDto> {
    files::pick_reference_files(&app).await
}

/// Folder panel; `null` when cancelled. Desktop only.
#[tauri::command]
pub async fn pick_reference_folder<R: Runtime>(
    app: AppHandle<R>,
) -> CmdResult<Option<ReferenceFolderDto>> {
    #[cfg(desktop)]
    return files::pick_reference_folder(&app).await;
    #[cfg(mobile)]
    {
        let _ = app;
        Err(crate::FOLDER_UNSUPPORTED.into())
    }
}

/// Safe recursive scan of picked files / folders (symlinks skipped, depth ≤ 3, ≤ 40 files, ≤ 50 MB each).
#[tauri::command]
pub async fn scan_reference_sources(roots: Vec<String>) -> CmdResult<ReferenceScanDto> {
    blocking(move || {
        let roots: Vec<PathBuf> = roots.into_iter().map(PathBuf::from).collect();
        Ok(references::scan_reference_sources(&roots))
    })
    .await
}

/// Raw bytes of one reference file, delivered to JS as an `ArrayBuffer` (no JSON number array).
#[tauri::command]
pub async fn read_reference_bytes(
    path: String,
    max_bytes: Option<u64>,
) -> CmdResult<tauri::ipc::Response> {
    let bytes =
        blocking(move || references::read_reference_bytes(&PathBuf::from(path), max_bytes)).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Bytes of one natively dropped picture (symlinks / other types / > 25 MB rejected).
#[tauri::command]
pub async fn read_image_bytes(
    path: String,
    max_bytes: Option<u64>,
) -> CmdResult<tauri::ipc::Response> {
    let bytes =
        blocking(move || references::read_image_bytes(&PathBuf::from(path), max_bytes)).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Save panel pre-filled with `suggested_dir` and a collision-free `<stem>.sumink`; writes
/// `content` to the chosen file at once. `null` when cancelled.
#[tauri::command]
pub async fn create_board_file<R: Runtime>(
    app: AppHandle<R>,
    suggested_dir: Option<String>,
    suggested_name: String,
    content: String,
) -> CmdResult<Option<SavedFile>> {
    files::create_board_file(&app, suggested_dir, &suggested_name, content).await
}

/// `<stem>.sumink` (or `<stem> (n).sumink`) free in `dir`.
#[tauri::command]
pub async fn suggest_board_name(
    dir: String,
    ref_stem: String,
    ref_ext: Option<String>,
) -> CmdResult<String> {
    blocking(move || {
        Ok(references::suggest_board_name(
            &PathBuf::from(dir),
            &ref_stem,
            ref_ext.as_deref(),
        ))
    })
    .await
}

/// Atomically (re)builds `$TMPDIR/Sumink-ACP/docs/p<pid>/<doc-hash>/ref/` (≤ 150 MB, `manifest.json`).
#[tauri::command]
pub async fn prepare_acp_sandbox(
    state: State<'_, AppState>,
    doc_hash: String,
    entries: Vec<SandboxEntry>,
) -> CmdResult<SandboxDto> {
    #[cfg(desktop)]
    {
        let _guard = state.sandbox_lock.lock().await;
        blocking(move || references::prepare_acp_sandbox(&doc_hash, &entries)).await
    }
    #[cfg(mobile)]
    {
        let _ = (state, doc_hash, entries);
        Err(crate::ACP_UNSUPPORTED.into())
    }
}

/// Stops the agents working in the document's sandbox and deletes its folder; idempotent.
#[tauri::command]
pub async fn cleanup_acp_sandbox(state: State<'_, AppState>, doc_hash: String) -> CmdResult<()> {
    #[cfg(desktop)]
    let _guard = state.sandbox_lock.lock().await;
    #[cfg(desktop)]
    if let Some(hash) = references::sanitize_doc_hash(&doc_hash) {
        let dir = references::process_sandbox_root().join(hash);
        state.acp_pool.release_sandboxes(&dir).await;
    }
    #[cfg(mobile)]
    let _ = state;
    blocking(move || references::cleanup_acp_sandbox(&doc_hash)).await
}

#[tauri::command]
pub fn compute_relative_path(board_path: String, target_path: String) -> Option<String> {
    references::compute_relative_path(&PathBuf::from(board_path), &PathBuf::from(target_path))
}

#[tauri::command]
pub async fn resolve_reference_path(
    board_path: Option<String>,
    rel_path: Option<String>,
    abs_path: Option<String>,
) -> CmdResult<Option<String>> {
    blocking(move || {
        Ok(references::resolve_reference_path(
            board_path.as_deref().map(std::path::Path::new),
            rel_path.as_deref(),
            abs_path.as_deref(),
        ))
    })
    .await
}

#[tauri::command]
pub async fn reveal_in_folder(path: String) -> CmdResult<()> {
    #[cfg(desktop)]
    return blocking(move || references::reveal_in_folder(&PathBuf::from(path))).await;
    #[cfg(mobile)]
    {
        let _ = path;
        Err(crate::FOLDER_UNSUPPORTED.into())
    }
}

// MARK: - Menu state

/// Enables / disables a native menu item by its menu-action id (e.g. 「选区转 LaTeX」 follows the
/// selection). Unknown ids and mobile shells are a no-op.
#[tauri::command]
pub fn menu_set_enabled<R: Runtime>(app: AppHandle<R>, action: String, enabled: bool) -> CmdResult<()> {
    #[cfg(desktop)]
    return crate::menu::set_enabled(&app, &action, enabled).map_err(|e| e.to_string());
    #[cfg(mobile)]
    {
        let _ = (app, action, enabled);
        Ok(())
    }
}

// MARK: - Clipboard

/// Plain-text clipboard write for every 复制 button (WKWebView / WebView2 may refuse
/// `navigator.clipboard`). Uses the injected test writer when `AppState` has one, else the
/// clipboard-manager plugin; a missing plugin is an error, never a panic.
#[tauri::command]
pub async fn clipboard_write_text<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    text: String,
) -> CmdResult<()> {
    if let Some(writer) = state.clipboard.clone() {
        return writer.write_text(&text);
    }
    use tauri::Manager;
    let clipboard = app
        .try_state::<tauri_plugin_clipboard_manager::Clipboard<R>>()
        .ok_or_else(|| crate::clipboard::CLIPBOARD_UNAVAILABLE.to_string())?;
    clipboard
        .write_text(text)
        .map_err(crate::clipboard::write_failed)
}
