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
- `sandboxDir` note: optional per-document read-only reference copy (`$TMPDIR/Sumink-ACP/docs/p<pid>/<doc-hash>/ref`, built by `prepare_acp_sandbox`; `<pid>` is the desktop process that owns it). Only honored by the local desktop Tauri client; `sumink-acp` canonicalizes and verifies it lies strictly under `$TMPDIR/Sumink-ACP/docs/` before granting read-only `session/request_permission` (`read`/`search`/`glob`/`grep`) on paths strictly inside it. Remote Companion Bridge routes always strip `sandboxDir` to `null`.
- Working directory: every agent process gets an empty folder of its own, `$TMPDIR/Sumink-ACP/work/<uuid>`, deleted when the process ends. Sessions without a `sandboxDir` use it as their `cwd`; it never contains `docs/`.
- Conversation lifetime: a conversation ends when it is closed, when a turn fails or is cancelled, and after 30 minutes without use (`AcpPool::with_idle_timeout`; a running turn counts as use). Sending to an ended one fails with 「找不到会话」 (Bridge: HTTP `404`); open a new conversation and send the context again.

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

- Reachable hosts:
  - Unspecified (`0.0.0.0`, `::`), link-local (`169.254.0.0/16`, `fe80::/10`), multicast and cloud-metadata addresses are always refused.
  - This machine and local networks (`localhost`, loopback, RFC 1918, `100.64.0.0/10`, IPv6 unique local) are allowed for the desktop's `openai_http_request`; the Bridge follows `allowPrivateOpenai` (2.6).
  - Names are checked against the addresses the connection actually uses.
- Timeouts: 30 s to connect, 600 s in total. Redirects are not followed.

### 2.6 `BridgeStatusDto` & `BridgeStartRequest`
- `BridgeStartRequest`: `{ "port": 18420, "lan": false, "token": null, "allowedTargets": [], "allowPrivateOpenai": null }`; every field is optional (`port: 0` allowed for ephemeral test ports; `token: null` generates a fresh 32-byte hex Bearer token)
  - `allowedTargets?: AcpTargetRequest[]`: ACP command lines remote clients may run besides the built-in presets of 2.3. The desktop passes the ACP providers of its settings, and restarts the Bridge when they change.
  - `allowPrivateOpenai?: boolean | null`: whether `/v1/openai/proxy` may reach this machine and its local networks. `null` allows it only while `lan` is `false`.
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
- LAN mode is plaintext HTTP: the token, API keys and note content can be read on the network. Use it on a trusted network or VPN only; the CLI prints this warning.
- CLI options: `--port`, `--lan`, `--token`, `--allow-target <command>` (repeatable) with `--allow-arg <arguments>` for the target before it (repeatable), `--allow-private-openai`.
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
- `/v1/acp/catalog`, `/v1/acp/send` and `/v1/acp/conversations` run only the built-in presets and `allowedTargets`. A target matches when it has the same command and split arguments, or resolves to the same executable path and arguments. Anything else returns HTTP `403` with `{ "error": "该 ACP 命令未在桌面端允许列表中" }` and starts nothing.
- `/v1/openai/proxy` returns HTTP `403` for a host it must not reach (2.5).
- Error responses use `{ "error": "<localized message>" }` with appropriate 4xx/5xx status (400 bad request, 401 unauthorized, 403 target or host not allowed, 404 unknown conversation, 502 upstream/agent error).

## 4. Tauri v2 Desktop IPC Commands (`cross-platform/apps/tauri/src-tauri`)
Command names invoked from `web/src/platform/tauriAdapter.ts` via Tauri `invoke`:
- `platform_info` -> `{ platform: "macos" | "windows" | "linux" | "ios" | "android", isMobile: boolean, supportsAcp: boolean, supportsKeychain: boolean, supportsBridgeServer: boolean }`
- `keychain_get` (`{ account }`) -> `string | null`
- `keychain_set` (`{ account, secret }`) -> `void`
- `keychain_delete` (`{ account }`) -> `void`
- `openai_http_request` (`{ request: OpenAiProxyRequest, requestId?: string | null }`) -> `OpenAiProxyResponse`
- `openai_cancel` (`{ requestId: string }`) -> `void` (aborts the HTTP call of that `openai_http_request`)
- `acp_presets` -> `AcpPresetDto[]`
- `acp_catalog` (`{ request: AcpTargetRequest, requestId?: string | null }`) -> `AcpModelCatalog`
- `acp_send` (`{ request: AcpSendRequest, requestId?: string | null }`) -> `string`
- `acp_conversation_open` (`{ request: AcpConversationOpenRequest, requestId?: string | null }`) -> `string`
- `acp_conversation_send` (`{ request: AcpConversationSendRequest, requestId?: string | null }`) -> `string`
- `acp_cancel` (`{ requestId: string }`) -> `void` (stops that `acp_*` request during agent startup, `session/new` or `session/prompt`)
- Cancelling (`openai_cancel`, `acp_cancel`; desktop & mobile):
  - `requestId` is chosen by the frontend and must be unique per request (a UUID). Without it a request cannot be cancelled.
  - The cancelled request rejects with 「请求已取消」. The cancel command itself always succeeds, also for unknown or finished ids.
  - A cancel may arrive up to 5 s before its request, so it can be sent right after the request without waiting.
  - A cancelled `acp_conversation_open` leaves no conversation behind. One that already resolved must be closed with `acp_conversation_close`. A cancelled `acp_conversation_send` ends its conversation.
- `acp_conversation_close` (`{ conversationId }`) -> `void`
- `acp_prune` (`{ active: AcpTargetRequest[] }`) -> `void`
- `acp_shutdown` -> `void`
- `bridge_status` -> `BridgeStatusDto`
- `bridge_start` (`{ request: BridgeStartRequest }`) -> `BridgeStatusDto`
- `bridge_stop` -> `BridgeStatusDto`
- `file_open_dialog` -> `{ path: string, name: string, content: string } | null`
- `file_read_path` (`{ path }`) -> `{ path: string, name: string, content: string }`
- `file_save_text` (`{ path?: string | null, suggestedName: string, filterName: string, extensions: string[], content: string }`) -> `{ path: string, name: string } | null`
- `file_save_sibling_markdown` (`{ boardPath: string, content: string, avoidPaths?: string[] | null, previousPath?: string | null, previousSha256?: string | null, overwrite?: boolean | null }`) -> `{ path: string, name: string, sha256: string }`
  - Never replaces a file Sumink does not own. In this order, it writes to:
    1. `previousPath`, when it is a `.md` file next to the board whose content still has the digest `previousSha256` (both from the last result);
    2. `<stem>.md`, when no such file exists or `overwrite` is `true`;
    3. the first free name of `<stem>（转写）.md`, `<stem>（转写 2）.md`, `<stem>（转写 3）.md`, …
  - `avoidPaths` (absolute paths of the attached references) are never written to, not even with `overwrite`.
  - `sha256` is the lower-case hex digest of the written UTF-8 content. Keep it with `path` for the next conversion.
- `file_save_bytes` (`{ suggestedName: string, filterName: string, extensions: string[], bytes: number[] }`) -> `{ path: string, name: string } | null`
- `export_pdf_native` (`{ boardJson: string, options?: PdfExportOptions | null }`) -> `number[] | null` (`PdfExportOptions` accepts optional `overlayImages?: BoardImageRecord[]` painted in the foreground above ink for pinned notes)
- File writes replace the target of a symlink (the link stays) and keep the permissions of an existing file. Save panels append the filter's first extension unless the name already ends in one of the filter's (`笔记.v2` -> `笔记.v2.sumink`); when that would lead to another existing file the command fails instead of replacing it.
- `take_pending_open_files` -> `string[]` (subscribe to the window events below before the first call: from then on the app relies on the frontend listening)
- `confirm_quit_ready` -> `void` (answer to `sumink://before-quit`; ignored at any other time)
- `pick_reference_files` -> `ReferenceScanDto`
- `pick_reference_folder` -> `ReferenceFolderDto | null` (desktop only; mobile returns unsupported error)
- `scan_reference_sources` (`{ roots: string[] }`) -> `ReferenceScanDto`
- `read_reference_bytes` (`{ path: string, maxBytes?: number | null }`) -> `ArrayBuffer` (`tauri::ipc::Response` raw binary body; regular non-symlink reference file, capped at `50 MB`)
- `read_image_bytes` (`{ path: string, maxBytes?: number | null }`) -> `ArrayBuffer` (`tauri::ipc::Response` raw binary body for desktop native drag-and-drop image import; regular non-symlink image file, capped at `25 MB`)
- `create_board_file` (`{ suggestedDir?: string | null, suggestedName: string, content: string }`) -> `SavedFile | null`
- `suggest_board_name` (`{ dir: string, refStem: string, refExt?: string | null }`) -> `string`
- `prepare_acp_sandbox` (`{ docHash: string, entries: SandboxEntry[] }`) -> `SandboxDto` (desktop only; atomically builds `$TMPDIR/Sumink-ACP/docs/p<pid>/<doc-hash>/ref/` with read-only copies and `manifest.json`; an identical existing copy is left in place. Each desktop process only ever deletes its own `p<pid>` folder, when it exits)
- `cleanup_acp_sandbox` (`{ docHash: string }`) -> `void` (idempotent; first stops the ACP agents working in this sandbox, a request still running in one fails with 「请求已取消」)
- `compute_relative_path` (`{ boardPath: string, targetPath: string }`) -> `string | null`
- `resolve_reference_path` (`{ boardPath?: string | null, relPath?: string | null, absPath?: string | null }`) -> `string | null`
- `reveal_in_folder` (`{ path: string }`) -> `void` (desktop only)
- `menu_set_enabled` (`{ action: MenuAction, enabled: boolean }`) -> `void` (desktop only; no-op on mobile or unknown action)
- `clipboard_write_text` (`{ text: string }`) -> `void` (desktop & mobile; backed by `tauri-plugin-clipboard-manager` so clipboard writes work reliably in `tauri://localhost` / `http://tauri.localhost` webviews)
- Window events emitted by Rust / Tauri webview:
  - `sumink://open-file` payload `{ path: string }`
  - `sumink://before-quit` payload `null` (desktop only): the window is closing or the app is quitting (including ⌘Q, the Dock and system logout on macOS). The frontend writes its pending autosave and secrets, then calls `confirm_quit_ready`; the app exits on that call or after 3 s. Sent once per quit, and only after the first `take_pending_open_files`.
  - `sumink://menu-action` payload `{ action: MenuAction }` where `MenuAction` is the 19-member union (`menu.rs` `MENU_ACTIONS` & `platform/types.ts` `MENU_ACTIONS`): `"new" | "new-in-folder" | "new-from-reference" | "open" | "save" | "save-as" | "export-png" | "export-pdf" | "settings" | "toggle-grid" | "toggle-blocks" | "toggle-reference-panel" | "formula" | "ask-selection" | "ask-history" | "document" | "segment" | "toggle-autocheck" | "shortcuts"`
    - `settings` (「设置…」, `CmdOrCtrl+,`) sits in the `Sumink` app menu on macOS and at the end of 「文件」 on Windows and Linux. `shortcuts` (「快捷键说明」, `CmdOrCtrl+/`) is in 「帮助」. They open the settings window (section 5) on the page shown last and on `shortcuts`.
    - `cargo test -p sumink-desktop menu` compares both `MENU_ACTIONS` lists, ids and order, and checks that every action has exactly one menu item.
  - Tauri built-in native drag-and-drop events (`tauri://drag-enter`, `tauri://drag-over`, `tauri://drag-drop`, `tauri://drag-leave`) with real filesystem `paths` and physical-pixel `position` (converted to CSS pixels in `tauriAdapter.ts`)

## 5. Settings Window & Preference Keys (`cross-platform/web`)
Nothing in this section goes over IPC. Settings belong to the device: they are never written into a `.sumink` file, and changing one never marks the document as edited (`editSeq`, `fileDirty`).

### 5.1 `SettingsNavigator` (`src/model/settingsNavigator.ts`)
- `SettingsSection`, in sidebar order: `"input" | "canvas" | "document"` (通用), `"ai-modules" | "ai-providers"` (AI), `"shortcuts" | "storage" | "about"` (应用).
- `open(target?)`: without a target it returns to the page shown last in this session (first `input`). `{ section: "ai-modules", module }` and `{ section: "ai-providers", providerId }` lead to one card or service. Every call increments `request`, so a repeated link scrolls to its card again.
- Opening the window or changing the page never starts an ACP agent or the Companion Bridge.

### 5.2 Preference keys in `localStorage` (`src/model/preferences.ts`)
A key is written only when that preference changes (earlier versions wrote all of theirs at once). A missing, blank or invalid value means the default.

| Key | Values (default in bold) | Page |
| --- | --- | --- |
| `sumink.tools.penWidth` / `penColor` / `eraserRadius` / `selectionMode` | tool defaults (**`2.6`**, **black**, **`9`**, **`freeform`** / `rectangle`) | `input` |
| `sumink.input.palmRejection` | `true` / `false`; **on for touch-first devices**. While the key is unset, the first pen stroke on a device with a touch screen turns it on and stores it | `input` |
| `sumink.input.pressureFeel` | `off` / `soft` / **`standard`** / `firm` | `input` |
| `sumink.input.penEraserTip` | **`true`** / `false` | `input` |
| `sumink.input.penBarrel` | **`tip`** / `eraser` / `lasso` / `pan` | `input` |
| `sumink.canvas.showsDotGrid` | **`true`** / `false`; switches every grid style | `canvas` |
| `sumink.canvas.gridStyle` | **`dots`** / `squares` / `lines` | `canvas` |
| `sumink.canvas.gridSpacing` | `16` / **`24`** / `32` | `canvas` |
| `sumink.canvas.showsBlocks` | `true` / **`false`** | `canvas` |
| `sumink.layout.useAiGroups` | `true` / **`false`**; kept equal to `segmentationMode` of the AI settings | `ai-modules`, through 分块方式; resetting `canvas` leaves it alone |
| `sumink.export.pngScale` | `1` / **`2`** / `3` / `4` | `document` |
| `sumink.export.pngPadding` | `0` / **`24`** / `48` | `document` |
| `sumink.export.pngBackground` | **`white`** / `transparent` | `document` |
| `sumink.export.pdfPaper` | **`a4`** / `a5` / `letter` | `document` |
| `sumink.export.pdfLandscape` | `true` / **`false`** | `document` |
| `sumink.export.pdfMargin` | `18` / **`36`** / `54` | `document` |
| `sumink.export.includeNotes` | **`true`** / `false` | `document` |
| `sumink.export.siblingMarkdown` | **`true`** / `false`; desktop only | `document` |

- An export option at its default is not passed on. `exportPdf` and `export_pdf_native` then get the same arguments as before these preferences existed.
- Known limitation of `palmRejection`: versions before December 2026 stored all of their preferences whenever one of them changed. A `false` they left behind may be the user's choice or only the default of the device, and nothing stored tells the two apart. It counts as a choice, so 防误触 never turns itself on there. The user can switch it on, or reset the `input` page to leave it to the first pen stroke again.

### 5.3 Resets
- `input`, `canvas`, `document`: delete the keys of that page, nothing else.
- `ai-modules`: prompts, image limit, 分块方式, feature switches and thinking levels. Services, chosen models, API keys and the Bridge stay.
- `ai-providers` 「移除全部服务连接…」, after a confirmation: every service with its API key, including keychain entries this session never read. The ACP presets come back where agents can run, and every module needs a model again. The Bridge, prompts and preferences stay. It is reported as done only once the keychain has deleted the keys; a refused deletion is reported as one and tried again with the next change of a key and before quitting.

### 5.4 `hostPresets` in `sumink.ai.v2.config`
`{ id, command, arguments }[]`: the ACP presets as this computer (`acp_presets`) or the one behind the Bridge (`GET /v1/presets`) reported them last. Optional; missing means nothing was reported yet.
- It tells commands taken over from that computer from commands the user typed. Typed commands are never replaced.
- In a browser or a mobile app, another Bridge URL or token means another computer: the list is cleared, and services still on its commands return to the built-in ones until the new Bridge reports its own.
- 「移除全部服务连接…」 brings the presets back with these commands.
