# AGENTS.md

给在本仓库工作的 AI 编码代理（Claude Code、Codex、Antigravity 等）的说明。本文件是唯一维护的项目说明；`CLAUDE.md` 只是引用它，项目说明的改动都写在这里。

Sumink（原名 Inkboard）：**手绘（数位板 / 手写笔）体验主导、AI 辅助**的轻量、低延迟跨平台矢量手写白板（基于方案 A2：纯 Rust 核心 → WASM + Tauri v2 + React/TypeScript + 三层 Canvas 2D），覆盖 macOS、Windows、Linux、iPadOS、Android 与 Web / PWA。界面文字（菜单、提示、错误）是中文，代码和注释用英文；新增交互与 AI 能力应坚持手写优先、以画布分块为主要交互单元、不打断低延迟书写流。

> 历史 macOS-only Swift/AppKit 原型（原 `Sources/`、`Package.swift`、`Support/`、`scripts/` 与 `cross-platform/golden/tools/`）已移除，现在 macOS 与其余五端均统一基于 `cross-platform/` 构建；`test/` 样本与 `cross-platform/golden/fixtures/` 保留为回归基线。

## 常用命令

每组命令都从仓库根目录开始。全新检出时，先在 `cross-platform/web` 和 `cross-platform/apps/tauri` 分别执行 `npm ci`。

```bash
# 1. Rust 核心 / ACP / Bridge / Tauri IPC 测试（覆盖 sumink-core / acp / bridge / desktop，排除需 wasm32 目标的 sumink-wasm）
cd cross-platform
cargo test --workspace --exclude sumink-wasm
cargo test -p sumink-desktop                           # 单独回归 Tauri IPC / 文件 / 参考资料 / 钥匙串
cargo test -p sumink-core --test formula_layout_tests  # 手写公式分块专项回归
cargo check -p sumink-wasm --target wasm32-unknown-unknown
```

```bash
# 2. 编译 WASM + 前端类型检查 / 测试 / 生产构建
cd cross-platform/web
npm run build:wasm           # 编译 crates/sumink-wasm -> web/src/wasm/pkg（全新检出或改 Rust core/wasm 后必跑）
npm run typecheck            # TypeScript 类型检查
npm test                     # Vitest 全量测试（50 个测试文件：几何/WASM Golden、状态与自动保存/多标签草稿/冲突恢复、压感与输入、设置导航/偏好/快捷键清单/诊断脱敏/存储清理、确认弹窗、文件拖放、导出流程、剪贴板、局部提问/参考资料/工具循环、便签光栅化、Markdown+MathML、SW 缓存、Bridge/ACP Mock）
npm run build                # tsc + vite build -> web/dist
npm run dev                  # 本地 Web / PWA 开发服务器
```

```bash
# 3. 独立 Local Companion Bridge（供浏览器 / 平板调用桌面 ACP 与免 CORS OpenAI 代理）
cd cross-platform
cargo run -p sumink-bridge            # 仅本机 127.0.0.1:18420
cargo run -p sumink-bridge -- --lan   # 局域网 0.0.0.0:18420 + Bearer Token 鉴权
```

```bash
# 4. Tauri v2 桌面端开发与打包（macOS / Windows / Linux）
cd cross-platform/apps/tauri
npm run dev                      # tauri dev（自动拉起前端 5173）
npm run build -- --bundles app   # 仅打包 macOS .app -> cross-platform/target/release/bundle/macos/Sumink.app
npm run build                    # 生成当前桌面平台的默认安装包
```

- **更新本机 `/Applications/Sumink.app`（macOS）**：
  - 仅在进程确实在运行时调用 `osascript` 优雅退出（直接对未运行的 bundle id 执行 `tell application id ... to quit` 可能会先拉起应用），避免强杀丢掉未保存状态：
    ```bash
    if pgrep -x sumink-desktop >/dev/null 2>&1; then
      osascript -e 'tell application id "local.sumink.crossplatform" to quit'
    fi
    rm -rf /Applications/Sumink.app
    ditto cross-platform/target/release/bundle/macos/Sumink.app /Applications/Sumink.app
    codesign --force --deep --sign - --identifier local.sumink.crossplatform /Applications/Sumink.app
    codesign --verify --deep --strict /Applications/Sumink.app
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f /Applications/Sumink.app
    ```
  - 如改了 Rust core / wasm，打包前务必先在 `cross-platform/web` 跑 `npm run build:wasm`（`tauri.conf.json` 的 `beforeBuildCommand` 只执行 `npm run build`，不会重编 WASM）。
- **测试依赖与兼容约束**：
  - 仓库已跟踪的 5 份 `test/*.inkboard`（`未命名`、`test`、`多元统计分析`、`FNO`、`指数函数线性组合表示幂函数`）与 `cross-platform/golden/fixtures/*.json` 是 Rust（`sumink-core`、`sumink-wasm`、`sumink-desktop`）和 Web（`wasmGolden.test.ts`、`suminkJson.test.ts`）测试直接读取的回归样本（同时验证 `.inkboard` 向下兼容），不要删除或破坏。
  - 文件格式约定：**新建与保存默认使用 `.sumink`**，但所有打开入口（`tauri.conf.json` 文件关联、`files.rs` `BOARD_EXTENSIONS` / `is_board_path`、`fileIO.ts`、`CanvasStage.tsx` 拖放、PWA `manifest.webmanifest`）必须持续兼容 `.inkboard`。
  - 测试不得读写本机真实剪贴板或钥匙串：Rust 侧用 `AppState::with_clipboard` 注入 `MemoryClipboard`（钥匙串同理注入 `MemorySecretStore`），Web 侧经 `WebEnvironment` 的 `clipboardWriteText` / `execCopy` 注入。
  - Vitest 在 Node 中运行，没有 DOM：要测的逻辑放进不依赖 React 的模块。画布输入与绘制的测试复用 `canvas/testHarness.ts`，IndexedDB 的测试复用 `platform/idbTestUtils.ts`（两者只给 `*.test.ts` 用）。
  - `sumink-acp` 的离线测试通过 `/usr/bin/python3` 启动 `cross-platform/crates/sumink-acp/tests/fixtures/mock_agent.py`，不联网。
  - 改动 `crates/sumink-core` 或 `crates/sumink-wasm` 后，如要在 Web 侧生效或跑 `wasmGolden.test.ts` / `stage2.test.ts`，必须在 `cross-platform/web` 重新执行 `npm run build:wasm`。
  - 修改分块时，用合成笔画断言每个块的类型和笔画归属。覆盖分式与带上下限的积分、后补笔画、以等号开头的续行（不要求对齐，但超过 2 倍字高就不合并）、潦草的等号与倾斜分数线、下划线及其标注、花括号、插入补写、高笔画字母、连续正文换行，以及孤立点击对行间距的影响。相隔很远的内容即使意思连续也不强行并块。本机如有未跟踪的 `test/` 样本可用于回放实际书写顺序，但仓库测试不得依赖未跟踪文件，应能在全新检出时独立运行。
  - 分块结果有意改变时，先逐项核对差异，再只更新 `golden/fixtures/real-samples-golden.json` 与 `stage2-vectors-golden.json` 中受影响的样本；`core-vectors-golden.json` 的合成布局应保持不变。
  - 手工回放脚本、解包文件、日志和校验截图集中放在仓库的 `tmp/`，保留其中已有的内容，提交时不要把 `tmp/` 或未跟踪样本带入 git。

## 六平台构建

[Build Sumink apps](.github/workflows/build-apps.yml) 通过 `workflow_dispatch` 手动触发。先将待构建的提交推送到目标分支。工作流先编译 WASM、运行 Web 测试并生成 PWA，再由五个原生任务复用同一份 `web/dist`。

| 平台 | GitHub Actions 产物名 | 内容 |
| --- | --- | --- |
| Web / PWA | `Sumink-Web-PWA` | 可部署的静态站点，含 WASM、manifest 和 service worker |
| macOS | `Sumink-macOS` | Apple Silicon `.app` 的 ZIP 包，经 `--identifier local.sumink.crossplatform` ad-hoc 签名和校验 |
| Windows | `Sumink-Windows` | x64 NSIS 安装程序（`.exe`） |
| Linux | `Sumink-Linux` | amd64 Debian 安装包（`.deb`） |
| Android | `Sumink-Android` | arm64 调试签名 APK，可侧载测试 |
| iPadOS | `Sumink-iPadOS` | arm64 真机 IPA，安装前需要 Apple 签名和匹配的描述文件 |

从仓库根目录使用 GitHub CLI 构建 `main`。其他分支替换 `--ref` 的值。

```bash
gh workflow run build-apps.yml --ref main
```

将返回的运行链接末尾数字设为 shell 变量 `run_id`，再检查提交、等待构建并下载六份产物。下载目录按运行编号区分。

```bash
gh run view "${run_id:?请先设置 run_id}" --json headSha,url
gh run watch "$run_id" --exit-status &&
  gh run download "$run_id" --dir "cross-platform/target/release/bundle/all-platforms/$run_id"
```

## 关键标识与跨边界约定

修改跨层代码时保持两端一致：

- **应用标识与钥匙串**：Bundle ID / macOS `codesign --identifier` 为 `local.sumink.crossplatform`；桌面端系统钥匙串服务名为 `local.sumink.crossplatform.api-key`（`keychain.rs`）。
- **文稿类型与兼容**：主扩展名 `.sumink`（MIME `application/x-sumink+json`，macOS UTI `local.sumink.board`），向下兼容打开 `.inkboard`（`application/x-inkboard+json`）；`version: 2` 顶层可选扩展包含 `asks`（局部提问记录）、`notes`（画布便签）与 `context`（参考资料上下文与面板状态）。
- **Tauri 事件、IPC 与压感桥接**：桌面端向 WebView 发送 `sumink://open-file`、`sumink://before-quit`（窗口关闭及 macOS `⌘Q` / Dock 退出前等待前端刷盘并回应 `confirm_quit_ready`）与 `sumink://menu-action`（19 项 `MenuAction`，见 `menu.rs` / `platform/types.ts`，含 `new-in-folder`、`new-from-reference`、`toggle-reference-panel`、`ask-selection`、`ask-history`；`settings`「设置…」`⌘/Ctrl + ,` 在 macOS 位于 `Sumink` 应用菜单，在 Windows / Linux 位于「文件」末尾，`shortcuts`「快捷键说明」`⌘/Ctrl + /` 位于「帮助」；两端清单由 `cargo test -p sumink-desktop menu` 逐项比对），并监听 Tauri 原生拖放事件（`tauri://drag-enter|over|drop|leave`，支持 `.sumink`/`.inkboard`、参考资料与本地图片经 `read_image_bytes` 插入画布；仅 Windows 物理像素坐标需除以 `devicePixelRatio`，macOS 与 Linux GTK 已是逻辑坐标）；参考资料/沙箱/图片/菜单/剪贴板/取消/退出 IPC（`pick_reference_files`、`pick_reference_folder`、`scan_reference_sources`、`read_reference_bytes`、`read_image_bytes`、`create_board_file`、`suggest_board_name`、`prepare_acp_sandbox`、`cleanup_acp_sandbox`、`compute_relative_path`、`resolve_reference_path`、`reveal_in_folder`、`menu_set_enabled`、`clipboard_write_text`、`openai_cancel`、`acp_cancel`、`confirm_quit_ready`）；macOS 原生压感推送全局对象 `window.__SUMINK_NATIVE_PRESSURE__`。
- **新增 IPC 或插件时的同步点**：命令实现在 `commands.rs`，在 `lib.rs` 的 `generate_handler!` 注册，由 `web/src/platform/tauriAdapter.ts` 调用（接口在 `platform/types.ts`，浏览器实现在 `webAdapter.ts`），并登记到 `contracts/STAGE3_CONTRACT.md`；插件还需在 `lib.rs` 的 `run()` 中注册，权限写入 `capabilities/default.json`（现有 `core:default`、`dialog:default`、`clipboard-manager:allow-write-text`）。
- **Web 本地存储、构建打包与离线缓存**：`localStorage` 键前缀 `sumink.*`（偏好 `sumink.tools.*` / `sumink.canvas.*` / `sumink.layout.*` / `sumink.input.*` / `sumink.export.*`，键表见 `STAGE3_CONTRACT.md` 第 5 节、AI 配置 `sumink.ai.v2.config` / `catalogs`、Web 密钥 `sumink.secret.*`、本机已授权参考路径 `sumink.references.authorized`、同目录转写稿记录 `sumink.transcripts.v1`）；`sessionStorage` 键 `sumink.draftSlotId` 配合 Web Locks 隔离多标签页草稿槽位；IndexedDB 库名 `sumink`（v3，含 `documents`、`references`、`pdfRenders` 三个 store）；`cross-platform/web/vite.config.ts` 的 `pdfjsAssets` 插件在开发与构建期将 `pdfjs-dist` 的 `cmaps` / `standard_fonts` / `wasm` / `iccs` 本地零 CDN 复制至 `pdfjs/`、生成 `sw-manifest.json` 并将构建哈希注入 `sw.js`，同一配置还把版本号与提交号注入 `src/buildInfo.ts`（提交号由 `src/buildCommit.ts` 查询，只认本仓库自己的提交，查不到就留空）；Service Worker 使用按构建版本化的缓存名 `sumink-shell-<hash>`（安装期原子预缓存壳页、`sw-manifest.json` 构建产物及 `pdf.worker`，激活期清理旧缓存，运行期按需缓存 `pdfjs/` 静态资源）。
- **外部元数据与沙箱**：PDF `/Creator (Sumink)`；ACP `clientInfo.name = "Sumink"`，非沙箱会话隔离工作目录位于 `$TMPDIR/Sumink-ACP/work/<uuid>`（绝非 `docs/` 的父目录），每文档只读参考资料沙箱位于 `$TMPDIR/Sumink-ACP/docs/p<pid>/<doc-hash>/ref/`（按桌面进程隔离，退出时仅清理本进程的 `p<pid>` 目录；仅桌面本地 ACP 可用，Bridge 远程调用强制剥离 `sandboxDir`）；Companion Bridge 服务名 `Sumink Bridge`。

## 架构概览

目录以 `cross-platform/` 为主体，坐标系全局统一为画布坐标（y 轴向下），仅矢量 PDF 导出内部转换为 PDF y-up 坐标系。

### 1. Rust Workspace（`cross-platform/crates/`）

- `sumink-core`：纯 Rust 核心引擎（零 UI / OS 依赖）：
  - `smoother.rs` / `geometry.rs`：向心 Catmull-Rom 增量平滑（`pressureSmoothing = 0.45`）、压感半径曲线 `r = max(0.35, width * 0.5 * (0.3 + p^0.8))`、逆时针圆与外切梯形 `Stamper` 与紧凑 `Float64Array` 路径命令流（`0 M / 1 L / 2 C / 3 Z`），供单次 `nonzero` 填充。
  - `ops.rs`：擦除并保色切分、套索/矩形框选（默认阈值 0.5）、点击命中、平移、插入/删除空间、图片等比例缩放。
  - `layout.rs` / `pages.rs`：纯矢量分块（`text`、`formula`、`drawing`、`diagram`、`image`、`figure`，支持 `useGroups` AI 分组）与 `PageAssembler` 按块装页。笔画先分为文字、横线、图形和标记四种角色；标记（下划线、插入斜线、行花括号）在成行之后才归属到所指的行，不参与行的几何判断。距离阈值都以估计字高为单位。
  - `store.rs`：冻结 `.sumink`（兼容 `.inkboard`）v1/v2 JSON 无损读写（坐标与压力 1/100 舍入，默认黑色省略 `color`，保留 `images`、`labels`、`groups`、`autoCheck` 及顶层可选扩展 `asks`、`notes`、`context`，单条错误隔离且 `pending -> interrupted`）。
  - `auto_check.rs` / `prompts.rs` / `reply_json.rs`：自动检查状态机、固定/开放页、块号回复解析与冻结提示词。
  - `latex_mathml.rs` / `latex_symbols.rs` / `grapheme.rs`：零依赖 LaTeX → 原生 MathML 转换器（供自动检查详情、局部提问、画布便签、公式预览与 Markdown 参考面板渲染公式）。
  - `pdf.rs`：纯 Rust 矢量 PDF 1.4 生成器（A4 纵向，底层贴图 + 矢量笔迹 + 前景 `overlayImages` 便签层；`overlayImages` 参与分页排版且支持纯便签画板导出，WASM 与桌面原生共用）。
- `sumink-wasm`：`wasm-bindgen` 桥接层，向前端暴露冻结契约 `InkEngineApi`（`web/src/wasm/contract.ts`，含 `decodeSuminkJson` / `encodeSuminkJson`，产物位于 `web/src/wasm/pkg/sumink_wasm.*`）。
- `sumink-acp`：纯 Rust 通用 ACP 客户端（stdio JSON-RPC、Antigravity / Claude Code / Codex 预设探测、按 `(Target, sandbox)` 隔离的进程池（删除沙箱前先 `release_sandboxes` 停掉其中的 agent）、每进程独立空目录 `$TMPDIR/Sumink-ACP/work/<uuid>`、30 分钟空闲会话回收、`CancellationToken` 真取消、`npx` 防静默下载、零文件/终端默认权限拒绝与 `$TMPDIR/Sumink-ACP/docs/` 每会话只读白名单校验）。
- `sumink-bridge`：Local Companion Bridge 受鉴权 REST 服务与独立 CLI（默认 `127.0.0.1:18420`，`--lan` 启用局域网与 Bearer Token 鉴权并提示明文 HTTP 风险），仅允许内置预设与桌面端配置的 `allowedTargets`（CLI 支持 `--allow-target` / `--allow-arg`），强制剥离远程 `sandboxDir`，转发免 CORS OpenAI 请求（30s 连接 / 600s 总超时，拒绝链路本地与云元数据地址，LAN 模式默认禁止内网/回环目标除非启用 `allowPrivateOpenai` / `--allow-private-openai`）。

### 2. Web / PWA 前端（`cross-platform/web/src/`）

- `canvas/`：
  - 三层叠加 Canvas 2D（`renderer.ts` / `draw.ts` / `CanvasStage.tsx`）：`static`（白纸、背景网格、贴图、连续同色合批缓存笔迹 + 抬笔快速增量叠画）、`live`（`desynchronized` 低延迟当前笔画）、`overlay`（选区、套索/框选、移动/缩放/插入空间预览、分块与自动检查叠加层）；拖放支持 `.sumink`/`.inkboard`、参考资料与本地图片（桌面端经 Tauri 原生拖放 + `read_image_bytes`）。影响静态层的偏好（如网格样式与间距）要进入 `StaticKey` 及其比较，否则改了不重绘；网格只画在屏幕上，不得进入 PNG / PDF。
  - 输入与压感管线（`input.ts` / `pressure.ts`）：统一 `PointerEvent` + `getCoalescedEvents()` + `getPredictedEvents()`，防误触开关（开启时单指触控平移、手掌不落墨，双指捏合缩放/平移始终可用）；压感按优先级解析：
    1. Tauri macOS 原生 `NSEvent` 桥接 `window.__SUMINK_NATIVE_PRESSURE__`（覆盖 `WKWebView` 把数位板/随航压平为 `mouse` 或 `0.5/0` 的问题，并读取 Force Touch `NSEventTypePressure`）；
    2. 标准 `PointerEvent.pressure`（`pen` / `touch`，含合并子事件掉 `0` 时向父事件 `e.pressure` 与上一点压力回退）；
    3. macOS 浏览器下 WebKit 私有 Force Touch 事件（`webkitmouseforcewillbegin` / `webkitmouseforcedown` / `webkitmouseforcechanged` / `webkitmouseforceup`），曲线与参考实现一致（轻按 `0.25..0.85`，重按 `0.85..1.0`）；
    4. 普通鼠标回退固定 `0.6`。
  - 当前笔画的采样、平滑与轮廓在 `liveInk.ts`，画板与设置里的「试写区」（`tryPad.ts`）共用。输入偏好只在落笔时读取一次，移动过程中不读偏好、不更新 React 状态。「压感响应」（`applyPressureFeel`）只弯曲真实采样到的压力，不弯曲固定替代值，包括没有压感的触屏恒定上报的 `0.5`；原始压力留在 `DrawGesture.sampled`，合并子事件掉 `0` 时从它回退，不能拿弯曲后的值再算一遍。
  - 笔尾橡皮与笔侧键（`penButtons.ts`）只在这一笔内临时换工具；macOS 桌面端与 iPad 识别不到，设置里也不显示。在触屏设备上第一次用笔后自动开启防误触，仅限用户从未设置过它，提示里可以撤销。
- `model/`：画板快照撤销栈（`history.ts`）、状态管理（`store.ts`，含不进撤销栈的 `asks` / `notes` / `context` / `autoCheck`）、文件读写与 `.sumink`/`.inkboard` 兼容（`fileIO.ts`）、工具与偏好持久化（`tools.ts` / `preferences.ts`）、设置窗口导航（`settingsNavigator.ts`）、导出 PNG / PDF 的流程与提示（`exportActions.ts`）、导出默认值（`exportOptions.ts`，处于默认值的选项不传给导出器，默认 PDF 因此逐字节不变）、诊断信息（`diagnostics.ts`）、IndexedDB 离线文档存储（`storage.ts`）；配合 `canvas/noteRasterizer.ts` 为导出 PDF / 整板 PNG 提供 WebKit 双级兜底便签光栅化（SVG `<foreignObject>` → 纯 Canvas 2D 降级，仅注入临时导出快照而不写回 `images`）。
- 自动保存（`model/store.ts` + `App.tsx`），改动文档读写时须保持：
  - `hasBoundFile` 为真（桌面端有 `filePath`，或浏览器持有带 `createWritable` 的文件句柄）时，编辑经约 600 ms 防抖写回原文件，同时更新 IndexedDB 副本；否则只写 IndexedDB，`fileDirty` 保持为真。文件写入函数由 `App.tsx` 通过 `setAutoSaveFile` 注入，不得弹出对话框或触发下载，写入失败必须抛错。
  - 各轮保存串行执行，不会并发写盘。产生修改的代码路径要递增 `editSeq`，写入期间又有新编辑时才能保持 `fileDirty` 并再存一轮；文档被替换时由 `documentEpoch` 使旧的一轮失效。判断「是不是另一份文稿」用 `documentSerial`（只在新建 / 打开时递增；清空画板只递增 `documentEpoch`）。
  - 手动写同一文件前先 `await store.waitForAutosave()`，并在写盘前快照 `documentSerial` / `editSeq`，写完后仅在未切文稿且无新编辑时清除 `fileDirty`；取消或失败后调用 `scheduleAutosave()` 恢复。重启恢复时对照磁盘内容哈希（`syncedHash`）：干净缓存直接从磁盘重载，脏缓存若磁盘已外部修改则弹窗让用户选择，绝不静默覆盖新版文件。替换当前文档（新建、打开、拖入，以及 PWA 经 `launchQueue` 从系统打开）前先 `await confirmDiscard()`。桌面端关闭窗口或退出（含 macOS `⌘Q` / Dock）通过 `sumink://before-quit` 刷盘并回应 `confirm_quit_ready`。
  - 状态栏文案由 `ui/StatusBar.tsx` 的 `saveIndicator` 决定：「已自动保存」只用于内容已写入文件或没有待保存内容，仅存于缓存的未绑定画板显示「草稿已暂存」，没有 IndexedDB 时显示「仅暂存内存」。浏览器文件句柄不持久化，刷新页面后画板恢复为未绑定状态。状态栏只放缩放、计数与保存状态；WASM 核心不可用时才多出「兼容模式」，点按进入「关于与诊断」。
- 设置（`model/settingsNavigator.ts` + `model/preferences.ts` + `ui/settings/`）共八页三组：通用（书写与输入、画布与显示、文档与导出）、AI（功能与模型、服务连接）、应用（快捷键、存储与数据、关于与诊断）。改动时须保持：
  - 所有入口都经 `SettingsNavigator.open(target?)`：不带目标时回到本次会话上次停留的页面；AI 未配置或请求失败的提示由 `AiController` 直达对应的模块或服务。打开设置、切换页面不得启动 ACP agent 或 Bridge。
  - 设置只属于本机：不写入文稿，不触碰 `editSeq` / `fileDirty`。`updatePrefs` 只写用户真正改动的键，缺失、空白或非法的值按默认处理；不要把没改过的键一起写回去，那会固定「防误触」按设备决定的默认值，也会覆盖其他标签页的改动。新增偏好要登记 `PREF_KEYS`、`CODECS`、默认值、`PAGE_PREFERENCES` 与契约中的键表。
  - 「恢复本页默认设置」只影响本页，不动服务、密钥与 Bridge。「移除全部服务连接…」单独确认，连同本次会话没有读取过的钥匙串密钥一起删除；钥匙串真正删除后才提示成功，拒绝删除时按 `delete` 单独提示，不能说成写入失败。
  - 拉取模型列表和预设都是异步的，写回前要确认对象没有变：服务看 `connectionRevision`，预设看 Bridge 是否还是同一个。浏览器与移动端的 ACP 预设命令来自 Bridge 背后的电脑（`hostPresets`），换了 Bridge 地址或 Token 就退回内置命令。
  - 设置是模态 `<dialog>`，打开期间提示（`Toasts`）只在窗口内渲染：画布上那份会被遮住，两份并存还会重复播报。有 `dialog[open]` 时（`ui/modal.ts` 的 `isDialogOpen`）画布不响应快捷键、粘贴与拖放。画布、参考资料胶囊与面板、桌面端原生拖放都用 `ui/fileDrop.ts` 接收文件，不要另写拖放处理；`showModal()` 打开时拖放事件只会送到对话框，所以由 `Dialog.tsx` 拒收，否则浏览器会自己打开拖入的文件。`Dialog.tsx` 用 `keyboard.ts` 的 `createEscapeFilter` 区分「关闭窗口」和「取消输入法候选」的 Esc。
  - 新增或修改快捷键时同步 `ui/shortcuts.ts`：快捷键页由它生成，`shortcuts.test.ts` 把其中每一项送进 `InputController` 验证。
  - 「复制诊断信息」只由 `Diagnostics` 的字段生成，并经 `redact` 去掉密钥、Token、地址、路径与画板名称；不要往里加文稿或服务内容。
- 参考资料（`ai/referenceStore.ts` + `ai/controller.ts`），改动时须保持：
  - `refId` 在每份文稿里都从 `ref_1` 开始，同一文稿内「清空参考资料」后保持单调递增以避免旧问答引用错指新文件。`await` 之后写状态或缓存前，先确认列表没有被替换（`generation` / `contentGuard`）；控制器只在 `referenceDocument === store.documentSerial` 时把列表写回 `store.context`，且仅加载 `pageCount`/`charCount`/`outline` 等元数据时不标脏画板也不重置自动检查会话。
  - 缓存键取自实际读到的字节，不用文稿里记录的 SHA-256（文件可能已在磁盘上改动）。
  - 刷新文件夹时，只有扫描能证明文件已不存在才移除条目；目录读不到时保留并标记缺失，扫描被上限截断时保持原样。
  - PDF 文档经 `acquirePdfDocument` 取得并在用完后 `release()`；使用中的文档不得销毁，否则 pdf.js 的请求永远不会返回。`clearPdfRenderCache` 因此只关闭 `uses === 0` 的文档。
  - 撤销本机授权路径（`revokeAuthorization`）要同时清掉内存授权表、`localStorage` 与本次会话的授权集合，并收回 agent 沙箱里的副本，包括已从画板移除、但此前复制进去的文件（`AiController` 的 `sandboxFiles`）。
  - 「存储与数据」的清理（`platform/storageUsage.ts`）只读 `documents`，不得写入、删除，也不得调用 `storage.ts` 的 `clear()`：草稿可能是用户手写内容的唯一副本。参考资料副本只在没有其他标签页、草稿全部可读且当前画板与草稿都不引用时才删除。
- `ai/`：五大独立 AI 模块（`AI_MODULES`: `ask` 局部提问、`formula` 选区转 LaTeX、`document` 全局转换、`segmentation` 分块识别、`check` 自动检查），涵盖配置与路由（`settings.ts` / `openai.ts` / `acp.ts` / `bridgeClient.ts`）、离屏渲染（`render.ts`）、局部提问并发调度（`askManager.ts`）、参考资料 L0/L1/L2 存储与 PDF 懒加载（`referenceStore.ts` / `pdfLoader.ts`，依赖本地打包的 `pdfjs-dist`）、OpenAI 有界只读工具循环（`toolHarness.ts`，内置 `list_refs`/`get_outline`/`search_text`/`read_text_slice`/`render_pdf_page` 5 工具，服务拒绝 `tools` 时自动降级）、转写与自动检查调度（`transcriber.ts` / `autoChecker.ts` / `writingTracker.ts` / `controller.ts`；贴图不是检查单元，由 `pictureParts` 每个对话附带一次当前页的完整贴图，开关 `pictureContextForCheck` 默认开，换页后不沿用）。
- `platform/`：平台适配器（`webAdapter.ts` / `tauriAdapter.ts` / `idb.ts` / `referenceCache.ts` / `webReferences.ts`），统一文件存取、参考资料读写与沙箱、原生拖放、系统钥匙串、原生菜单事件、剪贴板、OpenAI 代理、ACP 与 Bridge 调用。所有复制按钮都走 `writeClipboardText`（有 `AiController` 时用 `ai.copyText`，自带成功 / 失败提示），不要直接调用 `navigator.clipboard`：Tauri WebView 可能拒绝它。Tauri 端调用原生 `clipboard_write_text`，失败再回退到浏览器实现；浏览器端先用 Clipboard API，再回退 `execCommand('copy')`。
- `ui/`：`.app-shell` / `.canvas-workspace` 分屏布局（弹窗以画布工作区边界夹取、不遮盖参考面板；面板切换/调宽时同步刷新 `input.measure()`）、工具栏分体下拉按钮、防误触开关、选区操作胶囊与淡紫匀速流光层（`AskLayer.tsx`）、轻提问框与回答浮窗（`AskComposer.tsx` / `AskPopover.tsx`）、问答记录（`AskHistoryPanel.tsx`）、画布便签层（`NotesLayer.tsx`）、公式 MathML 预览气泡（`LatexPreviewPopover.tsx`）、左/右可切换且可调宽折叠的参考资料分屏面板与胶囊（`ReferencePanel.tsx` / `ReferenceCapsule.tsx`）、基于 `markdown-it`（禁用 raw HTML）+ 原生 MathML 的安全排版（`markdownMath.ts`；只显示内嵌 `data:` 图片，外部图片一律渲染成链接，避免自动向外发请求）、设置窗口（`settings/`，每页一个文件，共用 `controls.tsx`）、自动检查详情、中文文案契约（`copyTypes.ts` / `copy.ts`）。需要用户确认的操作一律 `await confirmAction(...)`（`confirmAction.ts`），不要直接调用 `window.confirm`：`tauri-plugin-dialog` 在 Android 以外的 Tauri 端把它换成了异步函数，不等待结果时恒为真，点「取消」也会执行；`confirmAction.test.ts` 会扫描全部源码。文本框里处理 Enter / Esc 前先用 `keyboard.ts` 的 `isImeKeyEvent` 排除输入法按键（WebKit 下 `isComposing` 不可靠）。

### 3. Tauri v2 壳层（`cross-platform/apps/tauri/`）

- `src-tauri/src/`：
  - `lib.rs` / `commands.rs` / `files.rs` / `references.rs` / `keychain.rs` / `menu.rs` / `clipboard.rs` / `inflight.rs` / `quit.rs` / `terminate.rs`：桌面端（macOS / Windows / Linux）链接 `sumink-core`、`sumink-acp`、`sumink-bridge` 与 OS 钥匙串，支持 `.sumink` / `.inkboard` 文件关联（`BOARD_EXTENSIONS`）、安全不覆盖用户文件/参考资料的同目录 `.md` 落盘、原生菜单与动态启用态、在途 AI 请求真取消（`openai_cancel` / `acp_cancel`）、窗口关闭及 macOS AppKit `terminate:` 退出刷盘协调（`sumink://before-quit` / `confirm_quit_ready`）、参考资料安全扫描（`pdf`/`md`/`markdown`/`txt`/`tex`，跳过符号链接并限制深度/文件数/体积）、按进程隔离的只读沙箱（退出时仅清理本进程目录）、相对路径解析、原生图片读取（`read_image_bytes`）与原生 PDF 导出；移动端（iOS / Android）自动裁剪桌面能力。
  - 打开和保存文件复用 `files.rs` 的 `file_dialog`。设置父窗口（`set_parent`）和恢复最小化窗口（`unminimize`）只在 `#[cfg(desktop)]` 内调用；移动端通过系统文件选择器处理。
  - 写用户文件（文稿、Markdown、PNG、PDF）统一走 `files.rs` 的 `write_bytes_file`：先解析符号链接目标并保留既有文件权限，在目标目录写隐藏临时文件 `.{文件名}.{pid}-{序号}.sumink-tmp`，再重命名覆盖目标（不破坏符号链接本身）。每次写入使用独立的临时文件名，避免自动保存与手动保存互相覆盖。
  - `clipboard.rs` 定义可注入的 `ClipboardWriter`，正式运行时使用 `tauri-plugin-clipboard-manager`，桌面端与移动端均可用。
  - `pressure.rs`（仅 `#[cfg(target_os = "macos")]`）：通过 `objc2-app-kit` 注册主线程 `NSEvent` 本地事件监听（`LeftMouseDown/Dragged/Up`、`TabletPoint`、`TabletProximity`、`Pressure`、`MouseCancelled`），仅按事件类型安全读取合法属性并过滤主窗口；在事件送达 `WKWebView` 前直接调用 `WKWebView::evaluateJavaScript_completionHandler` 同步推送 `window.__SUMINK_NATIVE_PRESSURE__`（变化阈值 `0.004`，普通鼠标拖动零开销；抬笔保留末值与 `down: false` 供尾帧平滑过渡）。

## 详细设计文档

- 架构与路线：[cross-platform/docs/README.md](cross-platform/docs/README.md)、[cross-platform/docs/architecture.md](cross-platform/docs/architecture.md)、[cross-platform/docs/stage-roadmap.md](cross-platform/docs/stage-roadmap.md)
- `.sumink` v2 格式规范（兼容 `.inkboard`）：[cross-platform/docs/sumink-format-v2.md](cross-platform/docs/sumink-format-v2.md)
- AI、自动检查与 PDF：[cross-platform/docs/ai-and-pdf-guide.md](cross-platform/docs/ai-and-pdf-guide.md)、[docs/auto-check.md](docs/auto-check.md)
- 局部提问与参考资料设计计划：[docs/plans/2026-12-06-0203-sumink-ask-and-reference-plan.md](docs/plans/2026-12-06-0203-sumink-ask-and-reference-plan.md)
- 桌面/移动端与 Companion Bridge：[cross-platform/docs/desktop-mobile-bridge-guide.md](cross-platform/docs/desktop-mobile-bridge-guide.md)
- 冻结接口契约：[cross-platform/contracts/ARCHITECTURE_CONTRACT.md](cross-platform/contracts/ARCHITECTURE_CONTRACT.md)、[cross-platform/contracts/STAGE2_CONTRACT.md](cross-platform/contracts/STAGE2_CONTRACT.md)、[cross-platform/contracts/STAGE3_CONTRACT.md](cross-platform/contracts/STAGE3_CONTRACT.md)
