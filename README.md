# Sumink

手绘（数位板 / 手写笔）体验主导、AI 辅助的跨平台矢量手写白板（原名 Inkboard），专注于自然压感书写、数学推导、自由笔记、块级 AI 局部提问与整理检查、参考资料分屏阅读与矢量 PDF 导出。

基于 **纯 Rust 核心（`sumink-core`）→ WASM + Tauri v2 + React/TypeScript + 三层 Canvas 2D** 架构，同一套引擎覆盖 **macOS、Windows、Linux、iPadOS、Android 与 Web / PWA**。

## 核心功能

- **矢量手写与全平台压感**：
  - 向心 Catmull-Rom 增量样条平滑 + 逆时针压感轮廓非零填充，急转弯无破洞、缩放不锯齿；
  - 钢笔（三档笔宽 + 7 种预设墨水色 + 自定义颜色）、橡皮擦（4 档预设 + 连续滑块 + 保色切分）、套索 / 矩形框选、插入 / 删除空间、贴图与等比缩放；
  - **压感与防误触**：macOS Tauri 桌面端内置原生 `NSEvent` 压感桥接（支持 Wacom / 第三方数位板、随航 Apple Pencil 与 MacBook Force Touch 触控板）；macOS 浏览器支持 WebKit Force Touch；iPadOS / Windows / Android 支持标准 `PointerEvent`（Apple Pencil / Surface Pen / S-Pen）与高刷合并 / 预测采样，并提供防误触（仅笔写）开关。
- **`.sumink` v2 文件格式与矢量导出（向下兼容 `.inkboard`）**：
  - 开放 JSON 格式（见 [cross-platform/docs/sumink-format-v2.md](cross-platform/docs/sumink-format-v2.md)），新建与保存默认使用 `.sumink`，打开、拖放与系统文件关联向下兼容旧版 `.inkboard` v1/v2 文稿；`version: 2` 顶层可选扩展支持 `asks`（局部提问记录）、`notes`（画布便签）与 `context`（参考资料上下文与面板状态），空字段省略以保持旧文稿字节级兼容；
  - **自动保存**：已保存为文件的画板会在修改后自动写回原文件（桌面端按路径；Chromium 系浏览器按已授权的可写文件句柄），状态栏显示「已自动保存」；尚未保存为文件的内容只暂存在本机缓存，显示「草稿已暂存」。新建、打开或拖入其他画板前，会先写完待保存的修改，仍有内容未落到文件时弹出确认；
  - 支持导出整板 / 选区 PNG 与纯 Rust 矢量 PDF（A4 纵向，按块装页不截断公式，笔迹放大不模糊，原图嵌入）；矢量 PDF 与整板 PNG 均支持导出前景便签层，且允许纯便签画板直接导出。
- **五大独立 AI 模块（多后端混合配置）**：
  - **局部提问**：套索 / 框选后在选区右下角浮现悬浮操作胶囊（`[ ✦ 提问 | Σ 转 LaTeX | 🗑 ]`），按 `Q` / `⌘K` 触发提问；内置 4 个快捷芯片（解释这一步、检查推导、继续往下推、只给提示），支持留空直发与手写 `?` / 批注优先回答；请求期间展示淡紫匀速流光边框，完成后以非模态 MathML 浮窗呈现回答，支持轻追问、一键「钉在画布上」持久便签、AI 菜单「问答记录」检索定位，并与自动检查「对此块提问」联动；
  - **选区转 LaTeX**：由原独立拉框模式统一至选区操作胶囊与 `⇧⌘L`，提供原生 MathML 渲染预览小气泡（LaTeX 可直接修改）与原文 / `$…$` / `$$…$$` 一键复制；桌面与移动应用中的复制按钮写入系统原生剪贴板，复制失败会明确提示；
  - **全局转换**（整板分页 → Markdown，支持附带 L0 参考目录与术语参考，桌面端直接写入同目录 `.md`）、**分块识别**（本地几何分块 / AI 识别分块类型与分组）、**自动检查**（书写时串行多轮检查 + 画布红/黄框标注 + 原生 MathML 详情弹窗，支持关联参考资料上下文，全仓统一「忽略」操作）；
  - 五个模块各自独立选择 **OpenAI 兼容 API** 或 **本地 ACP Agent**（内置 Antigravity `agy acp`、Claude Code、Codex 与自定义 Agent，只读沙箱隔离）；
  - 通过 **Local Companion Bridge**（`sumink-bridge`）让浏览器与 iPadOS / Android 平板安全复用桌面端 ACP Agent 并免 CORS 转发 OpenAI API。
- **参考资料上下文与可调宽分屏参考面板**：
  - 支持新建空白笔记（`⌘N`）、在文件夹中新建空白笔记，以及基于参考文件（PDF / MD / TXT / TeX，默认同目录同名如 `paper.sumink`）或整个参考文件夹新建（`⇧⌘N`）；任意笔记均可随时在顶部参考胶囊增删、刷新或拖放关联参考资料；
  - 左侧（可切换右侧、可拖拽调宽、可折叠，窄屏自适应抽屉）只读参考面板：内置本地打包零 CDN 的 `pdfjs-dist`（目录、搜索、缩放、翻页与框选插图进画布）与 `markdown-it` + 原生 MathML 安全公式渲染；
  - 渐进式上下文供给：L0 本地清单与目录 → L1 当前阅读页高清图 / 命中片段 → L2 统一按需深查开关（OpenAI 兼容 API 内置 5 个只读工具循环；桌面 ACP 开放 `$TMPDIR/Sumink-ACP/docs/<doc-hash>/ref/` 隔离只读沙箱；局部提问默认开启、自动检查默认关闭；Companion Bridge 远程调用自动降级为 L0/L1）。

## 快速开始

### 环境准备

- Rust 工具链（stable，含 `rustup target add wasm32-unknown-unknown`）与 `wasm-pack`
- Node.js（建议 v20+）与 `npm`
- Tauri CLI v2（打包桌面端 / 移动端时需要，已包含在 `cross-platform/apps/tauri` 的 `devDependencies` 中）

### 1. Web / PWA 开发与测试

```bash
cd cross-platform/web
npm ci
npm run build:wasm   # 编译 crates/sumink-wasm -> web/src/wasm/pkg
npm run dev          # 启动本地开发服务器
npm run typecheck    # TypeScript 类型检查
npm test             # 运行前端与 WASM Golden 回归测试
npm run build        # 类型检查 + 生产构建 -> web/dist
```

### 2. Rust 核心测试与独立 Companion Bridge

```bash
cd cross-platform
cargo test --workspace --exclude sumink-wasm

# 独立启动 Local Companion Bridge（供网页 / iPad / Android 复用本机 ACP 与免 CORS 转发）
cargo run -p sumink-bridge            # 仅本机 127.0.0.1:18420
cargo run -p sumink-bridge -- --lan   # 局域网 0.0.0.0:18420 + Bearer Token 鉴权
```

### 3. Tauri v2 桌面端开发与打包

全新检出时先完成第 1 步的 `npm ci` 与 `npm run build:wasm`；之后每次改动 Rust 核心或 WASM 桥接层，打包前也要重新执行 `npm run build:wasm`（Tauri 打包只会重新构建前端，不会重编 WASM）。

```bash
cd cross-platform/apps/tauri
npm ci
npm run dev                      # 开发模式运行（自动拉起前端 5173）
npm run build -- --bundles app   # 仅打包 macOS .app
npm run build                    # 打包当前平台默认安装包
```

macOS 打包产物位于 `cross-platform/target/release/bundle/macos/Sumink.app`。更新 `/Applications/Sumink.app` 时建议先退出运行中的应用，再复制并执行 ad-hoc 重签名以保持稳定的应用标识（系统钥匙串保存 API Key 依赖该标识）：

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

### 4. 六平台 CI 构建

仓库提供手动触发的 GitHub Actions 工作流 [Build Sumink apps](.github/workflows/build-apps.yml)（`workflow_dispatch`），可基于同一份前端与 WASM 产物并行构建 Web/PWA、macOS、Windows、Linux、Android 与 iPadOS 六平台安装包。

## 文档导航

- 跨平台项目总览与快速开始：[cross-platform/docs/README.md](cross-platform/docs/README.md)
- 技术架构详解：[cross-platform/docs/architecture.md](cross-platform/docs/architecture.md)
- AI 能力与矢量 PDF 指南：[cross-platform/docs/ai-and-pdf-guide.md](cross-platform/docs/ai-and-pdf-guide.md)
- 桌面端、移动端与 Local Companion Bridge 指南：[cross-platform/docs/desktop-mobile-bridge-guide.md](cross-platform/docs/desktop-mobile-bridge-guide.md)
- `.sumink` v2 文件格式规范（兼容 `.inkboard`）：[cross-platform/docs/sumink-format-v2.md](cross-platform/docs/sumink-format-v2.md)
- 实施路线图：[cross-platform/docs/stage-roadmap.md](cross-platform/docs/stage-roadmap.md)
- 局部提问与参考资料设计计划：[docs/plans/2026-12-06-0203-sumink-ask-and-reference-plan.md](docs/plans/2026-12-06-0203-sumink-ask-and-reference-plan.md)
- 自动检查早期设计记录：[docs/auto-check.md](docs/auto-check.md)
- 开发约定与跨层标识（AI 编码代理与贡献者共用）：[AGENTS.md](AGENTS.md)
