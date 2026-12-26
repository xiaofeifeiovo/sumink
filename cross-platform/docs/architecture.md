# Sumink 跨平台技术架构（方案 A2）

本文档说明 Sumink 跨平台版采用的 **方案 A2（Rust Core → WASM + Native FFI / Tauri v2）** 完整六端技术架构，涵盖核心笔迹渲染管线、手写笔与防误触策略、Stage 2 AI 管线（离屏渲染、OpenAI 兼容客户端、自动检查调度器、原生 MathML 与纯 Rust 矢量 PDF）、Stage 3 完整多端体系（`sumink-acp`、`sumink-bridge`、Tauri v2 桌面原生链接与移动端/PWA 桥接流程）以及 Golden 回归测试方法论。

---

## 1. 总体分层架构（六端全覆盖）

方案 A2 的核心原则是**“算法与数据唯一真实来源（Single Source of Truth）”**：所有与手写体验、版式分析、自动检查状态判定、公式渲染和文档/PDF 兼容性强相关的纯逻辑全部沉淀在零 UI/OS 依赖的纯 Rust 库 `sumink-core` 中；上层通过 `sumink-wasm`（浏览器 / WebView 画布实时调用）、Tauri v2 原生 Rust IPC（直接原生链接 `sumink-core`、`sumink-acp`、`sumink-bridge` 与系统钥匙串/文件/菜单）以及 `Local Companion Bridge`（跨设备受鉴权 REST 桥接）实现 **macOS、Windows、Linux、iPadOS、Android 与 Web / PWA** 六端统一。

```mermaid
flowchart TD
    subgraph UI["UI 与画布表现层 (共享 cross-platform/web)"]
        WebUI["Web / PWA (分屏参考面板 + 三层 Canvas 2D + DOM 提问/便签层)"]
        TauriDesktopUI["Tauri v2 桌面端 (macOS / Windows / Linux)"]
        MobileUI["iPadOS / Android (PWA 或 Tauri v2 Mobile)"]
    end

    subgraph PlatformLayer["前端平台抽象与传输层 (web/src/platform)"]
        WebAdapter["Web 适配 (IndexedDB v3 / File I/O / Web Share / fetch)"]
        TauriAdapter["Tauri IPC 适配 (tauriAdapter.ts + 原生菜单/文件/拖放事件)"]
        BridgeClient["Companion Bridge 客户端 (Bearer Token REST)"]
    end

    subgraph RustBridges["Rust 桥接与服务层"]
        WasmBridge["sumink-wasm (wasm-bindgen + Float64Array 命令流)"]
        TauriNative["apps/tauri/src-tauri (原生 IPC / 钥匙串 / 参考扫描与沙箱 / 文件与菜单)"]
        BridgeServer["sumink-bridge (127.0.0.1 / --lan REST 服务 + 恒定时间鉴权)"]
        AcpEngine["sumink-acp (stdio JSON-RPC 进程池 + 每会话只读沙箱白名单)"]
    end

    subgraph Core["纯 Rust 核心引擎 (sumink-core，零 UI / OS 依赖)"]
        Smoother["StrokeSmoother (向心 Catmull-Rom 增量平滑)"]
        Geometry["StrokeGeometry (压力曲线 + CCW 轮廓命令流)"]
        Ops["InkOps (擦除切分 / 套索与矩形框选 / 平移 / 缩放 / 插入空间)"]
        Layout["InkLayout & PageAssembler (矢量分块 / AI 分组 / 贪心装页)"]
        Store["BoardStore (.sumink/.inkboard v1/v2 + asks/notes/context 编解码)"]
        AutoCheckCore["auto_check (CheckUnit / WritingTracker / 固定页 / 解析与提示词)"]
        MathML["latex_mathml (零依赖 LaTeX -> 原生 MathML 转换)"]
        PdfCore["pdf (纯 Rust 矢量 PDF 1.4 + 前景 overlayImages 便签层)"]
    end

    WebUI --> WebAdapter
    WebUI --> WasmBridge
    TauriDesktopUI --> TauriAdapter
    TauriDesktopUI --> WasmBridge
    MobileUI --> WebAdapter
    MobileUI --> TauriAdapter
    MobileUI --> WasmBridge

    WebAdapter -. "可选配对" .-> BridgeClient
    MobileUI -. "局域网配对" .-> BridgeClient
    BridgeClient --> BridgeServer

    TauriAdapter --> TauriNative
    TauriNative --> Core
    TauriNative --> AcpEngine
    TauriNative --> BridgeServer
    BridgeServer --> AcpEngine
    WasmBridge --> Core
```

### 坐标系与基础约定

- **画布坐标系**：全部模块统一使用 `f64` 画布单位，原点在左上角，**y 轴向下**（与 Swift `InkboardCore` 和 HTML Canvas 2D 完全一致）。
- **图片存储解耦**：`sumink-core` 中的 `BoardImage` 仅保存 `{ id, frame, data }`（PNG/JPEG 原始字节或 JSON 中的 Base64），在交互编辑与排版阶段不解码像素；画布渲染由宿主平台解码缓存（`createImageBitmap` / `CGImage`），仅在纯 Rust `pdf.rs` 导出 PNG 贴图时按需用纯 Rust `png` 解码 RGB/Alpha，JPEG 字节则直接 `/DCTDecode` 零重压缩直通。
- **撤销与状态隔离**：`Board` 为不可变值快照（`strokes`、`images`、`labels`、`groups`），图片字节通过引用共享避免复制；异步与文档级元数据 `autoCheck`、`asks`（局部提问）、`notes`（画布便签）与 `context`（参考资料上下文）独立于 `Board` 之外，**绝不进入撤销栈**，避免 `⌘/Ctrl+Z` 误撤销自动检查结果、「忽略」标记或问答记录。

---

## 2. 核心笔迹渲染管线

Sumink 的墨迹效果不依赖 Canvas 2D 的 `lineWidth` 描边（无法自然表达单笔内连续变化的压感粗细，且急转折易出现尖刺或重叠空洞），而是采用**“增量样条采样 → 逆时针轮廓合成 → 单次非零填充”**管线。

```mermaid
flowchart LR
    Input["PointerEvent (含 Coalesced / Predicted)"]
    Smooth["StrokeSmoother (向心 Catmull-Rom alpha=0.5)"]
    Dense["稠密点列 (约 1 单位间距)"]
    Stamp["StrokeGeometry::Stamper (CCW 圆帽/圆角 + 外切梯形)"]
    Stream["紧凑 Float64Array 路径命令流"]
    Canvas["三层 Canvas 2D fill('nonzero')"]

    Input --> Smooth --> Dense --> Stamp --> Stream --> Canvas
```

### 2.1 增量平滑（`StrokeSmoother`）

1. **压力指数平滑**：对相邻采样的压力值执行指数平滑（默认 `pressureSmoothing = 0.45`），过滤数位板或触控笔微抖。
2. **输入去重**：与上一个保留原始点距离小于 `minInputDistance`（默认 `0.5`）的采样直接丢弃。
3. **向心 Catmull-Rom 样条（`α = 0.5`）**：使用向心参数化避免采样间距不均时的过冲（overshoot）与尖点（cusp）。段落 `raw[i] → raw[i+1]` 在 `raw[i+2]` 到达后才定形，并按约 `spacing = 1.0` 的弦长步进重采样输出到 `output`。
4. **临时尾段（`tail`）**：尚未定形的最新一段暴露为 `tail`，实时渲染时由值类型 `Stamper` 复制一份快照追加绘制，不污染已定形部分；抬笔调用 `finish()` 时用镜像端点完成最后一段曲线。

### 2.2 压力曲线与逆时针（CCW）轮廓几何（`StrokeGeometry`）

- **压力到半径映射**（全局唯一公式，与 Swift 原版保持数值一致）：
  $$p = \operatorname{clamp}(\text{pressure}, 0, 1), \quad r = \max\left(0.35,\; \frac{\text{width}}{2} \cdot \left(0.3 + p^{0.8}\right)\right)$$
  中等压力（约 `0.6`，也是鼠标默认固定压力）对应约名义笔宽；轻触约 `0.3×`，重压约 `1.3×`。
- **子路径组成**：
  - 起点圆帽、终点圆帽，以及相邻段方向夹角大于约 `6°`（`cos(6°)`）时的连接圆角（4 段三次贝塞尔近似圆，`k = 0.5522847498 * r`）；
  - 相邻两点间当距离 $d > |r_1 - r_0|$ 时生成两圆外公切线围成的变宽四边形（tapered quad）；若大圆吞并小圆则直接补画大圆。
- **逆时针绕向保证**：在 y 轴向下坐标系中，所有圆与外切四边形子路径严格保持统一绕向（与 `StrokeGeometry` 逆时针约定一致）。Canvas 2D 执行 `ctx.fill('nonzero')` 以及 PDF 执行 `f` 非零填充时，重叠区域绕数同号叠加，不会产生镂空伪影。

### 2.3 紧凑路径命令流（WASM ↔ JS 零对象开销）

为避免在 WASM 与 JavaScript 之间序列化大量临时对象，轮廓路径以扁平 `Float64Array`（Rust 侧 `Vec<f64>`）传输，对应 `cross-platform/web/src/wasm/contract.ts` 中的常量协议：

| 操作码 | 常量名 | 后续参数 | 对应 Canvas 2D 调用 | 对应 PDF 算子 |
| :---: | :--- | :--- | :--- | :--- |
| `0.0` | `PATH_CMD_MOVE_TO` | `x, y` | `ctx.moveTo(x, y)` | `x y m` |
| `1.0` | `PATH_CMD_LINE_TO` | `x, y` | `ctx.lineTo(x, y)` | `x y l` |
| `2.0` | `PATH_CMD_CUBIC_TO` | `c1x, c1y, c2x, c2y, x, y` | `ctx.bezierCurveTo(c1x, c1y, c2x, c2y, x, y)` | `c1x c1y c2x c2y x y c` |
| `3.0` | `PATH_CMD_CLOSE` | 无 | `ctx.closePath()` | `h`（批次结束统一 `f`） |

### 2.4 三层 Canvas 2D 渲染策略

前端画布使用上下叠放的三层 `<canvas>`（均按 `devicePixelRatio` 缩放以保证视网膜清晰度）：

1. **静态底画布（Static Layer）**：
   - 按顺序绘制：纯白底色与可选背景网格（点格 / 方格 / 横线，间距 16 / 24 / 32）→ 全部图片（`BoardImage` 始终位于笔迹之下）→ 全部已定形笔迹。
   - **连续同色合批与单笔增量落墨**：严格按 `strokes` 数组顺序，把连续相同 `StrokeColor` 的笔迹命令合并入同一个 `Path2D` / 上下文路径后一次 `fill('nonzero')`（跳过视口外批次），既减少状态切换与填充次数，又 100% 保持跨色叠压的 Z-order；普通抬笔新增一笔时直接增量叠加绘制到静态层，无需全图重绘。
   - 仅在选区/板面变更、视口平移/缩放或背景切换时触发全量重绘。
2. **实时墨迹层（Live Layer，`desynchronized: true`）**：
   - 专用于绘制当前正在书写的单笔实时墨迹（已定形段增量累加 + 未定形 `tail` + 可选 `getPredictedEvents` 预测点），最大化降低手写笔延迟。
3. **交互覆盖层（Overlay Layer）**：
   - 绘制选区强调色与包围盒、单图四角缩放手柄、橡皮擦实时圆环、自由套索/矩形选框、拖动选区/缩放/插入空间预览线、「显示分块」与 `PageAssembler` 装页调试框，以及**自动检查画布标记**（红/黄实线框、合并后的灰色虚线修改框、右下角屏幕固定尺寸「详情」按钮、详情打开时的本块与关联块高亮，以及菜单跳转时的 2 秒强调色淡出闪烁）。
   - 拖动选区、缩放图片或插入空间时仅在覆盖层做变换预览，抬笔后再一次性提交到 `Board` 并注册单次撤销。
4. **画布上方轻量 DOM 叠加层与分屏工作区（`AskLayer` / `NotesLayer` / `ReferencePanel`）**：
   - 局部提问的淡紫匀速流光框（`AskLayer`）、选区操作胶囊与钉在画布上的便签卡片（`NotesLayer`）以独立 DOM 层覆盖在三层 Canvas 之上，通过 CSS 视口变量（`viewportVars.ts`）跟随平移与缩放，平移期间不重绘 Canvas、不触发 React 重渲染；
   - 主工作区支持可调宽分屏架构：左侧（可一键切换右侧，窗口 `< 820px` 自动退化为抽屉）挂载内置只读参考阅读面板（`ReferencePanel`，基于 `pdfjs-dist` 与 `markdown-it` + Rust/WASM MathML），画布主区最小保留 `360px` 书写空间，浮窗定位严格约束于画布工作区边界内。

---

## 3. 手写笔与防误触策略

跨平台 Web 与触屏设备依赖标准 W3C `PointerEvent` 体系，并与桌面鼠标/触控板无缝兼容：

- **高刷新率采样（`getCoalescedEvents`）**：在 `pointermove` 回调中优先消费 `event.getCoalescedEvents()`，捕获 120Hz–240Hz 手写笔（Apple Pencil、Surface Pen、Wacom、S-Pen）在单帧渲染间隙内的全部硬件采样点，避免快速书写出现折线感。
- **低延迟预测（`getPredictedEvents`）**：在支持预测事件的浏览器/系统上，仅将预测点用于实时墨迹层的**临时预览绘制**，**绝不写入 `StrokeSmoother` 的定形输入**，待下一帧真实采样到达后自动覆盖，兼顾低延迟与笔迹真实度。
- **压力归一化**：
  - `pointerType === 'pen'`：使用硬件 `event.pressure`，并限制在 `[0.02, 1]`（若驱动上报 `0` 则回退 `0.5`）。
  - `pointerType === 'touch'`：若设备上报非零压力则取 `min(1, pressure)`，否则回退基准压力 `0.6`。
  - `pointerType === 'mouse'`：使用固定基准压力 `0.6`（与 macOS 原版鼠标行为一致），保证笔宽视觉稳定。
- **压感响应**：归一化之后，`applyPressureFeel` 按用户偏好换算压力：标准为原值，柔和为 `p^0.7`，偏硬为 `p^1.4`，关闭固定为 `0.6`。只换算设备真实上报的压力，上面的固定回退值不变；文稿保存换算后的结果，之后更改偏好不影响已有笔迹。输入偏好只在落笔时读取一次，原始压力保留在当前手势上供丢失采样时回退，不会重复换算。画板与「设置」里的试写区共用同一条管线（`liveInk.ts`）。
- **笔尾橡皮擦与笔侧键（`penButtons.ts`）**：Pointer Events 以 `button` 5 / 2（`buttons` 位 32 / 2）上报，落笔时换成临时工具，抬笔即恢复，不改变工具栏的选择。
- **触摸与手写笔分离（防误触）**：
  - 跟踪活跃指针集合（按 `pointerId` 区分 `pen` 与 `touch`）。
  - **手写笔优先**：手写笔书写期间直接忽略并发的 `touch` 落点（防止手掌误触打断书写）。
  - **防误触（仅笔写）开关**：用户可在工具栏开启「防误触（仅笔写）」，此时单指触摸自动转为**平移画布**而非触发书写/擦除，专供手掌搭在屏幕上使用 Apple Pencil / 触控笔；**双指捏合缩放与双指平移**在任何模式下均可正常工作。在触屏设备上第一次用手写笔书写后自动开启并提供「撤销」，仅限用户从未设置过此开关。
  - CSS 设置 `touch-action: none` 与 `user-select: none`，防止浏览器默认滚动、橡皮筋回弹或长按选字打断书写。

---

## 4. Stage 2 AI 管线与矢量 PDF 架构

Stage 2 将 AI 核心规则、LaTeX 公式渲染与矢量 PDF 生成完整迁移至纯 Rust `sumink-core`，同时服务于 WASM（Web / PWA）与 Tauri v2 原生链路（`export_pdf_native`），并与前端离屏渲染、多后端 AI 路由（OpenAI 兼容 API + ACP / Companion Bridge）及 `AutoChecker` 串行调度器协同工作。

```mermaid
flowchart TD
    subgraph RustCore["sumink-core 核心模块 (WASM & 原生双端共用)"]
        ACCore["auto_check.rs (CheckUnit / WritingTracker / Open & Fixed Pages / Parsers / Prompts)"]
        MathCore["latex_mathml.rs (render_latex_html / latex_to_mathml)"]
        PdfCore["pdf.rs (A4 分块装页 + 矢量路径 + JPEG/PNG 嵌入)"]
    end

    subgraph WebAI["跨平台 AI 与参考资料管线 (web/src/ai)"]
        Settings["AI 配置 (5 模块独立路由 + 多服务连接 + Bridge 配置 + L2 开关)"]
        Offscreen["离屏白底渲染器 (选区双图 / 单块 / L,G 与 Bn 红框页)"]
        RefStore["ReferenceStore & pdfLoader (L0/L1/L2 + pdfjs-dist + toolHarness)"]
        Router["后端路由 (OpenAI HTTP / Tauri IPC / ACP / Companion Bridge)"]
        AskSched["AskManager 并发调度 (最多 3 并发 / 同问串行 / 便签光栅化)"]
        Scheduler["AutoChecker 串行调度器 (开放页滚动 / 固定页转写 / 重建上下文 / 自动重查)"]
        DetailsUI["交互浮窗 (AskPopover / NotesLayer / LatexPreview / AutoCheck 详情 + 忽略)"]
    end

    Settings --> Router
    Offscreen --> Router
    RefStore --> Router
    ACCore --> Scheduler
    AskSched --> Offscreen
    AskSched --> RefStore
    AskSched --> Router
    AskSched --> DetailsUI
    Scheduler --> Offscreen
    Scheduler --> Router
    Scheduler --> DetailsUI
    MathCore --> DetailsUI
    PdfCore --> PdfOut["矢量 PDF 导出 (含前景便签层 + WebKit 双级兜底)"]
```

### 4.1 纯 Rust Stage 2 核心模块（`sumink-core`）

1. **`auto_check.rs`**（精确移植 Swift `AutoCheck`、`AutoCheckPrompts`、`BlockLabeling`、`BlockSegmentation` 与 `Transcription` 清理逻辑）：
   - **单元与身份追踪**：`auto_check_units(blocks)` 提取顶层非纯图块及 `figure` 子块为 `CheckUnit`；`auto_check_status` 判定 `Unchecked` / `Checked { tag }` / `Modified { tag }`；`grown_from` 识别「接着写」扩展或合并。
   - **书写追踪器（`WritingTracker`）**：仅在新笔迹提交时推进，撤销/擦除末笔时通过共享笔画保留当前书写块。
   - **固定页与开放页（`fixed_page_index` / `open_pages` / `is_fixed_page_modified`）**：按共享 ID 数量与覆盖面积 ≥ 50% 归属固定页，剩余整块交由 `PageAssembler` 组成开放页（去掉 `lines` 避免单块被拦腰拆分）。
   - **容错解析与冻结提示词**：`parse_checks`、`parse_page_check`、`parse_transcription`、`strip_block_comments`、`labeling_units`、`parse_block_labels`、`parse_block_segmentation`、`clean_latex`、`clean_markdown`，以及全套与 Swift 逐字一致的冻结提示词与构造器。
2. **`latex_mathml.rs`**（精确移植 Swift `LatexMathML.swift`，零第三方依赖）：
   - `render_latex_html(text)` 将混合中文/英文与 `$...$`、`$$...$$`、`\(...\)`、`\[...\]` 的文本转义并转换为安全 HTML + 原生 `<math>`（MathML）元素。
   - `latex_to_mathml(latex, display)` 完整支持分数、根号、上下标、大型运算符、希腊字母、字体样式、定界符、矩阵与 `cases`/`aligned` 环境。
3. **`pdf.rs`**（纯 Rust 矢量 PDF 1.4 生成器，零 OS 依赖，WASM 与 Tauri 原生共享）：
   - 复用 `InkLayout` + `PageAssembler` 的 `pdf_layout_with_options(board, options)`（A4 纵向默认 `595.28 × 841.89 pt`、`margin = 36`、`minWidth = 720`、`padding = 8`，可选 `overlay_images` 前景便签层），所有常规页共享比例且左对齐，超大单块独立成页自适应缩放。
   - 每页先在 y 轴向下变换中正立绘制该页底层贴图（JPEG 原始字节直通 `/DCTDecode` 零重压缩；PNG 用纯 Rust `png` + `flate2` 输出 `/FlateDecode` RGB 与可选 `/SMask` Alpha），再按连续同色合批将 `StrokeGeometry` 逆时针命令流写成原生矢量路径 `m`/`l`/`c`/`h`/`f`（非零填充，在 `alpha < 255` 时输出 `/ExtGState`），最后先 `Q` 恢复原始不透明度再绘制 `overlay_images` 前景便签层（由前端 `noteRasterizer.ts` 按 SVG `<foreignObject>` 主路径 + Canvas 2D 双级兜底临时光栅化）。

### 4.2 离屏 AI 渲染、多后端路由、局部提问与参考资料管线

- **离屏纯白底渲染**：选区转 LaTeX、局部提问（精准真彩选区图 + 淡紫虚线框周边语境双图）、全局转换、分块识别与自动检查均在离屏 Canvas 上按纯白底（绝不含屏幕背景网格）渲染切片 PNG。
- **五模块独立混合路由**：五个模块（`ask`、`formula`、`document`、`segmentation`、`check`）可同时混用任意多个 OpenAI 兼容 API 与本地 ACP Agent（经 Tauri 原生 IPC 或 Companion Bridge）；所有后端共用统一的单次发送与多轮对话抽象（`PromptPart[]` = `{ type: "text" } | { type: "png", dataBase64 }`）。
- **`AskManager` 与 `ReferenceStore` / `toolHarness`**：`AskManager` 与单任务 `job` 解耦，支持最多 3 个局部提问并发、同一提问内追问严格串行及 `documentEpoch` 隔离；`ReferenceStore` 实现 L0（确定性目录地图）、L1（活跃视图/关键词聚焦证据）与 L2（OpenAI 5 只读工具循环 / 桌面 ACP 沙箱）渐进暴露，并维护本机零信任授权注册表（`sumink.references.authorized`）与 IndexedDB `sumink` v3（`documents` / `references` / `pdfRenders`）缓存。
- **`AutoChecker` 串行队列调度**：同一时刻只发一个请求，支持开放页翻页转写固定、对话丢失自动重建、多路径重查（`checkLatest` / `recheckModified` / `checkUnchecked` / `recheckAll` / `layoutDidChange`）、可选 `autoRecheck`、原生 MathML 详情弹窗（「忽略」与「对此块提问」联动）及参考资料防误报对照。

---

## 5. Stage 3 完整六端原生与桥接架构

Stage 3 引入两个新的纯 Rust crate（`sumink-acp`、`sumink-bridge`）与 Tauri v2 桌面/移动端壳层（`cross-platform/apps/tauri`），实现所有平台之间的协议统一（DTO 定义冻结在 [STAGE3_CONTRACT.md](../contracts/STAGE3_CONTRACT.md)）。

```mermaid
flowchart LR
    subgraph Clients["六端客户端"]
        WebPWA["Web / PWA (桌面与平板浏览器)"]
        MobileApp["iPadOS / Android (PWA 或 Tauri v2 Mobile)"]
        DesktopApp["Tauri v2 桌面端 (macOS / Windows / Linux)"]
    end

    subgraph CloudAI["通用 HTTP 后端 (全端直连或经桥接免 CORS)"]
        OpenAI["OpenAI 兼容 API (/chat/completions, /models)"]
    end

    subgraph LocalEngine["桌面端原生引擎与桥接 (Stage 3 已完成)"]
        Keychain["系统钥匙串 (Keychain / Credential Manager / Secret Service)"]
        TauriIPC["Tauri 原生 IPC (sumink-core PDF / 文件 / 菜单 / HTTP)"]
        Bridge["sumink-bridge (REST + 64-hex Bearer Token + /v1/openai/proxy)"]
        DirectACP["sumink-acp (stdio JSON-RPC 进程池 + $TMPDIR/Sumink-ACP 只读沙箱)"]
    end

    WebPWA --> OpenAI
    MobileApp --> OpenAI
    DesktopApp --> TauriIPC
    TauriIPC --> OpenAI
    TauriIPC --> Keychain
    TauriIPC --> DirectACP
    TauriIPC --> Bridge

    WebPWA -. "本机或局域网 Bearer 配对" .-> Bridge
    MobileApp -. "局域网 Bearer 配对" .-> Bridge
    Bridge --> DirectACP
    Bridge -. "可选免 CORS 转发" .-> OpenAI
```

### 5.1 纯 Rust 通用 ACP 客户端（`cross-platform/crates/sumink-acp`）

- **协议与生命周期**：基于 `stdin`/`stdout` 逐行 JSON-RPC 2.0，完整实现 `initialize`、`authenticate`（遇到 `-32000` 自动尝试首个认证方式并重试）、`session/new`、`session/set_config_option`（兼容 `model` 与多厂商思考档位字段 `thought_level` / `reasoning_effort` / `effort` / `thinking_level`）、`session/prompt` 与多轮会话管理。
- **内置预设与 PATH 补全**：提供 `acp.antigravity`（`agy acp`）、`acp.claude-code`（优先 `claude-agent-acp`/`claude-code-acp`，回退 `npx -y @agentclientprotocol/claude-agent-acp`）、`acp.codex`（优先 `codex-acp`，回退 `npx -y @agentclientprotocol/codex-acp`），并标记 `isNpx` 供前端避免静默拉起下载；自动补齐桌面 GUI 启动时缺失的 `~/.local/bin`、`/opt/homebrew/bin` 等搜索路径。
- **进程池与每会话只读沙箱白名单**：按 `(Target, Option<PathBuf>)` 池化复用子进程（支持 `acp_prune` 与 `acp_shutdown`；清理某文稿的沙箱时一并停掉绑定它的子进程）；`initialize` 始终声明无文件读写/终端能力。默认无 `sandboxDir` 时会话 `cwd` 位于 `$TMPDIR/Sumink-ACP` 且 `session/request_permission` 一律拒绝；桌面端显式传入经规范化校验位于 `$TMPDIR/Sumink-ACP/docs/` 下的只读副本目录时，仅对 `read`/`search`/`glob`/`grep` 且目标路径严格位于该沙箱内的权限请求返回 `allow_once`；`promptCapabilities.image == false` 时显式拒绝图片请求。

### 5.2 Local Companion Bridge（`cross-platform/crates/sumink-bridge`）

- **双运行形态**：既可作为库嵌入 Tauri 桌面端（在「设置 → 服务连接」中通过 `bridge_start` / `bridge_stop` / `bridge_status` 启停），也可作为独立 CLI 运行（`cargo run -p sumink-bridge [-- --lan]`）。
- **安全与鉴权模型**：
  - 默认绑定 `127.0.0.1:18420`，仅显式启用 `--lan` 时监听 `0.0.0.0:<port>`；
  - 默认生成 32 字节（64 位十六进制）高熵 Bearer Token，除 `GET /health` 外全部 `/v1/*` 接口强制执行**恒定时间（constant-time）Token 比对**，未授权返回 `401 { "error": "unauthorized" }`；
  - 统一返回 CORS 响应头并支持 `OPTIONS` 204 预检；
  - `POST /v1/acp/send` 与 `POST /v1/acp/conversations` 服务端强制剥离 `sandboxDir`，远程 ACP 自动降级为内联 L0/L1 证据；
  - `POST /v1/openai/proxy` 采用 HTTP `200` 状态信封（`{ status, contentType, body }`）回传上游响应，避免上游 `401` 与 Bridge 鉴权失败混淆。

### 5.3 Tauri v2 桌面端与移动端统一壳层（`cross-platform/apps/tauri`）

- **桌面/移动双入口**：`src-tauri` 使用 `#[cfg_attr(mobile, tauri::mobile_entry_point)]` 统一桌面与移动端构建，并通过 `platform_info` 返回 `{ platform, isMobile, supportsAcp, supportsKeychain, supportsBridgeServer }`，让前端按平台能力动态适配。
- **原生链接与桌面集成**：
  - 原生直接链接 `sumink-core::pdf`（`export_pdf_native`，支持 `overlayImages` 前景便签层）生成 A4 矢量 PDF 并通过系统文件对话框（`file_save_bytes`）保存；
  - 原生文件系统、`.sumink` / `.inkboard` 文件关联、基于参考新建（`create_board_file` / `suggest_board_name`）及全局转换同目录 `.md` 直写（`file_save_sibling_markdown`）；
  - 参考资料安全扫描、原始字节读取、相对路径解析、ACP 只读沙箱构建/清理（`references.rs`）以及原生拖放图片读取（`read_image_bytes`）；
  - 系统原生菜单栏通过 `sumink://menu-action`（19 项 `MenuAction`）与 `menu_set_enabled` 双向同步前端状态；
  - 系统钥匙串（`keychain_get` / `keychain_set` / `keychain_delete`）安全管理 API Key，搭配原生 `openai_http_request` 彻底免除 CORS。
- **移动端适配流程**：iPadOS / Android 既可通过 PWA 零安装使用（支持 Apple Pencil / S-Pen 压感、防误触、IndexedDB v3 离线文档与参考缓存、Web Share API 原生分享），也可通过 `cargo tauri ios` / `cargo tauri android` 打包为原生 App，并统一经 **Local Companion Bridge** 复用桌面端 ACP Agent。

### 5.4 六端能力矩阵（Stage 3 已全部落地）

| 能力维度 | Web / PWA | Tauri v2 桌面端（macOS / Win / Linux） | iPadOS / Android（PWA / Tauri Mobile） |
| :--- | :--- | :--- | :--- |
| **矢量手写与 `.sumink` / `.inkboard` v2** | ✅ `sumink-wasm` + 三层 Canvas 2D + `asks`/`notes`/`context` | ✅ 同款引擎 + 原生文件双击关联与原生拖放 | ✅ 压感 + 防误触 + 云盘/系统文件互通 |
| **OpenAI 兼容 API（五模块 + L2 工具循环）** | ✅ 直连 / 可选 CORS 代理 / 经 Bridge 免 CORS | ✅ Rust 原生 `openai_http_request` 免 CORS | ✅ 直连 / Tauri 原生 / 经 Bridge 免 CORS |
| **本地 ACP Agent**（Antigravity / Claude / Codex / 自定义） | ✅ 经 **Local Companion Bridge** 调用（参考资料降级 L0/L1） | ✅ `sumink-acp` 原生子进程池 + 每会话只读沙箱白名单 | ✅ 经 **Local Companion Bridge** 局域网调用（L0/L1） |
| **参考资料面板与缓存** | ✅ 左侧分屏（`pdfjs-dist` + `markdown-it`）+ IndexedDB v3 缓存 | ✅ 左侧分屏 + 原生路径/零信任授权/目录刷新 | ✅ 窄屏抽屉阅读 + IndexedDB v3 缓存 |
| **API Key 安全存储** | 当前浏览器本地存储（界面明示边界） | ✅ 系统钥匙串（Keychain / Credential Manager / Secret Service） | 浏览器本地存储 / 平台安全存储 |
| **文档与导出（PNG / 矢量 PDF / `.md`）** | ✅ WASM 离线 PDF（含便签前景层）+ 浏览器下载 | ✅ 原生 Rust `export_pdf_native` + 同目录 `.md` 落盘 + 原生菜单 | ✅ 离线矢量 PDF（含 WebKit 便签兜底）+ Web Share 原生分享 |

---

## 6. Golden 回归测试与多端自动化验证方法论

为确保 Rust `sumink-core` 在几何、排版、持久化、自动检查状态机、公式渲染与 PDF 布局上与参考核心达到**确定性等价**，并保障 Stage 3 ACP 与 Bridge 协议零漂移，跨平台工程建立了三层回归门禁：

1. **Golden 基线夹具（`cross-platform/golden/`）**：由早期 Swift 原型提取的三份冻结 Golden JSON 夹具：
   - **`core-vectors-golden.json`**：`StrokeSmoother` 输出点列、`StrokeGeometry.radius` 压力曲线、包围盒及路径命令流统计特征，`InkOps` 全部纯编辑算子，以及 `.sumink`/`.inkboard` v1/v2 规范化编解码与往返一致性；
   - **`real-samples-golden.json`**：`InkLayout.analyze`（含 `useGroups: false/true`）与 `PageAssembler.pages`，直接覆盖根目录 `test/` 下的全部 **5 份真实手写样本**；
   - **`stage2-vectors-golden.json`**：覆盖 `auto_check.rs`、`latex_mathml.rs` 与 `pdf.rs` 的全部核心状态判定、解析、MathML 结构与 A4 分页缩放结果。
2. **浮点容差与精确断言**：几何坐标采用显式容差（`1e-4`–`1e-6`），离散结构（分块数量、块类型、行数、笔画 ID 集合、阅读顺序、页切分结果、自动检查状态、MathML 结构与 JSON 键排序）采用**零误差精确断言**。
3. **持续回归门禁**：
   - **Rust Workspace（`cargo test --workspace --exclude sumink-wasm`）**：覆盖 `sumink-core`（含 Stage 0 & Stage 2 Golden）、`sumink-acp`（离线 Mock Agent 协议/会话/认证/权限拒绝测试）、`sumink-bridge`（Bearer Token 恒定时间鉴权、CORS、ACP 路由与 OpenAI 代理端到端测试）与 `sumink-desktop`；
   - **Web / 前端（`npm run typecheck && npm test`）**：覆盖严格 TypeScript 校验、Mock HTTP AI 测试、Companion Bridge 客户端测试、AutoChecker 调度测试与真实 WASM Golden 回归。
