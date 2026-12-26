# 统一设置与左下角状态栏精简：修改计划

| 项目 | 说明 |
| --- | --- |
| 日期 | 2026-12-25 |
| 状态 | Phase 1 与 Phase 2 已实现，决策已确认（见第 10 节）；真机核验待完成（见第 11 节）；Phase 3 未开始 |
| 基于提交 | `c15d2b9f`（第 1 节描述的是改动前的代码，文中行号以此提交为准） |
| 影响范围 | Web 前端 UI、状态、输入、渲染、导出、存储与 Tauri 原生菜单；Phase 1–2 不改 `sumink-core`、`sumink-wasm` 与 `.sumink` 文件格式 |

## 1. 背景与现状盘点

左下角状态栏目前同时承载缩放、计数、Rust / WASM 引擎就绪态、保存状态与快捷键入口五类信息，在日常书写时显得拥挤；同时，应用内现有的设置窗口仅为「AI 设置」（只有「功能与模型」「服务连接」两项），大量手写、画布、导出与数据管理项要么散落在菜单和工具栏，要么直接写死在代码中，缺少统一入口。

### 1.1 当前控件分布

| 文件 | 现有内容 | 问题 |
| --- | --- | --- |
| [`StatusBar.tsx`](../cross-platform/web/src/ui/StatusBar.tsx#L34) | 缩放、笔/图/块计数、Rust / WASM 就绪态、保存状态、快捷键按钮 | 整个胶囊标记为 `role="status"`；且每落一笔都会改变文本与胶囊宽度 |
| [`SettingsDialog.tsx`](../cross-platform/web/src/ui/SettingsDialog.tsx#L48) | 1,066 行单文件：5 张 AI 模块卡片、服务连接、Bridge、单个全局重置按钮 | 只有 AI 设置；单文件过重，不利于扩展为完整设置 |
| [`ShortcutsDialog.tsx`](../cross-platform/web/src/ui/ShortcutsDialog.tsx) | 独立 `<dialog>`，读取 [`copy.ts`](../cross-platform/web/src/ui/copy.ts#L169) 的静态列表 | 重复实现 `Dialog.tsx` 逻辑；各平台统一硬写 `⌘/Ctrl` |
| [`AppMenu.tsx`](../cross-platform/web/src/ui/AppMenu.tsx#L125) | 显示点格、显示分块、AI 辅助分组、防误触、「AI 设置…」、「快捷键」 | 是多项通用偏好的唯一 UI 入口 |
| [`Toolbar.tsx`](../cross-platform/web/src/ui/Toolbar.tsx#L118) | 画笔、橡皮、选区工具选项与防误触 | 保留作快捷操作即可，但不应是唯一入口 |
| [`AutoCheckMenu.tsx`](../cross-platform/web/src/ui/AutoCheckMenu.tsx#L210)、[`ReferenceCapsule.tsx`](../cross-platform/web/src/ui/ReferenceCapsule.tsx#L171) | 同步在 AI 设置中的若干开关 | 与设置共享同一状态，保留快捷入口 |
| [`menu.rs`](../cross-platform/apps/tauri/src-tauri/src/menu.rs#L120) | 「AI 设置…」在「转换」菜单下，「快捷键说明」在「帮助」菜单下 | macOS 应用菜单缺少标准「设置…」入口 |

### 1.2 现有存储键与 UI 覆盖

| 存储位置 | 含义（默认值） | 当前 UI 入口 |
| --- | --- | --- |
| `sumink.tools.penWidth` / `penColor` / `eraserRadius` / `selectionMode` | 默认笔宽（`2.6`）、笔色（黑）、橡皮半径（`9`）、套索模式（`freeform`） | 工具栏 |
| `sumink.canvas.showsDotGrid` / `showsBlocks` | 显示点格（开）、显示分块（关） | AppMenu、桌面原生菜单 |
| `sumink.layout.useAiGroups` | AI 辅助分组（关），与 AI 设置「分块方式」双向同步 | AppMenu、AI 设置 |
| `sumink.input.palmRejection` | 防误触（触控优先设备默认开） | AppMenu、工具栏 |
| `sumink.ai.v2.config` / `sumink.ai.v2.catalogs` | AI 服务、路由、提示词、开关、Bridge 与模型列表缓存 | AI 设置 |
| 系统钥匙串（桌面）/ `localStorage`（Web） | API Key、Bridge Token | AI 设置 |
| `sumink.references.authorized` | 桌面端已授权可重读的参考资料路径 | **无 UI** |
| `sumink.transcripts.v1` | 各画板最近写入的同目录 `.md` 记录 | **无 UI** |
| IndexedDB `documents` / `references` / `pdfRenders` | 离线草稿、参考资料副本、PDF 页面渲染缓存 | **无 UI** |

前四行定义在 [`preferences.ts`](../cross-platform/web/src/model/preferences.ts#L26)。

### 1.3 可暴露的硬编码参数与应固定的参数

**适合暴露为设置项（Phase 2）**

- 网格样式与间距：当前仅点格、间距 24 单位（[`draw.ts`](../cross-platform/web/src/canvas/draw.ts#L177)）。
- PNG 导出参数：倍率 `2`、留白 `24`、纯白背景（[`exportPng.ts`](../cross-platform/web/src/canvas/exportPng.ts#L49)）。
- PDF 导出参数：纸张尺寸与页边距（[`contract.ts`](../cross-platform/web/src/wasm/contract.ts#L241) 底层接口已接受尺寸参数）。
- 压感手感曲线：目前完全不可调。
- 手写笔按键：[`input.ts`](../cross-platform/web/src/canvas/input.ts#L284) 仅过滤鼠标按键，导致部分数位笔尾端橡皮擦被当作落墨处理。
- 桌面端全局转换自动写入同目录 `.md`（[`controller.ts`](../cross-platform/web/src/ai/controller.ts#L697)）。

**保持固定，不暴露为设置项**

- 笔迹压感半径公式与向心 Catmull-Rom 平滑系数（受 Golden 回归基线约束）。
- 自动保存防抖（`600 ms`）、撤销栈深度（`100`）、缩放极值与纯矢量分块阈值。
- AI 裁图、历史上限、超时常量与 `REFERENCE_LIMITS`。
- 自动检查触发时机：无「延迟秒数」可调，因为检查由「书写切到下一块」触发。

### 1.4 顺手修复的 9 个缺陷（D1–D9）

- **D1｜重置范围与提示不符**：[`resetDefaults()`](../cross-platform/web/src/ai/settings.ts#L663) 会一并清除 Bridge、最大图片像素与各开关，确认弹窗未说明；桌面端本次会话未加载过的默认服务 Key 仍残留钥匙串，且 ACP 预设会暂时回退为内置 `npx` 命令直到重启或检查 Bridge。
- **D2｜WASM 降级原因丢失**：[`main.tsx`](../cross-platform/web/src/main.tsx#L23) 未保存 `fallbackReason`。
- **D3｜设置打开时 Toast 被遮挡**：[`App.tsx`](../cross-platform/web/src/App.tsx#L827) 在画布容器内渲染 Toast，会被顶层 `<dialog>` 盖住，导致 Bridge 启动/测试失败提示不可见。
- **D4｜无 IndexedDB 时草稿提示失真**：[`storage.ts`](../cross-platform/web/src/model/storage.ts#L256) 降级为纯内存存储时，状态栏仍显示「草稿已暂存」。
- **D5｜单键修改重写全部偏好**：[`savePreferences`](../cross-platform/web/src/model/preferences.ts#L91) 每次改任意偏好都重写全部 8 个键，导致基于设备类型推算的「防误触」默认态被提前写死，且多标签页会互相覆盖。
- **D6｜弹窗 Esc 未防输入法误触**：[`Dialog.tsx`](../cross-platform/web/src/ui/Dialog.tsx#L35) 未经 `isImeKeyEvent` 过滤；且数字输入框仅在 `blur` / `Enter` 时提交，按 `Esc` 易丢失未提交内容。
- **D7｜iPad 竖屏隐藏了保存状态**：[`app.css`](../cross-platform/web/src/styles/app.css#L2335) 在 `980px` 及以下隐藏 `.status__optional`，把保存状态一并藏掉。
- **D8｜Web / 移动端参考资料副本无法回收**：[`referenceCache.ts`](../cross-platform/web/src/platform/referenceCache.ts#L57) 的 `delete` 方法尚无调用方。
- **D9｜快捷键列表不完整**：遗漏 `⌘/Ctrl+A`、`⇧⌘S`、桌面 `⌘N`、`Ctrl+Y` 与 `?`。

---

## 2. 目标与边界

**要做到**

- 将左下角状态栏中的 **Rust / WASM 引擎就绪态** 与 **快捷键入口** 迁入统一设置；状态栏仅在 WASM 加载失败降级时给出紧凑的「兼容模式」入口。
- 用统一的 **「设置」** 窗口取代「AI 设置」：采用左侧分组导航 + 右侧内容区，保留现有 AI「功能与模型」「服务连接」两项，并系统化收纳通用、书写输入、画布显示、文档导出、快捷键、存储数据与引擎诊断能力。
- 建立应用级深链导航 `SettingsNavigator`，保证所有菜单、快捷键与 AI 报错引导都能直达目标页面乃至具体卡片。
- 用按页隔离重置替换单一全局重置，避免调乱通用项或 AI 开关时误删服务配置与钥匙串密钥。
- 修复 D1–D9（其中 D1–D7、D9 在 Phase 1 修复，D8 在 Phase 2 修复）。

**不做**

- Phase 1–2 **不改动** `sumink-core`、`sumink-wasm` 的渲染/分块算法与 `.sumink` 文件格式，不触碰 Golden 回归基线。
- 不提供「关闭自动保存」开关，不提供「清空全部数据 / 删除未保存草稿」按钮。
- 不在顶部工具栏新增设置图标，保持手写画布低干扰。
- 深色模式、快捷键自定义改键、自定义压感曲线、离线草稿逐条管理等重型能力不塞进 Phase 1–2，归入 Phase 3 按需单独立项。

---

## 3. 左下角状态栏（StatusBar）精简设计

### 3.1 结构与接口变更

移除 `onShowShortcuts` 回调、`.status__engine*` 与键盘按钮，改为仅在降级态传入 `onShowDiagnostics` 打开「关于与诊断」页：

```tsx
export function StatusBar({ store, ui, onShowDiagnostics }: Props) {
  const save = saveIndicator(ui);
  return (
    <div className="status glass" role="group" aria-label={copy.status.barLabel}>
      <div className="status__zoom">{/* 保持不变 */}</div>
      <span className="status__divider" aria-hidden="true" />
      <div className="status__counts">{/* 保持不变 */}</div>
      <span className="status__divider" aria-hidden="true" />
      <span className={`status__save status__save--${save.mode}`} title={save.title}>
        <span className="status__dot" aria-hidden="true" />
        <span className="status__save-text">{save.text}</span>
      </span>
      {ui.engineKind === 'fallback' && (
        <button
          type="button"
          className="status__alert"
          title={copy.status.engineFallbackHint}
          onPointerDown={keepFocus}
          onClick={onShowDiagnostics}
        >
          <WarningIcon size={14} />
          <span className="status__alert-text">{copy.status.engineFallbackChip}</span>
        </button>
      )}
    </div>
  );
}
```

### 3.2 响应式收敛规则

删除 `.status__engine*` 与 `.status__optional`，改用 `@container workspace` 响应画布工作区真实可用宽度（同步覆盖展开参考资料分屏与 iPad 竖屏场景，修复 D7）：

| 可用宽度 | 胶囊显示内容 |
| --- | --- |
| 画布工作区 `> 560px` | `− 100% + ⤢ │ 24 笔 │ ○ 草稿已暂存` |
| 画布工作区 `<= 560px`（手机或打开参考面板时） | `− 100% + ⤢ │ 24 笔 │ ○` |
| 视口 `<= 420px` | `− 100% + ⤢ ○` |

- 隐藏 `.status__save-text` 时采用视觉裁剪（sr-only）而非 `display: none`，确保读屏器仍可读出保存状态。
- 给 `.status__save-text` 设置 `min-width: 7em`，防止每写一笔状态文案切换时胶囊宽度左右抖动。
- 容器角色从 `role="status"` 改为 `role="group"`，避免每落一笔触发无障碍实时播报。
- 配合修复 D4：当存储层处于纯内存降级模式时，保存状态文案区分提示（例如「仅暂存内存」及对应 tooltip），不再误称「草稿已暂存」。

### 3.3 WASM 降级处理与快捷键发现路径

- **Rust / WASM 状态**：
  - 正常 `wasm` 就绪态：不再出现在状态栏，全部移至设置 →「关于与诊断」。
  - `fallback` 降级态：状态栏尾部显示「兼容模式」告警芯片，点击直达「关于与诊断」查看 `fallbackReason`（修复 D2）。之所以保留异常态入口，是因为 JS 回退引擎的分块布局较简化，可能影响用户对分块结果的预期。
- **快捷键发现路径**：
  - `AppMenu` 保留「快捷键…」入口；
  - 支持 `?` 与新增 `⌘/`（Windows / Linux 为 `Ctrl+/`）；
  - 桌面原生「帮助」菜单保留「快捷键说明」并绑定 `CmdOrCtrl+/`；
  - 现有工具栏按钮 tooltip 保持快捷键提示；
  - 空画布仅在键鼠设备（非纯触控）下显示一行轻提示「按 ? 查看快捷键」。

---

## 4. 统一「设置」窗口信息架构与交互规范

### 4.1 整体布局与响应式适配

```text
┌ 设置 ───────────────────────────────────────── ✕ ┐
│ 通用            │  书写与输入                      │
│  书写与输入  ●  │  ┌ 触控与手写笔 ───────────────┐ │
│  画布与显示     │  │ 防误触                 [on] │ │
│  文档与导出     │  │ 压感   关闭 柔和 [标准] 偏硬 │ │
│ AI              │  └─────────────────────────────┘ │
│  功能与模型     │  ┌ 试写区 ─────────────────────┐ │
│  服务连接       │  │ 手写笔 · 数位板 · 压力 0.62 │ │
│ 应用            │  └─────────────────────────────┘ │
│  快捷键         │                                  │
│  存储与数据     │              恢复本页默认设置    │
│  关于与诊断     │                                  │
│ 更改已自动保存  │                                  │
└─────────────────┴──────────────────────────────────┘
```

- **尺寸与容器**：继续沿用 `.sheet` 样式，弹窗最大宽度由 `860px` 放宽至约 `980px`，左侧固定 `200px` 导航栏 + 右侧独立滚动内容区；底部「更改已自动保存」移入侧栏底部，右侧页脚仅在可重置页面展示该页专属重置按钮。
- **窄屏退化**：弹窗宽度 `< 760px`（覆盖桌面最小窗口 `680×520`、iPad 竖屏及手机）时，左侧栏折为顶部可横向滚动的标签条；「服务连接」页内部宽度 `< 640px` 时，服务列表与详情面板自动改为上下堆叠。
- **键盘与无障碍**：侧栏使用纵向 `role="tablist"` 支持方向键切换；`showModal()` 后显式设定初始焦点；`Esc` 经 `isImeKeyEvent` 过滤（修复 D6），且关闭前主动触发活动数字框的提交。

### 4.2 为何将现有 AI 两项设为两个一级侧栏项

不建议把「功能与模型」和「服务连接」收进同一个「AI」页面再用二级 Tab 切换：

- 「服务连接」本身已经是「左服务列表 + 右详情表单 + 下方 Bridge」的双层复合结构，再叠一层二级 Tab 会造成三级层级过深，并浪费 `680×520` 小窗口下宝贵的纵向高度。
- 设为「AI」分组下的两个独立侧栏项，信息密度更舒展，也便于所有深链（如「自动检查卡片」「某个服务商配置」）一次直达。

### 4.3 八个页面的详细设计

> 标记说明：**[迁移]** 来自现有弹窗或状态栏；**[收敛]** 已有功能统一纳入设置；**[新增]** Phase 2 高价值新项；**[后续]** 留待 Phase 3。

#### 1. 通用 › 书写与输入（`input`）

- **[收敛] 防误触**：调用 `store.updatePrefs({ palmRejection })`，不调用会弹 Toast 的 `setPalmRejection`。
- **[收敛] 默认工具参数**：笔宽、笔色、橡皮半径、套索/矩形选择模式。通过向 [`ToolPopovers.tsx`](../cross-platform/web/src/ui/ToolPopovers.tsx) 抽取受控 `onChange(patch)` 复用既有视觉控件，避免像 [`store.ts`](../cross-platform/web/src/model/store.ts#L676) 的工具 setter 那样顺带切换当前正在用的工具。
- **[新增] 压感响应（关闭 / 柔和 / 标准 / 偏硬）**：
  - 仅作用于真实采集到的压力值：`柔和` `p^0.7`、`标准` `p^1.0`（与现状一致）、`偏硬` `p^1.4`；`关闭` 时所有输入统一为 `0.6`；普通鼠标始终维持 `0.6`。
  - 落笔瞬间读取一次偏好，不进 React 渲染热路径。
  - **关键细节**：在当前手势对象上单独保留原始 `rawPressure`。[`input.ts`](../cross-platform/web/src/canvas/input.ts#L523) 在合并采样压感掉 `0` 时会回退复用上一点压力，若直接复用已弯曲的值会导致幂函数被二次叠加。
  - 弯曲后的压力随采样点落入笔迹，因此不改变旧文稿渲染，也不改 Rust 压感半径公式。
- **[新增] 内置试写区**：嵌入页内的小画布，实时展示指针类型、压感来源（如 macOS 原生桥接 / PointerEvent / Force Touch）、当前压力值与试写笔迹；完全隔离，不触碰 `store.board`。
- **[新增] 笔尾橡皮擦（默认开）与笔侧键（与笔尖相同 / 临时橡皮擦 / 临时套索 / 平移）**：
  - 改为按单次手势解析临时工具，同步让橡皮擦预览圈（[`renderer.ts`](../cross-platform/web/src/canvas/renderer.ts#L334)）与光标读取当前生效工具而非只看 `store.tool`。
  - 在 macOS 桌面端（[`pressure.rs`](../cross-platform/apps/tauri/src-tauri/src/pressure.rs) 暂不上报笔尾擦除事件）和 iPadOS 上隐藏这两项；Windows / Android / Linux 手写笔按键码需在 Phase 2 真机核验。
- **[新增] 检测到手写笔时自动开启防误触**：仅当用户从未手动改动过 `sumink.input.palmRejection` 时生效（依赖修复 D5），触发时给出带「撤销」按钮的 Toast，改善触屏二合一笔记本体验。
- **[后续]** 滚轮缩放/平移切换、触控板 Force Touch 开关、预测点开关、自定义笔宽（涉及契约调整）、实时防抖稳定器（会引入延迟）。

#### 2. 通用 › 画布与显示（`canvas`）

- **[收敛] 显示背景网格**：沿用 `sumink.canvas.showsDotGrid` 作为显示总开关，与现有菜单项兼容。
- **[新增] 网格样式（点格 / 方格 / 横线）与网格间距（16 / 24 / 32）**：
  - 同步将 `gridStyle` 与 `gridSpacing` 加入 `StaticKey` 及其相等比较（[`renderer.ts`](../cross-platform/web/src/canvas/renderer.ts#L194)），否则修改后静态层不会重绘。
  - 导出 PNG 与 PDF 始终不包含背景网格。
- **[收敛] 显示分块边界**：保留开关，并在旁附「调整分块方式 →」链接直达「功能与模型 › 分块识别」，不在此页重复放「AI 辅助分组」开关，避免同义双入口。
- **[后续]** 参考资料面板默认停靠侧；深色模式与纸张底色（当前整套 CSS 为浅色体系，且笔迹颜色直接写入文件，需单独方案）。

#### 3. 通用 › 文档与导出（`document`，Phase 2 上线）

- **自动保存机制说明**：只读说明绑定文件的 600 ms 防抖写盘与本地离线草稿保护逻辑，不提供关闭开关。
- **[新增] PNG 导出默认项**：倍率（`1x–4x`，默认 `2x`）、留白边距（`0 / 24 / 48`，默认 `24`）、背景（白色 / 透明，默认白色）、包含画布便签（默认开）。底层 `exportPng.ts` 已支持 `scale` 与 `padding`，只需补透明背景选项并由 `App.tsx` 传入。
- **[新增] PDF 导出默认项**：纸张（A4 / A5 / Letter，默认 A4）、方向（纵向 / 横向，默认纵向，横向即交换宽高）、页边距（`18 / 36 / 54`，默认 `36`）、包含画布便签（默认开）。全部为默认值时不传额外字段，确保既有 PDF 导出结果字节级不变。
- **[新增] 全局转换后自动写入同目录 `.md`**（仅桌面端，默认开）。

#### 4. AI › 功能与模型（`ai-modules`）[迁移]

- 完整保留现有 5 张模块卡片（局部提问、选区转 LaTeX、全局转换、分块识别、自动检查），含服务/模型选择、思考强度、自定义提示词折叠区、图片最大像素、分块方式（含灰显占位项「专用墨迹分块模型（即将支持）」）、参考资料工具与贴图上下文开关及 Token 提示文案。
- 为每张卡片添加稳定 DOM 锚点，配合深链定位滚动与轻高亮。

#### 5. AI › 服务连接（`ai-providers`）[迁移]

- 完整保留左侧服务列表 + 右侧详情表单（OpenAI 兼容 API 与 ACP 代理、密钥显示切换、连通性测试与模型刷新）。
- Local Companion Bridge 卡片保持在服务列表/详情**下方**，与现有 ACP 提示文案「请在下方连接…」一致。

#### 6. 应用 › 快捷键（`shortcuts`）[迁移]

- 新建类型化数据源 `ui/shortcuts.ts` 替换 [`copy.ts`](../cross-platform/web/src/ui/copy.ts#L169) 的纯文本按键串与独立的 `ShortcutsDialog.tsx`。
- 按平台准确渲染修饰键（macOS 显示 `⌘` / `⇧` / `⌥`，其余平台显示 `Ctrl` / `Shift` / `Alt`），Web 端自动过滤桌面独占项，并补全 D9 中遗漏的快捷键（`⌘/Ctrl+A`、`⇧⌘S`、桌面 `⌘N`、`Ctrl+Y`、`?`、`⌘/`）。
- **[后续]** 快捷键搜索栏与自定义改键（目前约 30 条分组清晰，暂无需搜索）。

#### 7. 应用 › 存储与数据（`storage`，Phase 2 上线）

- **[新增] 存储概览**：展示当前存储类型（IndexedDB 持久缓存 / 仅内存告警）、估算占用空间（`navigator.storage.estimate()`）与离线草稿数量。
- **[新增] 请求持久存储**（仅 Web / PWA）：调用 `navigator.storage.persist()` 降低浏览器回收离线草稿的概率。
- **[新增] 清除 PDF 页面渲染缓存**：安全清空 `pdfRenders`（按需重绘）。需基于 [`pdfLoader.ts`](../cross-platform/web/src/ai/pdfLoader.ts#L440) 的测试辅助逻辑实现正式版清理接口，且**不得销毁任何仍在引用中的 pdf.js 文档**（遵守 `acquirePdfDocument` / `release` 约束）。
- **[新增] 清理未使用的参考资料副本**（仅 Web / 移动端，修复 D8）：
  - 保留当前画板及任意离线草稿仍引用的副本；
  - 若检测到存在其他同源标签页处于打开状态，拒绝执行清理（防止误删另一标签页刚附上的参考文件）；
  - 执行前明确提示：旧已保存的 `.sumink` 文稿再次打开时可能需要重新选择已清理的参考文件。
- **[新增] 已授权的参考资料路径**（仅桌面端）：列出 `sumink.references.authorized` 并支持逐条撤销；撤销时必须同步清理内存注册表、`localStorage` 与 [`referenceStore.ts`](../cross-platform/web/src/ai/referenceStore.ts#L504) 的会话集合。
- **严禁事项**：不提供删除未保存草稿或调用 `storage.ts` `clear()` 的全局清空按钮。
- **[后续]** 离线草稿逐条列表（打开 / 导出 / 删除）、同目录转写记录 `sumink.transcripts.v1` 清理。

#### 8. 应用 › 关于与诊断（`about`）

- **[迁移] 核心引擎状态**：显示「Rust / WASM 核心就绪」，或在降级时显示「兼容模式」与完整 `fallbackReason`。
- **[新增] 运行环境与能力状态行**：应用版本与构建 Commit（由 `vite.config.ts` 注入）、运行平台（Tauri 桌面 / Web / PWA）、最近一次压感输入源（含 macOS 原生 `NSEvent` 桥接活跃状态）、低延迟 Canvas（`desynchronized`）支持、本地存储模式、ACP / Bridge / 系统钥匙串可用性。
- **[新增] 一键复制诊断信息**：调用 `ai.copyText`（走 `platform().writeClipboardText`），严格脱敏，**绝不包含** API Key、Bridge Token、服务 Base URL、本机路径与画板名称。

---

## 5. 入口路由、状态归属与安全重置规则

### 5.1 应用级导航控制器 `SettingsNavigator`

设置窗口从 `AiController` 中解耦，由新模块 `model/settingsNavigator.ts` 统一持有（在 `runtimeFor()` 创建后注入 `AiController`）：

```ts
export type SettingsSection =
  | 'input'
  | 'canvas'
  | 'document'
  | 'ai-modules'
  | 'ai-providers'
  | 'shortcuts'
  | 'storage'
  | 'about';

export type SettingsTarget =
  | { section: 'ai-modules'; module?: AIModule }
  | { section: 'ai-providers'; providerId?: string }
  | { section: Exclude<SettingsSection, 'ai-modules' | 'ai-providers'> };

export interface SettingsNavigator {
  open(target?: SettingsTarget): void; // 未指定 target：打开本次会话上次停留页，首次为 'input'
  close(): void;
  subscribe(listener: () => void): () => void;
  snapshot(): { open: boolean; target: SettingsTarget; request: number };
}
```

- 每次调用 `open()` 递增 `request`，保证重复请求同一 AI 卡片时仍会触发滚动定位。
- `ai.openSettings(target = { section: 'ai-modules' })` 转发至 `navigator.open(target)`；移除 `AiSnapshot.settingsOpen` 与 `App.tsx` 中的 `shortcutsOpen`。

### 5.2 全量入口与深链映射

| 入口 | 打开目标 |
| --- | --- |
| `AppMenu`「设置…」、`⌘,` / `Ctrl+,`、桌面原生菜单 `settings` | 上次停留页（首次 `书写与输入`） |
| `AppMenu`「快捷键…」、`?`、`⌘/` / `Ctrl+/`、桌面原生菜单 `shortcuts` | `快捷键` |
| `AiMenu`「AI 设置…」 | `功能与模型` |
| `AutoCheckMenu`（新增「检查设置…」） | `功能与模型` → 定位「自动检查」卡片 |
| [`AskPopover.tsx`](../cross-platform/web/src/ui/AskPopover.tsx#L131)、[`AskLayer.tsx`](../cross-platform/web/src/ui/AskLayer.tsx#L103) 与 `controller.ts`（第 573、799、858 行）各配置守卫 | 定位对应模块卡片 |
| 仅文案提示的 Toast（`controller.ts` 第 636、640、745、765 行）与 [`StatusBanner.tsx`](../cross-platform/web/src/ui/StatusBanner.tsx#L38) | 新增「前往设置」操作按钮，定位对应页/卡片 |
| 状态栏「兼容模式」芯片（仅降级时出现） | `关于与诊断` |

- **Tauri 原生菜单（[`menu.rs`](../cross-platform/apps/tauri/src-tauri/src/menu.rs)）**：保持现有 19 个 `MenuAction` 契约 ID 不变；`settings` 更名为「设置…」并移至 macOS 应用菜单 `Sumink` 下（Windows / Linux 置于「文件」菜单底部）；为 `shortcuts` 增加 `CmdOrCtrl+/` 快捷键。
- **设置打开时的按键处理**：由于设置打开期间画布会忽略键盘事件（[`input.ts`](../cross-platform/web/src/canvas/input.ts#L694)），设置弹窗自身需拦截 `⌘,`（关闭或保持）与 `⌘/`（切换至快捷键页），防止浏览器或宿主误响应。

### 5.3 按页隔离重置规则（修复 D1）

| 页面 | 重置动作与范围 | 绝不触碰 |
| --- | --- | --- |
| 书写与输入 / 画布与显示 / 文档与导出 | 「恢复本页默认设置」：删除/重置当前页对应的偏好键（防误触恢复为设备自动默认） | 全部 AI 配置；以及 `useAiGroups`（避免静默改变分块方式） |
| 功能与模型 | 「恢复本页默认设置」：重置自定义提示词、最大图片像素、分块方式、功能开关与思考强度 | 服务连接列表、已选模型、API Key、Bridge |
| 服务连接 | 独立危险操作「移除全部服务连接…」配明确警告确认：彻底删除所有服务在钥匙串/本地存储中的密钥（含本次会话未加载过的默认服务 Key），再按当前宿主能力恢复可用 ACP 预设 | Bridge 配置、提示词、通用偏好 |
| 快捷键 / 存储与数据 / 关于与诊断 | 不提供页面重置按钮 | — |

---

## 6. 数据模型与持久化设计

### 6.1 局部写入改造（修复 D5）

- 扩展 [`preferences.ts`](../cross-platform/web/src/model/preferences.ts) 的 `KeyValueStorage` 接口，增加可选 `removeItem?(key: string): void` 供按页重置删除键使用。
- 改造 `savePreferences` 为增量写入，仅写回本次实际变更的键：
  - 未动过 `palmRejection` 时不写入 `sumink.input.palmRejection`，保留设备默认推算与手写笔自动检测能力；
  - 多标签页各自修改不同偏好时互不覆盖。

### 6.2 Phase 2 新增偏好键

所有新增键在缺失或值非法时自动回退至现有默认行为，**旧版配置零迁移成本**：

| `localStorage` 键 | 可选值（加粗为默认） |
| --- | --- |
| `sumink.input.pressureFeel` | `off` / `soft` / **`standard`** / `firm` |
| `sumink.input.penEraserTip` | **`true`** / `false` |
| `sumink.input.penBarrel` | **`tip`** / `eraser` / `lasso` / `pan` |
| `sumink.canvas.gridStyle` | **`dots`** / `squares` / `lines` |
| `sumink.canvas.gridSpacing` | `16` / **`24`** / `32` |
| `sumink.export.pngScale` | `1` / **`2`** / `3` / `4` |
| `sumink.export.pngPadding` | `0` / **`24`** / `48` |
| `sumink.export.pngBackground` | **`white`** / `transparent` |
| `sumink.export.pdfPaper` | **`a4`** / `a5` / `letter` |
| `sumink.export.pdfLandscape` | `true` / **`false`** |
| `sumink.export.pdfMargin` | `18` / **`36`** / `54` |
| `sumink.export.includeNotes` | **`true`** / `false` |
| `sumink.export.siblingMarkdown` | **`true`** / `false` |

---

## 7. 代码改动与文件计划

| 类型 | 文件路径 | 说明 |
| --- | --- | --- |
| **新建（设置 UI）** | `cross-platform/web/src/ui/settings/` | `SettingsDialog.tsx`（壳层与侧栏）、各页组件（`InputPage.tsx`、`CanvasPage.tsx`、`DocumentPage.tsx`、`AiModulesPage.tsx`、`AiProvidersPage.tsx`、`ShortcutsPage.tsx`、`StoragePage.tsx`、`AboutPage.tsx`）、`BridgeCard.tsx`、`controls.tsx` |
| **新建（模型与工具）** | `model/settingsNavigator.ts`、`model/diagnostics.ts`、`ui/shortcuts.ts`；Phase 2：`platform/storageUsage.ts` | 深链导航、脱敏诊断采集、平台快捷键定义、存储用量与安全清理 |
| **退役** | `ui/SettingsDialog.tsx`、`ui/ShortcutsDialog.tsx` | 先将 `copy.shortcutsDialog.close` 迁至通用 `copy.actions.close`，因 [`AskHistoryPanel.tsx`](../cross-platform/web/src/ui/AskHistoryPanel.tsx) 与 [`NewFromReferenceDialog.tsx`](../cross-platform/web/src/ui/NewFromReferenceDialog.tsx) 共用了它 |
| **修改（Phase 1）** | `StatusBar.tsx`、`AppMenu.tsx`、`AiMenu.tsx`、`AutoCheckMenu.tsx`、`StatusBanner.tsx`、`Dialog.tsx`、`icons.tsx`、`copy.ts`、`copyTypes.ts`、`App.tsx`、`main.tsx`、`ai/controller.ts`、`ai/settings.ts`、`model/preferences.ts`、`model/store.ts`、`model/storage.ts`、`canvas/input.ts`、`styles/app.css`、`vite.config.ts`（注入版本与 Commit）、[`menu.rs`](../cross-platform/apps/tauri/src-tauri/src/menu.rs) | 统一设置壳层与首批 6 页、状态栏瘦身、入口深链、原生菜单、按页重置、修复 D1–D7 与 D9 |
| **修改（Phase 2）** | `canvas/input.ts`、`canvas/pressure.ts`、`canvas/renderer.ts`、`canvas/draw.ts`、`canvas/exportPng.ts`、`ai/pdfLoader.ts`、`platform/referenceCache.ts`、`ai/referenceStore.ts`、`ai/controller.ts` | 压感手感与试写区、笔尾/侧键与自动防误触、网格样式/间距、导出默认参数、存储与数据管理（修复 D8） |
| **文档同步** | [`AGENTS.md`](../AGENTS.md)、[`STAGE3_CONTRACT.md`](../cross-platform/contracts/STAGE3_CONTRACT.md) 及提及「AI 设置」的使用指南 | 同步菜单布局、新增偏好键与设置入口说明 |

---

## 8. 工程不变量与风险控制

- **低延迟笔迹热路径**：所有输入偏好仅在 `pointerdown` 落笔时读取一次，指针移动热路径绝不读取或触发 React 状态。
- **不破坏 Golden 基线**：Phase 1 与 Phase 2 均不改动 `sumink-core` / `sumink-wasm`，不改变笔迹几何与默认 PDF 输出。
- **不污染自动保存状态**：修改任何设置项都不是文档编辑，严禁递增 `editSeq` 或将 `fileDirty` 置脏；任何清理按钮严禁调用 `storage.ts` 的 `clear()`。
- **Toast 顶层可见性（修复 D3）**：当设置 `<dialog>` 打开时，将 `<Toasts />` 渲染在 `<dialog>` 内部，并隐藏外层画布上的副本，避免被 top layer 遮挡或被读屏器重复播报。
- **剪贴板与输入法**：所有复制操作统一经由 `ai.copyText`（内部走 `platform().writeClipboardText`），禁止直调 `navigator.clipboard`；弹窗及输入框处理 `Esc` / `Enter` 必须先用 `isImeKeyEvent` 过滤。
- **禁止隐式拉起外部进程**：打开设置任意页面或切换导航不得自动启动 `npx` ACP 代理或 Local Companion Bridge。

---

## 9. 分阶段实施路线、测试与验收

### 9.1 Phase 1：统一设置框架与状态栏瘦身（结构升级，无新偏好键）

**范围**

- 落地 `SettingsNavigator`、模块化 `ui/settings/` 壳层与首批 **6 个页面**（书写与输入[收敛现有项]、画布与显示[收敛现有项]、功能与模型、服务连接、快捷键、关于与诊断；暂不上「文档与导出」和「存储与数据」，避免空页上线）。
- 完成 `StatusBar` 精简（含降级「兼容模式」芯片与 `@container` 布局）、全量深链与 `menu.rs` 调整、按页安全重置，并修复 D1–D7 与 D9。

**测试与验收**

- Vitest（无 DOM 环境，逻辑下沉至纯模块）：
  - `settingsNavigator` 默认页、上次停留页与同卡片重复深链（`request` 自增）；
  - 各 AI 配置守卫精准打开对应模块卡片（同步更新 `controller.test.ts` 第 118 行）；
  - 各页面重置隔离性（确保不误删其他页偏好、服务连接、Bridge 与未加载的钥匙串 Key）；
  - `ui/shortcuts.ts` 所列全部快捷键经 `InputController` 分发校验；
  - `diagnostics.ts` 输出不包含任何敏感信息（Key / Token / URL / 路径 / 画板名）。
- Rust：`cargo test -p sumink-desktop` 验证菜单 ID 契约。
- 人工验收：`1200px` 宽屏、`680×520` 最小桌面窗口、iPad 竖屏、手机宽度；中文输入法组合态按 `Esc` 不关闭弹窗；强制触发 WASM 降级检查「兼容模式」芯片与原因展示。

### 9.2 Phase 2：高价值可调项补齐

**推荐实施顺序**

1. 压感响应（关闭/柔和/标准/偏硬）与内置试写区；
2. 笔尾橡皮擦、笔侧键与检测到手写笔自动开启防误触；
3. 网格样式（点格/方格/横线）与网格间距；
4. 「文档与导出」页（PNG / PDF 导出参数与同目录 `.md` 开关）；
5. 「存储与数据」页（空间概览、持久存储、PDF 缓存清理、参考资料副本回收 [D8]、桌面已授权路径撤销）。

**测试与验收**

- Vitest：
  - `standard` 压感输出与现有一致；零压感回退采样不会二次施加曲线；
  - 默认 PNG / PDF 导出不传额外选项，横向 PDF 单独覆盖测试；
  - 缓存清理绝不触碰 `documents` store、绝不删除当前画板或草稿在用副本、多标签页存在时安全中止；
  - 已授权路径撤销同时清理内存、`localStorage` 与会话集合。
- 硬件真机验证：Windows 带笔尾橡皮的手写笔、macOS 数位板（含原生压感桥接）、iPad Apple Pencil。

### 9.3 Phase 3：按需推进（后续单独立项）

离线草稿逐条管理列表、深色模式与纸张底色、快捷键自定义改键、自定义笔宽与压感曲线编辑器、macOS 桌面笔尾橡皮擦支持、参考面板默认停靠侧、Bridge 可选自启（默认关闭）。

### 9.4 校验命令

```bash
# 前端类型检查、单测与生产构建（在 cross-platform/web 执行）
npm run typecheck && npm test && npm run build

# Tauri 桌面端菜单与 IPC 回归（在 cross-platform 执行）
cargo test -p sumink-desktop
```

---

## 10. 已确认决策

| 编号 | 议题 | 确认结果 |
| --- | --- | --- |
| 10.1 | `⌘,` / `Ctrl+,` 默认打开哪一页 | 采用推荐方案：打开本次会话上次停留页，首次为「书写与输入」；`AiMenu`「AI 设置…」直达「功能与模型」 |
| 10.2 | 重置入口形式 | 采用推荐方案：按第 5.3 节按页重置；服务连接使用独立确认的「移除全部服务连接…」 |
| 10.3 | 交付节奏 | Phase 1 与 Phase 2 一次完成，八个页面同时上线；Phase 3 不在本次范围内 |

---

## 11. 实施结果

第 4、5、6 节的内容与 D1–D9 均已实现，没有改动 `sumink-core`、`sumink-wasm`、文件格式与 Golden 基线。实现时比计划更具体的几处：

- 当前笔画的采样与平滑抽到 `canvas/liveInk.ts`，画板与试写区共用；笔尾与侧键的判断在 `canvas/penButtons.ts`，导出默认值的换算在 `model/exportOptions.ts`。
- 清理参考资料副本时，除了当前画板与草稿在用的副本，还保留最近 10 分钟内添加的副本；浏览器无法判断是否有其他标签页，或有草稿读不出来时，同样拒绝执行。
- 撤销已授权路径时，如果 `localStorage` 写入失败，会提示该授权在重新打开后恢复，并收回 ACP Agent 沙箱里的副本。

代码审查后又修复了以下问题，均有回归测试：

- **确认弹窗**：`tauri-plugin-dialog` 在 Android 以外的 Tauri 端把 `window.confirm` 换成了异步函数，不等待结果就恒为真，点「取消」也会执行。所有确认改走 `ui/confirmAction.ts`，涉及恢复本页默认、移除服务、清理副本、清空画板、丢弃更改与启动时的草稿冲突。
- **钥匙串**：拒绝删除密钥时单独提示；「已移除全部服务连接」只在密钥确实删除后出现。
- **参考资料**：撤销路径时，已从画板移除、但复制进过 Agent 沙箱的文件也会收回。
- **服务连接**：模型列表返回时，如果该服务已改过连接或被移除，结果作废；更换 Bridge 后不再沿用上一台电脑的预设命令。
- **导出**：区分「画布为空」「只有便签但未包含便签」「PNG 生成失败」「PDF 生成失败」四种提示。
- **其他**：诊断信息能识别紧跟在任意标点后的路径；没有压感的触屏恒定上报的 `0.5` 不再被压感响应弯曲；打开设置等模态窗口时，粘贴的图片不会落到画布上；源码解压在其他 Git 仓库里时，构建信息不再误用那个仓库的提交号。

**已知限制**：旧版本只要改动任意一项偏好，就会把全部偏好写入 `localStorage`。因此旧版留下的「防误触：关」可能是用户的选择，也可能只是设备的默认值，两者无法区分。这里一律当作用户的选择，不会自动开启。这些用户可以手动打开防误触，或在「书写与输入」页恢复默认设置，之后在触屏上首次用笔仍会自动开启。

**仍需真机核验**（自动化测试与无头浏览器无法覆盖）：

- [ ] Windows 手写笔：笔尾橡皮擦与侧键的按键码；Android S Pen 与 Linux 手写笔同样核对。
- [ ] macOS 桌面端：数位板经原生 `NSEvent` 桥接的压感、Force Touch 触控板，以及试写区显示的压感来源。
- [ ] iPad + Apple Pencil：压感响应，首次用笔后自动开启防误触及其「撤销」。
- [ ] 各桌面系统的原生菜单：「设置…」与「快捷键说明」的位置和快捷键。
- [ ] macOS 桌面端：中文输入法组合态按 `Esc` 不关闭设置窗口。
- [ ] 桌面端：真实钥匙串下的「移除全部服务连接…」，以及撤销已授权路径。
- [ ] 桌面端与 iPad 应用：在系统确认弹窗里点「取消」，清空画板、丢弃更改、移除服务、恢复默认与清理副本均不执行。
- [ ] iPad 与手机实机上的窄屏布局。
