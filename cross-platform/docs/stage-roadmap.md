# Sumink 跨平台实施路线图（Stage 0 – Stage 3）

本文档记录 Sumink（原 Inkboard）跨平台版（方案 A2：Rust Core → WASM + Native FFI / Tauri v2）从核心对齐到全六端（macOS / Windows / Linux / iPadOS / Android / Web & PWA）完整落地的分阶段实施计划、核心交付物与验收清单。

---

## 阶段总览

```mermaid
flowchart LR
    S0["Stage 0: Rust 核心与 Golden 对齐 (已完成)"]
    S1["Stage 1: WASM 桥接与 Web/PWA (已完成)"]
    S2["Stage 2: 跨平台 AI 与矢量 PDF (已完成)"]
    S3["Stage 3: Tauri v2 桌面/移动与 Companion Bridge (已完成)"]

    S0 --> S1 --> S2 --> S3
```

| 阶段 | 目标 | 当前状态 |
| :--- | :--- | :--- |
| **Stage 0** | 契约冻结、Swift Golden 提取、纯 Rust `sumink-core` 完整移植与回归验证 | ✅ 已完成 |
| **Stage 1** | `sumink-wasm` 桥接与全功能 Web / PWA 手写白板（无损互通 `.sumink` / `.inkboard` v2） | ✅ 已完成 |
| **Stage 2** | 四大 AI 模块跨平台落地（OpenAI 兼容多服务）、自动检查核心与原生 MathML 渲染、纯 Rust 矢量 PDF 导出 | ✅ 已完成 |
| **Stage 3** | 纯 Rust ACP 客户端（`sumink-acp`）、Local Companion Bridge（`sumink-bridge`）、Tauri v2 桌面端与移动端适配 | ✅ 已完成 |

---

## Stage 0：架构契约与纯 Rust 核心对齐（✅ 已完成）

### 核心交付物

1. **冻结跨平台契约**
   - `cross-platform/contracts/ARCHITECTURE_CONTRACT.md`：锁定 y 轴向下坐标系、1/100 舍入、大写 UUID 排序、`StrokeColor` 黑色省略规则、紧凑 `Float64Array` 路径命令流（`0/1/2/3`）以及笔宽/墨色/橡皮擦/套索预设。
   - `cross-platform/web/src/wasm/contract.ts` 与 `cross-platform/web/src/ui/copyTypes.ts`：冻结 WASM ↔ TypeScript 接口与中文文案契约。
2. **Swift Golden 基线提取（`cross-platform/golden/`）**
   - 零修改调用根目录 Swift `InkboardCore`，对合成几何用例与 `test/` 下 5 份真实手写 `.inkboard` 样本提取 `core-vectors-golden.json` 与 `real-samples-golden.json`。
3. **纯 Rust 核心引擎（`cross-platform/crates/sumink-core/`）**
   - `StrokeSmoother`（向心 Catmull-Rom 增量平滑与 `tail`）
   - `StrokeGeometry`（压力曲线、CCW 圆帽/圆角 + 外切梯形命令流、包围盒）
   - `InkOps`（擦除切分并保留颜色、自由套索与矩形框选、点选、平移、四角等比缩放、插入空间）
   - `InkLayout` 与 `PageAssembler`（矢量分块、公式线索、双下划线与高运算符识别、XY-cut 阅读顺序、AI 分组模式、贪心装页）
   - `BoardStore`（`.sumink` / `.inkboard` v1/v2 读写、失效 ID 修剪与 `autoCheck` 无损保留）

### 验收标准

- [x] `cargo test --workspace` 全部单元测试与 Golden 回归测试通过（含 5 份真实样本分块结构 100% 匹配）。
- [x] 根目录 macOS AppKit 原版完全未改动，且 `INKBOARD_BUILD_DIR=/tmp/x scripts/build.sh check` 持续通过。

---

## Stage 1：WASM 桥接与 Web / PWA 手写白板（✅ 已完成）

### 核心交付物

1. **WASM 桥接层（`cross-platform/crates/sumink-wasm/`）**
   - 通过 `wasm-bindgen` 实现冻结的 `InkEngineApi` 与 `LiveSmootherSession`，将 `StrokeGeometry` 轮廓以零额外对象开销的 `Float64Array` 命令流导出至浏览器。
2. **全功能 Web / PWA 应用（`cross-platform/web/`）**
   - **三层 Canvas 2D 渲染**：静态底画布连续同色合批 `fill('nonzero')` 与单笔增量落墨 + `desynchronized` 实时墨迹层 + 独立交互覆盖层，严格保持图片在笔迹之下与 Z-order。
   - **完整手写与编辑工具**：钢笔（细/中/粗 + 7 预设色 + 自定义色）、橡皮擦（4 档预设 + 3–40 px 滑块 + 实时大小预览）、套索选择（自由圈选 / 矩形框选 + 平移 + 单图四角缩放）、插入空间，完整撤销/重做栈与单键快捷键（`P/E/L/S`、空格平移、`⌫`、`Esc`）。
   - **手写笔与防误触**：`PointerEvent` + `getCoalescedEvents` + `getPredictedEvents` 预览、手写笔压感、单指防误触开关与双指平移/捏合缩放。
   - **贴图与文件互通**：粘贴/拖放/选择插入图片；打开与保存 `.sumink` / `.inkboard` v1/v2 文件（无损保留 `autoCheck`）；导出全画布或选区 PNG；IndexedDB 本地自动保存与离线 PWA 支持。
   - **调试与视图**：点格背景开关、分块与装页叠加层（「显示分块」、AI 分组徽章）。
   - **中文文案与文档**：`copy.ts` 完整对齐 macOS 原版中文术语；`cross-platform/docs/` 设计文档体系齐备。

### 验收标准

- [x] `wasm-pack build` 编译通过并被 Web 端直接加载运行。
- [x] Web 前端类型检查、单元/集成测试与生产构建全部通过。
- [x] macOS 原版导出的含彩笔、贴图、`labels`/`groups`/`autoCheck` 的 `.inkboard` 文稿可在 Web 端打开、编辑、重新保存，并被 macOS 原版无损重新打开。

---

## Stage 2：跨平台 AI 能力与矢量 PDF 导出（✅ 已完成）

### 核心交付物

1. **纯 Rust Stage 2 核心模块与 Golden 对齐（`sumink-core` & `golden/`）**
   - `auto_check.rs`：完整移植 `CheckUnit`、`CheckUnitStatus`、`WritingTracker`、固定页与开放页滚动分页、`parse_checks` / `parse_page_check` / `parse_transcription` / `strip_block_comments`、`labeling_units` / `parse_block_labels` / `parse_block_segmentation`、`clean_latex` / `clean_markdown` 与全套 Swift 一致提示词常量。
   - `latex_mathml.rs`：零第三方依赖的 LaTeX → 原生 MathML 转换器（`render_latex_html` / `latex_to_mathml`）。
   - `pdf.rs`：零 OS 依赖的纯 Rust 矢量 PDF 1.4 生成器，复用 `InkLayout` + `PageAssembler` A4 纵向装页，矢量非零填充路径 + JPEG `/DCTDecode` 无损直通与 PNG `/FlateDecode` + `/SMask` 嵌入，完整支持 `wasm32-unknown-unknown`。
   - Golden 基线扩展：新增 `stage2-vectors-golden.json` 与 `stage2_golden_tests.rs`，经 `sumink-wasm` 暴露全部 Stage 2 API 至 Web。
2. **四模块独立 AI 配置与 OpenAI 兼容多服务后端**
   - 在「AI 设置」提供 **「功能与模型」** 与 **「服务连接」** 两页，支持为 **局部转换**、**全局转换**、**分块识别**、**自动检查** 各自独立绑定 OpenAI 兼容服务、模型（含 `/models` 拉取与「其他模型…」）及可选 `reasoning_effort` 思考强度；支持 Base URL 自动规范化、可选 CORS 代理前缀、局部/全局自定义提示词及全局单图最长边（800–4000 px）配置。
   - **局部转换**（框选公式 → LaTeX → 剪贴板）、**全局转换**（分块装页 + 从第一页起复用未改动固定页转写 → Markdown 预览/复制/下载）、**分块识别**（本地计算「识别分块类型」与 AI 辅助「AI 识别分块」联动切换）。
3. **自动检查调度、画布标记与原生 MathML 详情弹窗**
   - 实现 `AutoChecker` 串行队列调度：仅新落笔推进 `WritingTracker`、开放页翻页转写固定、对话丢失自动重建、`recheckModified` / `checkUnchecked` / `recheckAll` / `checkLatest` / `dismiss` / `layoutDidChange` 与「自动重新检查改过的块」开关，异常时横幅展示错误与重试。
   - 画布覆盖层绘制红框（`error`）、橙黄框（`warning`）与合并后的灰色虚线修改框（`modifiedBox`），红/黄框右下角提供高优先命中的固定尺寸 **「详情」** 按钮；详情弹窗通过 Rust `renderLatexHtml` 渲染原生 MathML 公式、同步高亮关联块并提供底部 **「忽略」** 按钮。
4. **中文文案与 Stage 2 文档**
   - 完善 `cross-platform/web/src/ui/copy.ts` 全部 Stage 2 中文文案，新增使用与技术指南 [ai-and-pdf-guide.md](./ai-and-pdf-guide.md) 并更新全套文档。

### 验收标准

- [x] `cargo test --workspace --exclude sumink-wasm` 通过全部 Stage 0 & Stage 2 单元测试与 `stage2-vectors-golden.json` 回归验证，且 `sumink-wasm` 编译通过。
- [x] 四大 AI 模块与 `AutoChecker` 调度器在 Web 端可通过可注入 `fetch` 的 OpenAI 兼容客户端独立配置并完整运行（通过自动化 Mock HTTP 回归测试）。
- [x] 自动检查状态（`autoCheck`）不进撤销栈，在 `.sumink` / `.inkboard` v2 之间双向无损互通；详情弹窗支持原生 MathML 渲染与「忽略」。
- [x] 纯 Rust 导出的矢量 PDF 在任意缩放（400%+）下笔迹保持矢量锐利，JPEG/PNG 嵌入正立保真，A4 分页与 macOS `PDFExport` 一致。

---

## Stage 3：Tauri v2 桌面端、移动端与 Local Companion Bridge（✅ 已完成）

### 核心交付物

1. **Stage 3 协议与 IPC 契约（`cross-platform/contracts/STAGE3_CONTRACT.md`）**
   - 冻结 `sumink-acp`、`sumink-bridge`、Tauri v2 IPC 与 `web/` 之间的全部 JSON camelCase 传输 DTO（`PromptPart`、`AcpModelCatalog`、`AcpPresetDto`、`OpenAiProxyRequest/Response`、`BridgeStatusDto`）、REST 端点与窗口事件规范。
2. **纯 Rust 通用 ACP 客户端（`cross-platform/crates/sumink-acp/`）**
   - 完整实现 `stdin`/`stdout` 逐行 JSON-RPC 2.0 协议、内置三大预设（`acp.antigravity`、`acp.claude-code`、`acp.codex`）及自定义 ACP Agent、GUI 启动环境 `PATH` 自动补全、`isNpx` 防意外下载标记、`-32000` 自动认证重试与 `promptCapabilities.image` 校验。
   - 严格维持零文件/终端只读沙箱边界（`initialize` 不声明文件/终端能力、`session/request_permission` 一律拒绝、工作目录隔离至 `$TMPDIR/Sumink-ACP`），支持按配置进程池化与 `acp_prune` / `acp_shutdown` 生命周期管理，并通过离线 Mock Agent 自动化测试。
3. **Local Companion Bridge（`cross-platform/crates/sumink-bridge/`）**
   - 提供可嵌入桌面端且支持独立 CLI（`cargo run -p sumink-bridge [-- --lan]`）运行的受鉴权 HTTP 桥接服务：默认仅绑定 `127.0.0.1:18420`，可选 `--lan` 监听 `0.0.0.0`，生成 32 字节（64 位十六进制）Bearer Token 并对所有 `/v1/*` 端点执行恒定时间校验。
   - 完整实现 `/health`、`/v1/presets`、`/v1/acp/catalog`、`/v1/acp/send`、`/v1/acp/conversations`（开/发/关）与 HTTP 200 信封封装的 `/v1/openai/proxy` 免 CORS 转发，以及完整 CORS 响应头与 `OPTIONS` 204 预检。
4. **Tauri v2 桌面端与移动端统一壳层（`cross-platform/apps/tauri/`）**
   - `src-tauri` 直接原生链接 `sumink-core`、`sumink-acp` 与 `sumink-bridge`，同时通过 `#[cfg_attr(mobile, tauri::mobile_entry_point)]` 与 `platform_info` 覆盖 macOS / Windows / Linux 桌面端与 iOS / iPadOS / Android 移动端。
   - 桌面端补齐 `.sumink` / `.inkboard` 文件双击关联（`take_pending_open_files` / `sumink://open-file`）、原生菜单栏（`sumink://menu-action`）、全局转换同目录 `.md` 直写（`file_save_sibling_markdown`）、原生 Rust 矢量 PDF 导出（`export_pdf_native`）、系统钥匙串（`keychain_*`）与原生免 CORS HTTP 请求（`openai_http_request`）。
5. **跨平台前端集成、中文文案与 Stage 3 文档**
   - 完善 `web/src/platform/`（Tauri IPC 适配、Bridge 客户端与移动端 Web Share 原生分享）及设置页的 ACP Agent 预设管理与 Companion Bridge 启停/配对面板；
   - 润色 `cross-platform/web/src/ui/copy.ts` 全部 Stage 3 新增中文文案并通过严格 TypeScript 类型检查；
   - 新增 [desktop-mobile-bridge-guide.md](./desktop-mobile-bridge-guide.md)，并更新 [README.md](./README.md)、[architecture.md](./architecture.md) 与本路线图文档。

### 验收标准

- [x] `cargo test --workspace --exclude sumink-wasm` 全部通过（涵盖 `sumink-core` Golden、`sumink-acp` 离线 Mock Agent 测试、`sumink-bridge` 鉴权/CORS/代理端到端测试与 `sumink-desktop`）。
- [x] Tauri v2 桌面端具备 `.sumink` / `.inkboard` 文件关联、原生菜单、同目录 `.md` 落盘、原生 Rust 矢量 PDF 导出、系统钥匙串密钥管理与免 CORS HTTP 直连，且支持四模块混用多个 ACP Agent 与 OpenAI 兼容 API。
- [x] Local Companion Bridge 支持桌面端一键启停与独立 CLI 两种方式，默认仅回环监听，开启局域网模式后强制 64 位 Bearer Token 恒定时间鉴权，Web / PWA 与 iPadOS / Android 客户端可配对安全调用桌面 ACP Agent 并可选免 CORS 转发 OpenAI API。
- [x] 移动端支持 PWA 开箱即用（Apple Pencil / S-Pen 压感、防误触与 Web Share 原生分享）与 Tauri v2 Mobile 原生构建路径，且与 `.sumink` / `.inkboard` v2 100% 双向无损互通。
