# Sumink Stage 3 Contract: Tauri v2 Desktop/Mobile, Rust ACP Client & Local Companion Bridge

## 1. Coexistence & Ownership (Zero File Overlap)
- Existing macOS AppKit backup (`Sources/`, `Package.swift`, `Support/`, `scripts/`, `test/`, `README.md`, `AGENTS.md`) remains 100% untouched.
- **GPT 6.2 Astra** (Wave 1 — Rust ACP Protocol Engine & Companion Bridge Server):
  - `cross-platform/crates/sumink-acp/**`
  - `cross-platform/crates/sumink-bridge/**`
- **Claude Opus 5.5**:
  - Wave 1: `cross-platform/web/**` (EXCEPT `src/wasm/contract.ts`, `src/ui/copyTypes.ts`, `src/ui/copy.ts`)
  - Wave 2: `cross-platform/apps/tauri/**` + workspace wiring (`apps/tauri/src-tauri`) + end-to-end live Bridge ↔ Web verification
- **Gemini 4 Neon** (Wave 1 — Stage 3 Chinese Copy & Cross-Platform Docs):
  - `cross-platform/web/src/ui/copy.ts`
  - `cross-platform/docs/desktop-mobile-bridge-guide.md`, plus updates to `README.md`, `architecture.md`, `stage-roadmap.md`

## 2. Shared Wire DTOs (JSON camelCase across `sumink-acp`, `sumink-bridge`, Tauri IPC, and `web/`)

### 2.1 `PromptPart`
```json
{ "type": "text", "text": "..." }
{ "type": "png", "dataBase64": "..." }
```

### 2.2 `AcpConfigValue` & `AcpModelCatalog`
```json
{
  "models": [{ "value": "alpha", "name": "Alpha" }],
  "defaultModel": "alpha",
  "thoughtLevels": {
    "alpha": [{ "value": "low", "name": "Low" }, { "value": "high", "name": "High" }]
  }
}
```

### 2.3 `AcpPresetDto`
```json
{
  "id": "acp.antigravity",
  "name": "Antigravity (ACP)",
  "command": "agy",
  "arguments": "acp",
  "available": true,
  "resolvedPath": "/opt/homebrew/bin/agy",
  "isNpx": false
}
```
Built-in preset IDs (matching macOS `AISettings.swift`):
- `acp.antigravity` (`agy`, `acp`)
- `acp.claude-code` (`claude-agent-acp` / `claude-code-acp`, else `npx` + `-y @agentclientprotocol/claude-agent-acp`)
- `acp.codex` (`codex-acp`, else `npx` + `-y @agentclientprotocol/codex-acp`)

### 2.4 `AcpTargetRequest`, `AcpSendRequest`, `AcpConversation*`
- `AcpTargetRequest`: `{ "command": string, "arguments": string }`
- `AcpSendRequest`: `{ "command": string, "arguments": string, "model": string, "thoughtLevel": string, "parts": PromptPart[], "sandboxDir"?: string | null }`
- `AcpConversationOpenRequest`: `{ "command": string, "arguments": string, "model": string, "thoughtLevel": string, "sandboxDir"?: string | null }`
- `AcpConversationSendRequest`: `{ "conversationId": string, "parts": PromptPart[] }`
- `sandboxDir` note: optional per-document read-only reference copy (`$TMPDIR/Sumink-ACP/docs/<doc-hash>/ref`, built by `prepare_acp_sandbox`). Only honored by the local desktop Tauri client; `sumink-acp` canonicalizes and verifies it lies strictly under `$TMPDIR/Sumink-ACP/docs/` before granting read-only `session/request_permission` (`read`/`search`/`glob`/`grep`) on paths strictly inside it. Remote Companion Bridge routes always strip `sandboxDir` to `null`.

### 2.5 `OpenAiProxyRequest` & `OpenAiProxyResponse`
- Request:
```json
{
  "baseUrl": "https://api.openai.com/v1",
  "path": "chat/completions",
  "method": "POST",
  "apiKey": "sk-...",
  "body": { "...": "..." }
}
```
- Response (HTTP 200 envelope from Bridge / Tauri IPC so upstream 401/403/404/429 never collides with Bridge Bearer 401):
```json
{
  "status": 200,
  "contentType": "application/json",
  "body": "{...}"
}
```

### 2.6 `BridgeStatusDto` & `BridgeStartRequest`
- `BridgeStartRequest`: `{ "port": 18420, "lan": false, "token": null }` (`port: 0` allowed for ephemeral test ports; `token: null` generates a fresh 32-byte hex Bearer token)
- `BridgeStatusDto`:
```json
{
  "running": true,
  "bindAddress": "127.0.0.1:18420",
  "localUrl": "http://127.0.0.1:18420",
  "lanUrls": ["http://192.168.1.10:18420"],
  "lanEnabled": false,
  "token": "<64-char-hex>"
}
```

### 2.7 Reference Material & ACP Sandbox DTOs (Desktop Tauri IPC)
- `ReferenceFileDto`: `{ "path": string, "name": string, "kind": "pdf" | "markdown" | "text", "size": number, "sha256": string, "relativePath"?: string | null, "rootPath"?: string | null }`
- `ReferenceFolderDto`: `{ "path": string, "name": string }`
- `ReferenceScanDto` (`ReferenceScanResult`): `{ "files": ReferenceFileDto[], "truncated": boolean, "skippedCount": number, "skipped": string[] }`
- `SandboxEntry` (`AcpSandboxEntry`): `{ "refId": string, "sourcePath": string, "relativePath": string }`
- `SandboxDto` (`AcpSandboxResult`): `{ "sandboxDir": string, "files": Array<{ "refId": string, "relativePath": string, "size": number, "sha256": string }>, "skipped": string[], "totalBytes": number }`
- Shared hard limits (`references.rs` & `platform/types.ts` `REFERENCE_LIMITS`): allowed extensions `.pdf/.md/.markdown/.txt/.tex`, symlinks never followed, max folder depth `3`, max files `40`, max reference file size `50 MB`, max sandbox total `150 MB`; `read_image_bytes` max image size `25 MB` (`.png/.jpg/.jpeg/.gif/.webp/.heic/.heif/.bmp/.avif/.tif/.tiff`, symlinks rejected).

## 3. Local Companion Bridge REST API (`sumink-bridge`)
- Default port: `18420`, default bind `127.0.0.1:18420` (optional `--lan` binds `0.0.0.0:<port>`).
- CORS headers on every response (including `OPTIONS` preflight returning `204 No Content`):
  - `Access-Control-Allow-Origin: *`
  - `Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS`
  - `Access-Control-Allow-Headers: Authorization, Content-Type`
- Authentication: all `/v1/*` endpoints require `Authorization: Bearer <token>` verified in constant time; missing/invalid token returns HTTP `401` with `{ "error": "unauthorized" }`.
- Endpoints:
  - `GET /health` (unauthenticated) -> `{ "ok": true, "name": "Sumink Bridge", "version": "0.1.0", "requiresAuth": true }`
  - `GET /v1/presets` -> `{ "presets": AcpPresetDto[] }`
  - `POST /v1/acp/catalog` (body `AcpTargetRequest`) -> `AcpModelCatalog`
  - `POST /v1/acp/send` (body `AcpSendRequest`, `sandboxDir` is always stripped to `null` by the Bridge) -> `{ "text": string }`
  - `POST /v1/acp/conversations` (body `AcpConversationOpenRequest`, `sandboxDir` is always stripped to `null` by the Bridge) -> `{ "conversationId": string }`
  - `POST /v1/acp/conversations/{id}/send` (body `{ "parts": PromptPart[] }`) -> `{ "text": string }`
  - `DELETE /v1/acp/conversations/{id}` -> `{ "ok": true }`
  - `POST /v1/openai/proxy` (body `OpenAiProxyRequest`) -> `OpenAiProxyResponse`
- Error responses use `{ "error": "<localized message>" }` with appropriate 4xx/5xx status (400 bad request, 401 unauthorized, 404 unknown conversation, 502 upstream/agent error).

## 4. Tauri v2 Desktop IPC Commands (`cross-platform/apps/tauri/src-tauri`)
Command names invoked from `web/src/platform/tauriAdapter.ts` via Tauri `invoke`:
- `platform_info` -> `{ platform: "macos" | "windows" | "linux" | "ios" | "android", isMobile: boolean, supportsAcp: boolean, supportsKeychain: boolean, supportsBridgeServer: boolean }`
- `keychain_get` (`{ account }`) -> `string | null`
- `keychain_set` (`{ account, secret }`) -> `void`
- `keychain_delete` (`{ account }`) -> `void`
- `openai_http_request` (`{ request: OpenAiProxyRequest }`) -> `OpenAiProxyResponse`
- `acp_presets` -> `AcpPresetDto[]`
- `acp_catalog` (`{ request: AcpTargetRequest }`) -> `AcpModelCatalog`
- `acp_send` (`{ request: AcpSendRequest }`) -> `string`
- `acp_conversation_open` (`{ request: AcpConversationOpenRequest }`) -> `string`
- `acp_conversation_send` (`{ request: AcpConversationSendRequest }`) -> `string`
- `acp_conversation_close` (`{ conversationId }`) -> `void`
- `acp_prune` (`{ active: AcpTargetRequest[] }`) -> `void`
- `acp_shutdown` -> `void`
- `bridge_status` -> `BridgeStatusDto`
- `bridge_start` (`{ request: BridgeStartRequest }`) -> `BridgeStatusDto`
- `bridge_stop` -> `BridgeStatusDto`
- `file_open_dialog` -> `{ path: string, name: string, content: string } | null`
- `file_read_path` (`{ path }`) -> `{ path: string, name: string, content: string }`
- `file_save_text` (`{ path?: string | null, suggestedName: string, filterName: string, extensions: string[], content: string }`) -> `{ path: string, name: string } | null`
- `file_save_sibling_markdown` (`{ boardPath: string, content: string }`) -> `{ path: string, name: string }`
- `file_save_bytes` (`{ suggestedName: string, filterName: string, extensions: string[], bytes: number[] }`) -> `{ path: string, name: string } | null`
- `export_pdf_native` (`{ boardJson: string, options?: PdfExportOptions | null }`) -> `number[] | null` (`PdfExportOptions` accepts optional `overlayImages?: BoardImageRecord[]` painted in the foreground above ink for pinned notes)
- `take_pending_open_files` -> `string[]`
- `pick_reference_files` -> `ReferenceScanDto`
- `pick_reference_folder` -> `ReferenceFolderDto | null` (desktop only; mobile returns unsupported error)
- `scan_reference_sources` (`{ roots: string[] }`) -> `ReferenceScanDto`
- `read_reference_bytes` (`{ path: string, maxBytes?: number | null }`) -> `ArrayBuffer` (`tauri::ipc::Response` raw binary body; regular non-symlink reference file, capped at `50 MB`)
- `read_image_bytes` (`{ path: string, maxBytes?: number | null }`) -> `ArrayBuffer` (`tauri::ipc::Response` raw binary body for desktop native drag-and-drop image import; regular non-symlink image file, capped at `25 MB`)
- `create_board_file` (`{ suggestedDir?: string | null, suggestedName: string, content: string }`) -> `SavedFile | null`
- `suggest_board_name` (`{ dir: string, refStem: string, refExt?: string | null }`) -> `string`
- `prepare_acp_sandbox` (`{ docHash: string, entries: SandboxEntry[] }`) -> `SandboxDto` (desktop only; atomically builds `$TMPDIR/Sumink-ACP/docs/<doc-hash>/ref/` with read-only copies and `manifest.json`; an identical existing copy is left in place)
- `cleanup_acp_sandbox` (`{ docHash: string }`) -> `void` (idempotent; first stops the ACP agents working in this sandbox, a request still running in one fails with 「请求已取消」)
- `compute_relative_path` (`{ boardPath: string, targetPath: string }`) -> `string | null`
- `resolve_reference_path` (`{ boardPath?: string | null, relPath?: string | null, absPath?: string | null }`) -> `string | null`
- `reveal_in_folder` (`{ path: string }`) -> `void` (desktop only)
- `menu_set_enabled` (`{ action: MenuAction, enabled: boolean }`) -> `void` (desktop only; no-op on mobile or unknown action)
- `clipboard_write_text` (`{ text: string }`) -> `void` (desktop & mobile; backed by `tauri-plugin-clipboard-manager` so clipboard writes work reliably in `tauri://localhost` / `http://tauri.localhost` webviews)
- Window events emitted by Rust / Tauri webview:
  - `sumink://open-file` payload `{ path: string }`
  - `sumink://menu-action` payload `{ action: MenuAction }` where `MenuAction` is the 19-member union (`menu.rs` `MENU_ACTIONS` & `platform/types.ts` `MENU_ACTIONS`): `"new" | "new-in-folder" | "new-from-reference" | "open" | "save" | "save-as" | "export-png" | "export-pdf" | "settings" | "toggle-grid" | "toggle-blocks" | "toggle-reference-panel" | "formula" | "ask-selection" | "ask-history" | "document" | "segment" | "toggle-autocheck" | "shortcuts"`
  - Tauri built-in native drag-and-drop events (`tauri://drag-enter`, `tauri://drag-over`, `tauri://drag-drop`, `tauri://drag-leave`) with real filesystem `paths` and physical-pixel `position` (converted to CSS pixels in `tauriAdapter.ts`)
