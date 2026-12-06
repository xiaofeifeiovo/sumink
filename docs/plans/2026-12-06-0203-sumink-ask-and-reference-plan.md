# Sumink 局部提问与参考资料上下文改进计划书

| 项目 | 说明 |
| --- | --- |
| 日期时间 | 2026-12-06 02:03 |
| 状态 | 待确认（未动代码） |
| 适用范围 | 六端统一覆盖：macOS / Windows / Linux / iPadOS / Android / Web PWA |
| 依据来源 | 用户已锁定的 18 项产品偏好 + Claude Opus 5.5 / GPT 6.2 Astra / Gemini 4 Neon 三方复盘审计 |
| 设计原则 | 手写体验主导、以画布分块/选区为交互单元、零打断低延迟书写流、向后兼容 `.sumink` v2 与 `.inkboard` |

---

## 第一章：复盘审计——发现的隐藏矛盾、技术陷阱与模糊点

开工前，针对现有代码架构（Rust 核心、WASM 桥接、三层 Canvas、Tauri 壳层、ACP 与 Bridge）进行了三方交叉审计，共识别出 **10 项关键隐患**。以下按优先级逐项给出**问题根因、潜在影响与本计划采取的明确规则**，作为全部开发的硬约束。

### 1. `[P0]` 分屏后的坐标错位与落笔偏移

- **发现的问题**：
  1. [AutoCheckPopover.tsx](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/AutoCheckPopover.tsx) 通过 `store.canvasToScreen` 计算画布容器内坐标，但 `.popover-anchor` 与 [Popover.tsx](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/Popover.tsx) 均采用 `position: fixed`（基于整个窗口视口）且以 `window.innerWidth` 做边界夹取；一旦左侧参考面板展开，所有弹窗锚点都会向左偏移一个面板宽度。
  2. [CanvasStage.tsx](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/canvas/CanvasStage.tsx) 仅在 `ResizeObserver`（尺寸变化）和 `window.resize` 时调用 `input.measure()` 刷新 [input.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/canvas/input.ts) 缓存的 `this.rect`。当参考面板执行**左右互换**时，画布容器的宽高不变，但 `this.rect.left` 发生突变，`ResizeObserver` 不会触发，导致之后所有落笔与命中坐标整体偏移。
- **影响**：分屏后弹窗漂移、遮盖参考面板，左右切换分屏后手写笔迹严重偏离笔尖。
- **本计划采取的明确规则**：
  - 根布局改用 `.app-shell` Flex 分屏容器（参考面板 + 拖拽分隔条 + `.canvas-workspace` 相对定位工作区）。
  - 将 `AskLayer`、便签层（`NotesLayer`）、`.popover-anchor` 与顶部悬浮栏 `.chrome--top` 全部收入 `.canvas-workspace` 内，统一以画布容器相对坐标定位。
  - 参考面板展开、收起、拖拽调宽、左右切换时，均显式通知并调用 `input.measure()` 与 `Popover` 重定位。
  - [Popover.tsx](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/Popover.tsx) 新增可选 `bounds` 容器引用；画布侧弹窗以 `.canvas-workspace` 的 `getBoundingClientRect()` 夹取边界，**绝不遮盖左侧/右侧参考面板**。

### 2. `[P0]` `.sumink` 持久化丢字段与版本号取舍

- **发现的问题**：[store.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/crates/sumink-core/src/store.rs)、[sumink-wasm/src/lib.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/crates/sumink-wasm/src/lib.rs)、[fallback/store.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/wasm/fallback/store.ts) 以及原生 PDF 导出链路仅认识既有固定字段（`strokes`、`images`、`labels`、`groups`、`autoCheck`），保存或往返编解码时会直接丢弃新增扩展数据。
- **影响**：局部问答、钉选便签与挂载的参考资料关系在保存重开后静默丢失；若贸然将 `version` 升至 `3`，则会破坏全部既有的 Golden 断言（[golden_tests.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/crates/sumink-core/tests/golden_tests.rs)、[suminkJson.test.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/wasm/suminkJson.test.ts)）及旧版兼容性。
- **本计划采取的明确规则**：
  - 文件格式**保持 `version: 2`**，在顶层新增三个可选字段：`asks`、`notes`、`context`，同步贯通 Rust 核心、WASM 契约 [contract.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/wasm/contract.ts)、JS fallback 与前端持久化。
  - 严格执行**空字段省略序列化**（`skip_serializing_if`）：未产生新字段的旧文档往返编解码保持**字节级一致**，全部 5 份 `.inkboard` 与 Golden 回归零改动通过。
  - 在 [sumink-format-v2.md](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/docs/sumink-format-v2.md) 中明确记录兼容性边界：**旧版 Sumink 可正常打开含扩展字段的新文件并阅读全部笔迹与图片，但若在旧版中重新保存，将丢弃 `asks` / `notes` / `context` 扩展字段**。

### 3. `[P0/P1]` 便签离屏转 PNG 嵌入 PDF（WebKit 陷阱 + 绘制顺序 + 纯便签板）

- **发现的问题**：
  1. macOS（Tauri `WKWebView`）与 iPadOS 均运行于 WebKit 内核，SVG `<foreignObject>` 内嵌原生 MathML 绘制到 Canvas 时存在 taint（污染画布导致 `toBlob` 抛出 `SecurityError`）、外部字体丢失或盒模型测量不稳风险。
  2. 现有 [pdf.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/crates/sumink-core/src/pdf.rs) 与 [exportPng.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/canvas/exportPng.ts) 均采用「先绘图片、后绘笔迹」顺序，且通过 [board.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/model/board.ts) 的 `isBoardEmpty`（仅检查 `strokes` 与 `images`）判定空画板。若画板上仅有钉选便签，或便签与旧笔迹存在局部重叠，会出现「无法导出」或「墨迹穿透便签卡片」的问题。
- **影响**：在核心目标平台 macOS / iPadOS 上 PDF 导出可能直接报错崩溃，或导出结果卡片错乱、墨迹压字。
- **本计划采取的明确规则**：
  - **纯源码存储**：便签在文档中只存文本与 LaTeX 源码，绝不存 DOM 或渲染缓存图。
  - **临时导出快照**：导出 PDF 时，前端在内存中把每张便签栅格化为 2x/3x 高清 PNG，注入**临时导出快照**传给 Rust/WASM（绝不写回原文档 `images`），导出完成立即释放。
  - **WebKit 双级兜底**：
    - 主路径：使用完全内联样式 + 系统字体栈的 SVG `<foreignObject>`（含原生 MathML）绘制至离屏 Canvas，并以 `try/catch` 校验 `toBlob` 是否可用；
    - 降级路径：若检测到 taint 或栅格化失败，自动无缝降级为纯 Canvas 2D 卡片排版（完整绘出圆角底板、标题、自动换行正文，公式以等宽 LaTeX 文本渲染），并弹一次性轻提示告知用户。
  - **折叠态、空板与层级约定**：
    - 折叠态便签仅导出卡片标题与首行摘要；
    - 纯便签画板（无笔迹、无普通图片但有便签）**允许导出** PDF 与 PNG；
    - 矢量 PDF 导出时，便签作为独立覆盖层参与分页排版，且**绘制在普通图片与笔迹之上**（`pdf.rs` 增加可选前景覆盖图列表或 `layer: 'overlay'` 标记），避免墨迹穿透卡片底色；默认放置位置优先排布在原墨迹右侧空白/页边；
    - **PNG 导出明确边界**：整板导出包含全部便签（同样绘于笔迹之上）；**选区导出默认不含便签**（除非该便签被用户明确纳入选区）。

### 4. `[P1]` 局部擦除后 `stale` 边框的几何退化与撤销恢复

- **发现的问题**：[ops.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/crates/sumink-core/src/ops.rs) 的局部擦除在切分笔画时会为留存残段生成全新 UUID。若问答边框仅按仍然存活的 `strokeIds` 动态算包围盒，擦掉半个公式后紫框会退化成歪斜残缺的半块；而用户立即按 `⌘Z` 撤销时，若已把记录永久标死则无法自然恢复。
- **影响**：局部擦除后视觉破碎，且撤销体验不连贯。
- **本计划采取的明确规则**：
  - 每条 `AskRecord` 持久化原始 `strokeIds`、`imageIds` 以及最后一次完整有效时的 `lastCompleteBounds`。
  - **全在（Fresh）**：全部原 ID 均存在于当前画板时，边框随平移、插入/删除空间实时重算，并同步刷新 `lastCompleteBounds`。
  - **部分缺失（Stale）**：缺失任意一个原 ID 时，状态切为 `stale`（淡灰虚线边框 + 右下角「重新提问」入口），几何位置**冻结在 `lastCompleteBounds`**，绝不缩水为残缺半块。
  - **全部消失（Orphaned）**：全部原 ID 均不在画板时，隐藏画布边框，问答完整保留于 AI 菜单「问答记录」中供回看。
  - **撤销无损恢复**：由于原始 `strokeIds/imageIds` 未被覆盖，一旦用户通过 `⌘Z` 撤销擦除或删除恢复了全部原 ID，系统自动解除 `stale` 状态并恢复实时几何跟随。

### 5. `[P1]` 回答弹窗「外部点击自动关闭」与「追问中途关窗」的交互矛盾

- **发现的问题**：现有 [Popover.tsx](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/Popover.tsx) 监听全局 `pointerdown`（捕获阶段），点击弹窗外部即立刻关闭。若 `AskPopover` 直接沿用该行为，用户刚想边看 AI 解答边在白板上落笔抄写公式，笔尖一碰屏幕弹窗就消失；此外，若关闭弹窗就粗暴中止正在生成的追问请求，会白白浪费 Token 且打断心流。
- **影响**：最核心的「边看解析、边手写推导」场景无法成立，且容易意外中断长思考模型回复。
- **本计划采取的明确规则**：
  - `AskPopover` 改造为**非外部点击关闭的轻量浮窗**（[Popover.tsx](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/Popover.tsx) 增加 `dismissOnOutsideClick?: boolean`，`AskPopover` 传 `false`）：仅点击右上角 `×` 或按 `Esc` 关闭，允许用户直接落笔书写、平移缩放画布。
  - **后台续航与未读提醒**：追问进行中关闭弹窗**绝不中止请求**，请求在后台继续完成；回复抵达时，在画布对应淡紫框右下角亮起未读提示点，点击紫框或气泡即可查看新回复。
  - **串行与代际隔离**：同一条提问内的追问严格串行排队（防乱序并发）；每笔请求绑定 `documentEpoch + askId + turnIndex` 三元组，切换文档或关闭画板时自动丢弃迟到回包，绝不污染新文档状态。

### 6. `[P1]` 左侧面板 MD/TXT 公式渲染与安全防 XSS

- **发现的问题**：现有 `engine.renderLatexHtml` 仅做纯文本转义与 LaTeX → MathML 转换，不具备 Markdown 标题、列表、代码块、表格排版能力；且用户挂载的外部 `.md` 文档可能包含原始 HTML / `<script>` 标签，或代码块、货币金额中的 `$` 符号导致公式误匹配。
- **影响**：学术笔记或讲义 Markdown 排版错乱、代码块内 `$` 被误拆，甚至引发 WebView XSS 安全风险。
- **本计划采取的明确规则**：
  - 引入轻量的 `markdown-it`，严格设置 **`html: false`** 彻底禁用原始 HTML 注入；所有外部链接附加安全属性并通过受控方式打开。
  - 编写自定义内联/块级数学插件，将定界符匹配规则（`$…$`、`$$…$$`、`\(...\)`、`\[...\]`，正确处理 `\$` 转义）**排在行内代码与围栏代码块规则之后**，确保代码块内容原样保留；识别出的数学表达式统一交由现有 `engine.renderLatexHtml` / `latexToMathMl`（零依赖原生 MathML）渲染，保证离线可用且与问答弹窗视觉一致。
  - **TXT 文件**：不走 Markdown 语法解析，仅保留换行、等宽/正文排版，并对其中的数学公式定界符走同一套 MathML 渲染管线。
  - **PDF 文件**：引入 `pdfjs-dist` 并按需懒加载（未打开 PDF 时零首屏开销）；Worker 与 CMap/标准字体资源**本地打包进构建产物**，零外部 CDN 依赖；同步将 [sw.js](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/public/sw.js) 的缓存版本从 `sumink-shell-v1` 升级为 **`sumink-shell-v2`**。

### 7. `[P1]` 渐进式上下文预算、文件夹动态快照与 AutoCheck 多轮会话防膨胀

- **发现的问题**：
  1. 若在用户挂载整个文件夹时自动调用 LLM 逐篇总结，会产生高昂且不可控的 Token 费用和等待延迟。
  2. 现有 [autoChecker.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ai/autoChecker.ts) 在开放页内复用同一个多轮 `ModelConversation`，若每次翻阅左侧 PDF 都把新页高分辨率截图塞入对话历史，几轮后 OpenAI 兼容接口的上下文就会因历史图像累积而爆仓或触发 400。
  3. 文件夹内文件可能随时增删修改，需要可控的快照与容量上限。
- **影响**：成本失控、AutoCheck 长时间书写后频繁超上下文报错、大文件夹导致内存或磁盘爆满。
- **本计划采取的明确规则**：
  - **L0（100% 本地确定性提取）**：挂载文档后仅由本地解析器生成清单（文件名、`refId`、页数/字数）与结构目录（PDF Outline / MD 标题树 / TXT 分段预览），**绝不自动调用 LLM 总结**。短文直注严格限制为：**整个挂载集合仅有 1 份文本文件（MD/TXT）且总字数 `< 4000` 字**时，才将其正文直接并入 L0 上下文。
  - **L1（聚焦证据直注，防多轮膨胀）**：
    - **局部提问**：实时附加当前左侧参考面板正在浏览的 PDF 页高清截图（或 MD/TXT 当前视口周边段落）；若面板已收起，则按选区附近关键词、定理/公式号做本地轻量粗匹配并择优附带至多 1–2 段/页。
    - **自动检查（AutoCheck）**：仅在**每个开放页会话首次建立时**固定一次 L1 参考页快照；会话期间用户在左侧自由翻页**不再重复往该会话塞图**，彻底杜绝历史图像膨胀。
  - **L2（统一按需检索开关）**：
    - 单一设置开关同时统领两套底层实现：**API 侧**（内置只读 TypeScript 5 工具调用循环）与 **桌面 ACP 侧**（每文档隔离只读沙箱）。
    - **默认策略**：**局部提问默认开启**；**自动检查与全局转换默认关闭**（避免高频自动任务或大文档转换出现不可控工具循环）。
    - **API 侧硬性预算**：单次请求最多 **3 轮**工具调用、累计最多返回 **4 张**参考页图像（含失败重试）；5 个只读工具**仅接受清单内的 `refId`**，绝不接受任意路径。
    - **撤权即时生效**：用户在设置中关闭 L2 开关时，**立即关闭当前已授权的 ACP 会话**并丢弃沙箱访问权，防止旧会话残留权限继续读盘。
  - **文件夹原子快照与硬限额**：
    - 仅在挂载、重开文档或用户显式点击「刷新」时扫描文件夹，按相对路径 + SHA-256 原子替换快照；在途 AI 请求始终锁定发起时的旧快照，避免中途读到半成品。
    - 安全硬限额：**跳过所有符号链接（防越界逃逸）、最大目录深度 3、最多 40 个文件、单文件 ≤ 50 MB、单文档沙箱总大小 ≤ 150 MB**；超限时明确提示已截断或跳过的文件清单。

### 8. `[P1]` ACP 沙箱真实边界与 Companion Bridge 跨端降级

- **发现的问题**：现有 [agent.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/crates/sumink-acp/src/agent.rs) 仅将子进程 `cwd` 指向 `$TMPDIR/Sumink-ACP` 并声明 `fs: false, terminal: false`，无法从 OS 内核层面阻止具备自带工具的外部 Agent 子进程尝试读取磁盘；此外，iPad/Web 经 Local Companion Bridge 连接桌面 ACP 时，移动端或 `.sumink` 中记录的本机文件路径对桌面端而言并不存在，甚至可能被恶意 `.sumink` 文件伪造指向桌面敏感路径（如 `~/.ssh`）。
- **影响**：存在越权读盘与路径注入安全隐患；跨端通过 Bridge 调用 ACP 时若直接传路径必然失败。
- **本计划采取的明确规则**：
  - **桌面 ACP 隔离沙箱**：为每个开启 L2 的文档创建独立只读副本目录 `$TMPDIR/Sumink-ACP/docs/<doc-hash>/ref/`（仅复制通过快照校验与限额的参考文件，写入清单 `manifest.json`）；在 ACP 权限回调中实施**会话级只读路径白名单**——仅以 `allow_once` 放行落在当前 `sandboxDir` 内的 `read` / `search` 请求，一切写操作、删除与终端执行 **100% 拒绝**；会话关闭、文档切换或应用退出时自动清理临时沙箱目录。
  - **Bridge 远程降级与零信任路径**：Web / iPadOS / Android 经 Companion Bridge 远程调用桌面 ACP 时，**默认降级至 L0 / L1 本地证据直注**（前端在本地完成 PDF 裁页与文本检索后打包为标准 `PromptPart` 发送）。**严禁将 `.sumink` 文件中自报的绝对路径直接视为本机已授权路径**——打开他人分享的 `.sumink` 时，若记录的路径不存在或未由当前用户在当前设备显式授权，绝不自动向 ACP 暴露该路径。

### 9. `[P1]` 快捷键、跨端差异与移除独立「转 LaTeX」入口的边界

- **发现的问题**：
  1. Web 浏览器保留了 `⌘N` / `⇧⌘N`（新建窗口/无痕窗口），网页前端无法拦截；
  2. 现有快捷键已占用 `⇧⌘K`（立即检查最新块），新增 `⌘K` 若不显式判断 `!e.shiftKey` 会与其冲突；
  3. macOS 原生菜单 [menu.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/apps/tauri/src-tauri/src/menu.rs) 为 `formula` 绑定了 `CmdOrCtrl+Shift+L`（`⇧⌘L`），且 [AiMenu.tsx](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/AiMenu.tsx) 存在旧的独立「局部转换」拉框模式 `capturingFormula`；
  4. 全仓中文文案及契约测试中共有 15 处使用了「忽视」，与新设计的「忽略」措辞不统一。
- **影响**：快捷键打架、Web 端误触新开浏览器窗、存在两套割裂的公式转 LaTeX 入口、UI 术语不一致。
- **本计划采取的明确规则**：
  - **平台快捷键分流**：`⌘N`（新建空白笔记）与 `⇧⌘N`（基于参考资料新建…）在 Tauri 桌面端由原生菜单 + 键盘绑定生效；Web / PWA 端不强行对抗浏览器保留快捷键，统一通过左上角文档菜单进入（快捷键说明弹窗按平台准确标注）。
  - **无冲突按键绑定**：`⌘K` 严格判定 `(e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey`，与现有 `⇧⌘K` 完全隔离；文本输入框聚焦时 `Q` 键不触发画布提问。
  - **移除旧拉框模式**：彻底删除 [AiMenu.tsx](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/AiMenu.tsx) 中独立的「局部转换（公式 → LaTeX）」菜单项及旧 `capturingFormula` 专用拉框交互；保留 `⇧⌘L` 快捷键直接作用于**当前选区**（macOS 原生菜单项去留见第五章微调项 4）。
  - **无选区引导**：无选区时按下 `Q`、`⌘K` 或 `⇧⌘L`，自动切换至套索工具并弹出轻提示 Toast（如「请先圈选要提问的内容」/「请先圈选要转换的公式」）。
  - **异步防串味与文案统一**：切换文档时立即丢弃迟到的 LaTeX 预览回包；全仓 15 处「忽视」连同 [copy.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/copy.ts)、[copyTypes.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/copyTypes.ts) 及对应单测一次性统一替换为「忽略」。

### 10. `[P2]` 桌面端拖放拿文件路径（Tauri 原生拖放 vs HTML5 拖放）

- **发现的问题**：HTML5 `DataTransfer` 出于浏览器安全沙箱限制无法获取本机真实绝对路径；且 Tauri v2 默认 `dragDropEnabled: true` 会在部分平台（尤其是 Windows WebView2）拦截原生拖放事件，导致前端 HTML5 `onDrop` 收不到文件或丢失路径信息。
- **影响**：桌面端拖拽 PDF/MD/TXT 挂载参考资料时无法保存真实路径关联，或导致 Windows 拖放失效。
- **本计划采取的明确规则**：
  - **双通道统一抽象**：Tauri 桌面端统一监听原生拖放事件（`onDragDropEvent` 获取真实文件路径列表与落点坐标），Web / PWA 端继续使用 HTML5 拖放读取 `File` 字节（通过 IndexedDB 缓存关联文件）。
  - **按落点与类型智能分发**：
    - 拖放到**左上角文档胶囊**或**参考面板区域**：挂载 PDF / TXT / MD（或文件夹，仅桌面端）为当前文档参考资料；
    - 拖放到**画布区域**：`.sumink` / `.inkboard` 执行打开文档、图片文件执行插入画布、**PDF / TXT / MD 也友好识别为挂载参考资料**并弹出 Toast 反馈；
    - **混合拖入**：按文件类型拆分并行处理（例如同时拖入一张图和一份 PDF：图片插入落点，PDF 自动挂载到参考资料）。

---

## 第二章：已确认的最终产品规格（功能设计全貌）

本章完整固化经用户确认的 18 项产品偏好，分为六大子系统描述最终用户可见的交互与视觉行为。

### 2.1 选区操作胶囊与公式转 LaTeX 改造

1. **悬浮选区胶囊**：当用户使用套索/框选选中任意笔迹或图片（且未处于拖动中），在选区包围盒**右下角外侧下方右对齐**（避开选区内移动区与单图右下角缩放手柄；近底边时自动翻至右上角上方）浮现轻量胶囊：
   ```text
   [ ✦ 提问  |  Σ 转 LaTeX  |  🗑 ]
   ```
   - 选区包含图片或笔迹均可触发 `✦ 提问`；`Σ 转 LaTeX` 聚焦手写公式/文字转写；`🗑` 执行删除（入撤销栈）。
   - 开始落笔书写、拖动选区或清空选区时胶囊立即淡出，不抢焦点、不阻断书写。
2. **移除独立「局部转换」入口**：从 [AiMenu.tsx](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/AiMenu.tsx) 移除旧的独立「局部转换」菜单项，并清理全仓 `capturingFormula` 专用拉框状态机。保留 `⇧⌘L` 快捷键直接触发当前选区的「转 LaTeX」（无选区时自动切套索并轻提示）。
3. **精准裁切与 MathML 预览小气泡**：
   - 使用 [board.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/model/board.ts) 的 `subsetBoard(board, selection)` 仅渲染被选中的笔迹与图片（彻底避免旧矩形框选误带入周围无关笔迹）。
   - 返回结果后，在选区旁弹出轻量预览气泡：顶部通过 `engine.renderLatexHtml` 实时渲染为**原生 MathML 预览**，下方展示可编辑/可选中的 LaTeX 源码，提供三个一键复制按钮：**复制原文**、**复制行内 `$…$`**、**复制块级 `$$…$$`**，复制后自动轻提示并可随时关闭。

### 2.2 局部提问全生命周期

1. **发起提问**：
   - 入口：选区胶囊 `✦ 提问`、快捷键 `Q` 或 `⌘K`（无选区时切套索 + Toast）、或点击 [AutoCheckPopover.tsx](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/AutoCheckPopover.tsx) 底部的「对此块提问」（自动选中该检查块并带入上下文）。
   - **轻量提问框**：紧贴选区锚定，包含单行/自适应多行输入框（原生支持 Apple Pencil **Scribble 随手写**与系统语音听写）以及 **4 个已确认的点击即发快捷芯片**：`解释这一步`、`检查推导`、`继续往下推`、`只给提示`。
   - **留空直发与手写 `?` 优先**：输入框留空直接按回车或点发送即可提交；Prompt 明确指示模型**优先识别并直接回答选区内手写的 `?`、问句或红色/批注字迹**，若无显式问题则自动对该选区做关键概念解释与推导核验。
2. **等待态与画布视觉标识（`AskLayer`）**：
   - 提问发出后即刻关闭提问输入框、释放画布，用户可继续在别处书写或并发发起第 2、第 3 个提问（支持最多 2–3 条并发）。
   - 在 `.canvas-workspace` 内新增独立 DOM 图层 `AskLayer`，随画布平移缩放同步定位。每条活跃问答以**淡紫色圆角边框**标出对应选区：
     - **生成中**：内联 SVG 圆角矩形路径上运行**按弧长归一化匀速流动的淡紫流光动画**（不依赖重绘 Canvas，60fps 零干扰书写）；
     - **已完成**：静谧淡紫细框 + 右下角轻量问答角标；若有后台完成的未读追问回复，角标显示未读圆点；
     - **已过时（`stale`）**：局部擦除或删除了部分原笔画后，变为淡灰虚线框并冻结于 `lastCompleteBounds`，角标变为「重新提问」。
3. **回答浮窗（`AskPopover`）**：
   - 点击淡紫框或角标打开；**不因外部点击画布而关闭**（仅点 `×` 或 `Esc` 关闭），支持边看解答边在白板推导。
   - **内容渲染**：完整支持 Markdown 结构 + 原生 MathML 数学公式（复用 1.6 节安全渲染器），附带本次引用的参考资料来源角标（点击可直接将左侧参考面板跳转至对应页码/章节）。
   - **轻追问**：底部常驻单行追问输入框，支持围绕同一选区与上下文多轮追问；追问中途关窗转后台继续完成。
   - **底部操作栏**：
     - **钉在画布上**：将当前问答转为画布便签卡片，并**自动隐藏原淡紫框**（防画面杂乱）；
     - **复制**：一键复制 Markdown + LaTeX 回答；
     - **忽略**：统一使用「忽略」文案，隐藏画布淡紫框并弹出**可撤销 Toast**（点击「撤销」立即恢复）；被忽略的记录仍保留在「问答记录」中。
4. **问答记录入口**：
   - 在 [AiMenu.tsx](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/AiMenu.tsx) 中新增「问答记录」面板/抽屉，按时间倒序列出当前文档所有提问（含活跃、已钉选、已过时、已忽略、已断连状态）。
   - 点击任意记录：画布平滑居中定位到对应区域并触发**短暂紫框脉冲闪烁**，同时展开 `AskPopover`；支持一键「恢复显示」已忽略项或彻底删除记录。

### 2.3 钉在画布上的便签卡片（Pinned Notes）与 PDF/PNG 导出

1. **独立 `NotesLayer` 交互**：
   - 便签作为独立于普通笔迹/图片的顶层卡片数据（`notes`）持久化在 `.sumink` 中，渲染在 `.canvas-workspace` 内的 `NotesLayer`，跟随视口缩放与平移。
   - **仅标题栏可拖动**：拖动便签顶部标题栏可自由移动画布坐标（默认初始位置自动避开原选区，优先落在原选区右侧空白处）；**卡片正文区域严格阻止指针冒泡至画布**，屏蔽落笔、误触与手掌输入，允许用户正常选中复制正文。
   - **卡片能力**：支持一键**折叠/展开**（折叠态仅保留标题 + 首行摘要）、拖拽右边缘**调整卡片宽度**（高度自适应）、**复制内容**、**回溯原提问**与**删除**（删除时弹出「已删除便签 · 撤销」Toast，避免污染墨迹撤销栈）。
   - **幂等防重**：每张由问答转化的便签绑定 `askId`；同一 `askId` 再次触发钉选时，更新现有便签内容并聚焦闪烁，**绝不重复叠放多张相同便签**。
2. **导出行为汇总**：

| 导出格式 | 含便签策略 | 折叠便签表现 | 绘制层级 | 纯便签画板 |
| --- | --- | --- | --- | --- |
| 矢量 PDF | 全部包含，通过临时导出快照离屏栅格化为高清 PNG（WebKit `<foreignObject>` → Canvas 2D 双级兜底） | 仅导出标题与首行摘要 | 参与分页，绘于普通图片与笔迹**之上** | 允许导出 |
| PNG（整板） | 全部包含（复用同一双级便签离屏栅格化管线） | 仅导出标题与首行摘要 | 绘于普通图片与笔迹**之上** | 允许导出 |
| PNG（选区） | 默认**不含便签**（除非该便签被用户明确纳入选区） | 若被选中，同上 | 绘于选区笔迹之上 | 允许导出 |

### 2.4 新建文档三入口与参考资料常驻管理

1. **新建文档三入口**（位于左上角 [AppMenu.tsx](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/AppMenu.tsx) 及桌面原生 `文件` 菜单）：
   - **新建空白笔记**（桌面快捷键 `⌘N`）：零弹窗秒开全新内存空白板，保持当前极致轻量体验；
   - **在文件夹中新建空白笔记…**：弹出保存对话框，让用户先选定目标目录与文件名直接落盘为 `.sumink`（不挂载参考资料，适合按课程文件夹归档）；
   - **基于参考资料新建…**（桌面快捷键 `⇧⌘N`）：支持选取**单个/多个文件（PDF / MD / TXT）或一个文件夹**，自动创建 `.sumink` 笔记并挂载为参考资料：
     - **默认命名规则**：单文件默认取同目录 `<文件名>.sumink`（如 `paper.pdf` → `paper.sumink`）；文件夹或多文件默认取 `<文件夹名>.sumink`；若目标已存在则自动序号回退（`paper (2).sumink`）或交由保存对话框确认；
     - Web / PWA 端在 IndexedDB 中创建关联文档并持久化参考文件副本（或 File System Access 句柄）。
2. **左上角文档胶囊常驻管理**：
   - 画布左上角文档标题旁展示紧凑的**参考资料胶囊**（显示已挂载资料名称与数量，如 `📄 paper.pdf` 或 `📁 线性代数 (6)`；未挂载时显示轻量的 `+ 资料` 触发点）。
   - 点击展开参考资料管理浮层，支持随时：**添加文件 / 添加文件夹**、**切换当前查看资料**、**手动刷新文件夹快照**、**移除资料**、**一键展开/收起参考面板**。
   - **拖放关联**：直接把 PDF / MD / TXT 或文件夹拖到文档胶囊、参考面板或画布即可挂载。
   - **丢失文件降级**：打开已有 `.sumink` 时若原路径文件已被移动或删除，胶囊与资料列表显示**琥珀色警告徽标**，提供一键「重新定位…」按钮重新绑定路径（不阻断打开画板，已缓存的 L0 标题摘要仍可只读浏览）。

### 2.5 可折叠、可调宽左侧分屏只读参考面板

1. **分屏布局与响应式适配**：
   - 默认位于工作区**左侧**，作为只读参考阅读器与右侧白板并排展示；中间提供带微弱触觉提示的拖拽分隔条，支持自由调节宽度（默认约 34%–38%，限制最小宽度 280px 与画布最小可用宽度，并持久化偏好至 `sumink.layout.*`）。
   - 面板顶部工具栏提供：**资料切换下拉**、**左右停靠切换**（移至右侧，适配左撇子或特定笔记习惯）、**一键收起**（收起后画布 100% 占满，点左上角胶囊随时呼出）。
   - **窄屏 / 竖屏平板与手机**：自动切换为覆盖式侧滑抽屉，不挤压书写画布空间。
2. **PDF 阅读器（基于懒加载 `pdfjs-dist`）**：
   - 完整支持：平滑缩放（适应宽度 / 实际大小 / 百分比）、大纲目录（Outline）跳转、页码输入与前后翻页、文本搜索高亮。
   - **框选插图**：提供轻量「截图插入画板」工具，允许用户在 PDF 当前页拉框裁切高清区域，一键作为普通 `BoardImage` 插入当前白板视口中心，便于直接在论文插图/公式上圈画推演。
3. **Markdown / TXT 阅读器**：
   - Markdown 由 `markdown-it`（`html: false`）安全排版，行内与块级数学公式由 Rust/WASM 原生 MathML 引擎渲染，支持侧边目录大纲快速跳转与全文查找。
   - TXT 保留原始换行与段落结构，仅对数学公式定界符做 MathML 渲染，不强行解释 Markdown 标记。
4. **阅读焦点联动**：面板当前停留的 PDF 页码或 MD/TXT 章节/滚动段落自动作为 **L1 锚定上下文**，供局部提问直接引用，无需用户重复说明「我在看第几页」。

### 2.6 渐进式上下文暴露：API 与 ACP 分层架构

坚持「**先给地图（L0）→ 再给眼前证据（L1）→ 按需局部查阅（L2）**」三层渐进策略，确保成本可控、响应迅速且安全边界清晰：

| 暴露层级 | 内容与生成机制 | OpenAI 兼容 API | 桌面原生 ACP | Bridge 远程 ACP（Web/平板） |
| --- | --- | --- | --- | --- |
| **L0（目录地图）** | 100% 本地确定性提取：资料清单（`refId`/文件名/页数）+ 目录树（PDF Outline / MD 标题）；仅当**总挂载仅 1 份文本且 `< 4000` 字**时直注全文。绝不自动调模型总结。 | 随系统提示词直注（极低 Token） | 随首轮提示直注 + 沙箱 `manifest.json` | 随首轮提示直注 |
| **L1（焦点证据）** | 局部提问：实时取当前浏览 PDF 页高清图或 MD/TXT 视口段落（面板收起时本地关键词/公式号粗匹配）；AutoCheck：每开放页建会话时固定 1 次快照，翻页不重塞。 | 作为标准 `PromptPart`（文本/PNG）附带 | 作为标准 `PromptPart` 附带 | 作为标准 `PromptPart` 附带 |
| **L2（按需深查）** | 仅当总开关开启时生效：<br>• 局部提问：**默认开**<br>• 自动检查 / 全局转换：**默认关** | 内置只读 TS 5 工具循环（`list_refs`、`get_outline`、`search_text`、`read_text_slice`、`render_pdf_page`）；硬限 **3 轮 / 4 页图**；仅认 `refId` | 每文档独立只读副本 `$TMPDIR/Sumink-ACP/docs/<doc-hash>/ref/` + 会话级只读路径白名单（仅 `allow_once` 沙箱内 `read`/`search`）；撤权立即关旧会话 | **默认降级为 L0 + L1 本地直注**；绝不将远端或 `.sumink` 自报路径视为桌面授权 |

---

## 第三章：技术架构与冻结接口契约

### 3.1 `.sumink` v2 扩展 Schema

在保持 `version: 2` 且空扩展字段不序列化的前提下，顶层结构扩展如下（对应更新 [store.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/crates/sumink-core/src/store.rs)、[contract.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/wasm/contract.ts)、[fallback/store.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/wasm/fallback/store.ts) 与 [sumink-format-v2.md](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/docs/sumink-format-v2.md)）：

```ts
export type AskStatus = 'pending' | 'ready' | 'error' | 'interrupted';

export interface AskTurnRecord {
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  citations?: Array<{ refId: string; page?: number; section?: string }>;
}

export interface AskRecord {
  id: string;
  /** 发起提问时的原始目标 ID 集合（用于实时跟随与撤销恢复）。 */
  strokeIds: string[];
  imageIds: string[];
  /** 最后一次全部原 ID 完整存在时的包围盒（stale 时冻结于此）。 */
  lastCompleteBounds: [number, number, number, number]; // [x, y, width, height]
  status: AskStatus;
  /** 用户点「忽略」或「钉在画布上」后隐藏画布淡紫框，记录仍存于问答记录。 */
  dismissed: boolean;
  /** 后台追问完成但尚未展开查看。 */
  unread?: boolean;
  /** 错误态时的简明中文错误信息（仅保留展示用摘要）。 */
  errorMessage?: string;
  turns: AskTurnRecord[];
  createdAt: number;
  updatedAt: number;
}

export interface PinnedNoteRecord {
  id: string;
  /** 关联的源提问 ID（用于幂等防重复钉选与回溯原问答）。 */
  askId?: string;
  /** 卡片左上角画布坐标与用户设定宽度（高度随内容自适应）。 */
  x: number;
  y: number;
  width: number;
  title: string;
  /** 仅存 Markdown + LaTeX 源码，绝不存 DOM。 */
  markdown: string;
  collapsed: boolean;
  createdAt: number;
  updatedAt: number;
}

export type ReferenceKind = 'pdf' | 'markdown' | 'text';
export type ReferenceSourceKind = 'file' | 'folder';

export interface ReferenceItemRecord {
  /** 稳定短标识（如 "ref_1"），L2 工具仅认此 ID，不认任意路径。 */
  id: string;
  name: string;
  kind: ReferenceKind;
  sourceKind: ReferenceSourceKind;
  /** 桌面端相对/绝对原始路径提示（打开外部文件时需校验授权，不可直接信任）。 */
  path?: string;
  /** 文件夹挂载时的根目录相对路径。 */
  relativePath?: string;
  /** 内容指纹（用于原子刷新变更检测与沙箱去重）。 */
  sha256?: string;
  pageCount?: number;
  charCount?: number;
  /** 仅缓存轻量结构化目录（L0），不存大文本或图片字节。 */
  outline?: Array<{ title: string; page?: number; line?: number }>;
}

export interface BoardContextRecord {
  /** 挂载来源（单/多文件或文件夹入口）。 */
  roots: Array<{ id: string; kind: ReferenceSourceKind; name: string; path?: string }>;
  items: ReferenceItemRecord[];
  /** 上次浏览的资料与焦点位置（重开文档自动恢复阅读位）。 */
  activeRefId?: string;
  activePage?: number;
  activeAnchor?: string;
  panelOpen?: boolean;
  panelSide?: 'left' | 'right';
  panelWidth?: number;
}
```

**编码、修剪与健壮性规则**：
- **坐标舍入**：`lastCompleteBounds`、`x`、`y`、`width` 遵循 `.sumink` v2 惯例（1/100 舍入）。
- **错误隔离**：`asks` / `notes` / `context` 若单条 JSON 损坏或结构异常，解码时按条忽略并记录警告，**绝不导致整个 `.sumink` 文档打开失败**。
- **断连恢复**：持久化落盘或重新加载文档时，所有 `status === 'pending'` 的记录自动归一为 `'interrupted'`（UI 显示「上次请求已中断」并提供一键「重试」）。
- **撤销栈边界**：`asks`、`notes`、`context` 均作为独立于笔迹/图片撤销栈的文档元数据（与 `autoCheck` 一致），变动即触发自动保存，避免「撤销一笔墨迹把刚钉好的便签或已忽略的回答撤回」或「异步回答抵达清空重做栈」；删除便签与忽略问答均通过可撤销 Toast 提供即时撤回。同时 `AskRecord` 对 `strokeIds/imageIds` 的 `stale` 状态由当前画板实时派生，因此 `⌘Z` 撤销笔迹擦除即可自动解除 `stale`。

### 3.2 新增跨边界契约

1. **Tauri IPC 新增命令**（[commands.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/apps/tauri/src-tauri/src/commands.rs) / [files.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/apps/tauri/src-tauri/src/files.rs) / [tauriAdapter.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/platform/tauriAdapter.ts)）：
   - `pick_reference_files()`：系统多选文件对话（过滤 `.pdf` / `.md` / `.txt`），返回路径与元数据；
   - `pick_reference_folder()`：系统文件夹选择对话，返回目录路径；
   - `pick_save_board_in_folder(suggested_name)`：用于「在文件夹中新建空白笔记…」与「基于参考资料新建…」选择落盘位置；
   - `scan_reference_sources(roots)`：受限于深度 ≤ 3、≤ 40 文件、单文件 ≤ 50 MB、跳过符号链接的安全目录扫描，返回文件清单与 SHA-256；
   - `read_reference_bytes(path)`：读取经本会话授权的参考文件字节供 `pdfjs-dist` / `markdown-it` 渲染；
   - `prepare_acp_sandbox(doc_hash, authorized_items)` / `cleanup_acp_sandbox(doc_hash)`：原子构建与清理 `$TMPDIR/Sumink-ACP/docs/<doc-hash>/ref/` 只读副本（总量 ≤ 150 MB）；
   - `acp_send` / `acp_conversation_open` 请求 DTO 新增可选字段 `sandboxDir?: string | null`（[types.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/platform/types.ts)、[sumink-acp/src/lib.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/crates/sumink-acp/src/lib.rs)）。
2. **`MenuAction` 与原生菜单变更**（[menu.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/apps/tauri/src-tauri/src/menu.rs) / [types.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/platform/types.ts)）：
   - 新增：`new-in-folder`（「在文件夹中新建空白笔记…」）、`new-from-reference`（「基于参考资料新建…」，macOS 绑定 `CmdOrCtrl+Shift+N`）、`toggle-reference-panel`（「显示/隐藏参考面板」）；
   - 调整：`formula` 菜单项依第五章微调项 4 最终确认结果处理（默认改名为「选区转 LaTeX」并随选区状态同步启用/禁用）。
3. **`PlatformAdapter` 新增方法**（[types.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/platform/types.ts) / [webAdapter.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/platform/webAdapter.ts) / [tauriAdapter.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/platform/tauriAdapter.ts)）：
   - `pickReferenceFiles()`、`pickReferenceFolder()`、`readReferenceBytes(item)`、`refreshReferenceSnapshot(roots)`、`syncAcpSandbox(docId, items)`、`cleanupAcpSandbox(docId)`、`subscribeNativeDrop(handler)`；
   - Web 端基于 `<input type="file">` / File System Access API + IndexedDB `sumink` 库的独立 `references` objectStore 实现离线持久化。
4. **`sumink-acp` 沙箱与权限白名单协议**（[agent.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/crates/sumink-acp/src/agent.rs) / [pool.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/crates/sumink-acp/src/pool.rs)）：
   - 当会话指定 `sandboxDir` 时，校验规范化路径（`canonicalize`）必须严格位于 `$TMPDIR/Sumink-ACP/docs/` 下；
   - 处理 `session/request_permission` 时：若无 `sandboxDir` 则沿用全拒绝策略；若有 `sandboxDir`，仅对目标路径规范化后严格落入 `sandboxDir` 内的只读操作（`read` / `search` / `glob` / `grep`）返回 `allow_once`，一切写入、编辑、删除、网络、终端命令 100% 拒绝；
   - 进程池按 `(target, sandboxDir)` 维度隔离会话，撤销 L2 权限时主动 `close` 并清理对应沙箱目录。
5. **PWA Service Worker 升级**（[sw.js](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/public/sw.js)）：
   - 缓存名称由 `sumink-shell-v1` 升级为 **`sumink-shell-v2`**，确保本地打包的 `pdf.worker.min.mjs` 与新前端静态资源平滑刷新、无旧缓存残留。

### 3.3 AI 模块与设置

1. **新增独立 `ask` 模块**（[ai/types.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ai/types.ts)、[ai/settings.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ai/settings.ts)、[SettingsDialog.tsx](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ui/SettingsDialog.tsx)）：
   - `AI_MODULES` 扩展为 `['ask', 'formula', 'document', 'segmentation', 'check']`。
   - 新建/迁移配置时，若未单独配置 `ask` 路由，**默认继承复用 `check` 模块的服务商、模型与思考强度**，降低用户初次配置门槛。
   - 设置弹窗新增**统一 L2 参考资料深入检索开关**（按功能分项显示当前默认：局部提问默认开启，自动检查与全局转换默认关闭），并在关闭时立即触发已授权 ACP 会话清理。
2. **独立并发调度器 `AskManager`**：
   - 新建 `cross-platform/web/src/ai/askManager.ts`，独立于原有单任务 `snapshot.job`（不阻塞全局转换/分块识别，也不被其打断）。
   - 并发上限控制在 **2–3 条活跃提问**（超出排队等待）；同一 `askId` 内的追问严格串行；完整携带 `documentEpoch + askId + turnIndex` 防串包校验。
3. **`renderAskImage` 构图与零散选区判定**（[render.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ai/render.ts)）：
   - 发送两张互补上下文图或单张高精度裁切图：
     1. **精准选区图**：基于 `subsetBoard` 渲染选区内笔迹与图片（保留选区真实颜色，便于模型识别红色批注与手写 `?`）；
     2. **周边语境图**：向选区四周扩展适度留白渲染周边相邻块（以淡紫虚框标出本次提问目标），让模型理解上下推导衔接；
   - **零散选区判定**：计算选区内墨迹包围面积占比 $\rho$ 与笔画密度 $sd$，当 **$\rho < 0.25$ 或 $sd < 1.5\text{px}$**（例如用户仅用套索圈了一个孤立问号或极少笔画指向某行推导）时，自动扩大语境裁切窗口并加重标注选中点位，确保模型准确捕捉所指内容。
4. **Prompt 规则与防误报约束**（[ai/prompts.ts](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/web/src/ai/prompts.ts) / [prompts.rs](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/crates/sumink-core/src/prompts.rs)）：
   - 明确指示：若选区内含手写 `?`、疑问词或批注，**将其作为核心问题直接作答**；若选区无显式疑问且用户输入为空，则简洁说明该步数学/逻辑含义并核查是否有笔误；
   - 严禁编造参考资料中不存在的页码或定理号，引用参考资料时必须输出对应 `refId` 与页码/小节，供前端渲染可点击跳转角标；
   - 回答使用中文，行内公式用 `$…$`、独立公式用 `$$…$$`，确保原生 MathML 引擎无歧义渲染。

---

## 第四章：分波次实施路线、三子代理并行分工与验收标准

为确保高并发开发零写冲突、契约先行、步步可验，实施拆分为三个波次，由三位子代理按严格文件所有权并行推进。

### 4.1 三波次依赖与里程碑

```mermaid
flowchart LR
  W1A["Wave 1A: Rust 核心 / WASM / ACP / Tauri 壳层"] --> W2["Wave 2: Web UI / 分屏 / AskLayer / 便签 / AI 工具链联调"]
  W1B["Wave 1B: Web 模型层 / 参考资料索引 / Markdown+MathML / 契约类型"] --> W2
  W2 --> W3["Wave 3: 文档同步 / 全量自动化回归 / macOS WebKit 实机验收"]
```

- **Wave 1（基础设施与核心契约）**：完成 `.sumink` v2 扩展编解码、PDF 前景便签覆盖层支持、ACP 沙箱与白名单、Tauri IPC 与原生拖放、WASM 重编，以及前端数据模型、参考资料本地 L0/L1 解析与安全 Markdown+MathML 引擎。
- **Wave 2（前端画布、交互 UI 与 AI 调度联调）**：落地 `.app-shell` Flex 分屏与 `input.measure()` 联动、选区胶囊与公式转 LaTeX 预览、`AskLayer` 淡紫流光与 `AskPopover`、`NotesLayer` 便签与双级 PDF/PNG 导出、左侧参考阅读面板（`pdfjs-dist` + MD/TXT）、`AskManager` 与 API 5 工具循环、全仓「忽略」统一。
- **Wave 3（文档同步与全量回归验收）**：同步全部架构/格式/指南文档，执行六类自动化测试与 macOS WebKit 实机核验。

### 4.2 三子代理文件归属矩阵（零写冲突）

| 子代理角色 | Wave 1 负责范围与独占文件 | Wave 2 / Wave 3 负责范围与独占文件 |
| --- | --- | --- |
| **GPT 6.2 Astra**<br>（Rust 核心 / WASM / ACP 沙箱 / 核心算法，**不参与文本与文案创作**） | • `cross-platform/crates/sumink-core/src/{store.rs,types.rs,pdf.rs,lib.rs}` 及对应单测<br>• `cross-platform/crates/sumink-wasm/src/lib.rs`<br>• `cross-platform/crates/sumink-acp/src/{agent.rs,connection.rs,pool.rs,lib.rs}` 与 `tests/` 沙箱白名单测试<br>• `cross-platform/crates/sumink-bridge/src/lib.rs`<br>• `cross-platform/web/src/wasm/{contract.ts,wasmAdapter.ts,fallback/store.ts,suminkJson.test.ts}` | • `cross-platform/web/src/ai/render.ts`（`renderAskImage` 精准裁切与零散选区 $\rho / sd$ 判据算法及单测）<br>• 核心数值/边界复核（PDF 前景覆盖层分页正确性、ACP 沙箱逃逸与预算上限回归验证） |
| **Claude Opus 5.5**<br>（主要代码实现者：Tauri 壳层 / 前端应用 / 画布交互 / 分屏阅读器 / 便签与 AI 工具链） | • `cross-platform/apps/tauri/src-tauri/src/{commands.rs,files.rs,menu.rs,lib.rs,tests.rs}`<br>• `cross-platform/web/package.json`（引入 `markdown-it`、`pdfjs-dist` 与本地 Worker 打包）<br>• `cross-platform/web/src/platform/{types.ts,tauriAdapter.ts,webAdapter.ts,adapter.test.ts}`<br>• `cross-platform/web/src/ai/{openai.ts,pdfLoader.ts,referenceStore.ts,toolHarness.ts}` 及对应单测 | • `cross-platform/web/src/model/{board.ts,store.ts,storage.ts,preferences.ts}`<br>• `cross-platform/web/src/ai/{types.ts,settings.ts,acp.ts,askManager.ts,autoChecker.ts,transcriber.ts,controller.ts}`<br>• `cross-platform/web/src/canvas/{CanvasStage.tsx,input.ts,interaction.ts,renderer.ts,exportPng.ts,noteRasterizer.ts}`<br>• `cross-platform/web/src/ui/{markdownMath.ts,Popover.tsx,SelectionCapsule.tsx,LatexPreviewPopover.tsx,AskLayer.tsx,AskPopover.tsx,AskHistoryPanel.tsx,NotesLayer.tsx,ReferencePanel.tsx,ReferenceCapsule.tsx,AiMenu.tsx,AppMenu.tsx,AutoCheckPopover.tsx,SettingsDialog.tsx,ShortcutsDialog.tsx}`<br>• `cross-platform/web/src/App.tsx`、`styles/app.css`、`public/sw.js`（升级 `sumink-shell-v2`） |
| **Gemini 4 Neon**<br>（中文界面文案 / Prompt 模板 / 文档维护） | • `cross-platform/web/src/ui/{copyTypes.ts,copy.ts}`（新增局部提问/便签/参考资料文案，全仓 15 处「忽视」统一为「忽略」）<br>• `cross-platform/web/src/ai/prompts.ts`（局部提问、手写 `?` 优先、参考资料防误报约束与 `stripNoToolsRule`；不动冻结的 `sumink-core/src/prompts.rs`） | • **Wave 3**：同步更新 [AGENTS.md](/Users/feifeixiao/Desktop/codeworkspace/freeform/AGENTS.md)、[sumink-format-v2.md](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/docs/sumink-format-v2.md)、[ai-and-pdf-guide.md](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/docs/ai-and-pdf-guide.md)、[architecture.md](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/docs/architecture.md)、[desktop-mobile-bridge-guide.md](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/docs/desktop-mobile-bridge-guide.md)、[README.md](/Users/feifeixiao/Desktop/codeworkspace/freeform/cross-platform/docs/README.md) 及 `cross-platform/contracts/STAGE*_CONTRACT.md` |

### 4.3 验收命令与全量回归矩阵

#### 自动化测试命令（全部必须绿灯）

```bash
# 1. Rust 工作区核心 / ACP（含沙箱白名单测试）/ Bridge / Tauri IPC 测试
cd cross-platform
cargo test --workspace --exclude sumink-wasm
cargo test -p sumink-desktop
cargo test -p sumink-core --test formula_layout_tests
cargo check -p sumink-wasm --target wasm32-unknown-unknown

# 2. WASM 编译 + 前端类型检查 + Vitest 全量单测 + 生产打包
cd cross-platform/web
npm run build:wasm
npm run typecheck
npm test
npm run build
```

#### 关键回归与实机验证清单

| 维度 | 必验项 |
| --- | --- |
| **兼容性与 Golden** | 5 份已跟踪 `.inkboard` 与 `cross-platform/golden/fixtures/*.json` 零修改通过；不含扩展字段的旧文档往返保存字节级一致；含 `asks`/`notes`/`context` 的新文件往返无损，`pending` 重载正确转为 `interrupted`。 |
| **分屏与坐标（WebKit / macOS）** | 左侧参考面板展开、拖拽调宽、收起、**左右互换**后，手写笔/触控板落笔零偏移，选区胶囊、`AskPopover`、`AutoCheckPopover` 位置精准且绝不遮盖参考面板。 |
| **局部提问与 `stale` 恢复** | `Q` / `⌘K` / `⇧⌘L` 无选区切套索提示；`⌘K` 与 `⇧⌘K` 互不干扰；边看 `AskPopover` 边落笔书写不关窗；追问中途关窗后台完成并亮未读点；局部擦除变 `stale` 冻结于 `lastCompleteBounds`，按 `⌘Z` 撤销后自动解除 `stale`。 |
| **便签与 PDF/PNG 导出（macOS 实机）** | 便签正文屏蔽落笔、仅标题栏可拖；同 `askId` 钉选幂等；纯便签画板可导出 PDF 与 PNG；WebKit 下含 MathML 的便签导出清晰且无 taint 崩溃（验证主路径与模拟失败的 Canvas 2D 降级路径）；便签绘于笔迹之上；PNG 选区导出默认不含便签。 |
| **参考面板与安全边界** | PDF 缩放/目录/翻页/框选插图；MD 禁用原始 `<script>` 防 XSS、代码块内 `$` 不误拆、公式原生 MathML 清晰；ACP 沙箱仅允许读取副本内文件，越界读与任何写/终端调用 100% 拒绝；关闭 L2 立即关闭旧授权会话；文件夹超限/符号链接安全跳过。 |
| **文案与快捷键** | 全仓零残留「忽视」（统一为「忽略」）；旧 `AiMenu` 独立「局部转换」与 `capturingFormula` 清理干净；桌面端原生拖放与 Web HTML5 拖放混合文件均正常分流。 |

---

## 第五章：开工前最后确认的 4 个微调项

以下 4 项为审计收口后剩余的微小交互取舍，均已给出明确默认推荐。如您认可默认方案，直接回复 **「按推荐开工」** 即可启动 Wave 1 并行实施；若需调整其中某项，仅报编号与偏好即可。

| 编号 | 待确认微调项 | 可选方案 | 默认推荐 |
| --- | --- | --- | --- |
| **1** | **删除钉选便签后，原墨迹块的淡紫问答框如何表现？** | A. **保持隐藏**（可随时在 AI 菜单「问答记录」中点击恢复）<br>B. 删除便签时自动重新显示原淡紫框 | **推荐 A**：保持隐藏，避免用户刚删完便签，画布上又突然跳回紫框造成干扰。 |
| **2** | **多轮追问后点击「钉在画布上」，便签正文默认收录哪些内容？** | A. 单轮直接钉该回答；多轮默认**收录全部精简 Q/A 轮次**<br>B. 仅钉最后一条回答（不收录前序追问） | **推荐 A**：多轮追问往往层层递进，默认收录精简 Q/A 轮次最完整且便于导出 PDF 复盘。 |
| **3** | **「全局转换（画板 → Markdown）」是否附带参考资料的 L0 清单/目录？** | A. **关闭 L2 工具，但附带 L0 目录与专有名词参考**<br>B. 完全不附带任何参考资料信息 | **推荐 A**：L0 体积极小且零工具循环风险，可显著提升论文术语、定理名与符号拼写准确率。 |
| **4** | **macOS 原生菜单栏「转换」菜单中的 `⇧⌘L` 菜单项去留？** | A. **保留原生菜单项**，改名为「选区转 LaTeX (`⇧⌘L`)」并随选区状态自动启禁（画布顶部 `AiMenu` 下拉已彻底移除该独立入口）<br>B. 连同原生菜单项一并删除，仅保留 `⇧⌘L` 键盘响应 | **推荐 A**：画布主 UI 保持清爽，同时原生菜单栏保留快捷键可发现性且避免快捷键冲突。 |
