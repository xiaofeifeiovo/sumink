# Sumink 跨平台版（方案 A2）

Sumink（原 Inkboard）是一款轻量、低延迟的跨平台矢量手写白板，专注于手绘（数位板）体验、数学推导、自由笔记、AI 辅助整理检查与矢量 PDF 导出。本目录（`cross-platform/`）实现基于 **方案 A2（Rust 核心 → WASM + Native FFI / Tauri v2）** 的跨平台版本，以同一套纯 Rust 核心引擎覆盖 **macOS、Windows、Linux、iPadOS、Android 与 Web / PWA** 全部六端体验。

---

## 项目愿景与目标平台

| 目标平台 | 运行形态 | 核心桥接与 AI 能力 | 实施阶段 |
| :--- | :--- | :--- | :--- |
| **Web / PWA**（桌面与平板浏览器） | 现代浏览器 / 离线 PWA | `sumink-core` → `sumink-wasm`（WASM）+ OpenAI API / Companion Bridge | Stage 1 – 3（✅ 已完成） |
| **macOS / Windows / Linux** | Tauri v2 原生桌面应用 | 原生链接 `sumink-core` + `sumink-acp` 子进程 + 系统钥匙串 + 内置 `sumink-bridge` | Stage 3（✅ 已完成） |
| **iPadOS / Android** | PWA（添加到主屏幕）或 Tauri v2 Mobile 原生包 | WASM / Tauri Mobile 原生链接 + Web Share / 触控笔防误触 + Companion Bridge | Stage 3（✅ 已完成） |

---

## 版本演进说明

早期仓库根目录的纯 Swift / AppKit macOS 原型已完成其参考使命并从代码库中移除，目前 macOS 与其余五端统一由 `cross-platform/` 构建，并继续保留以下兼容与回归保障：

- **`.sumink` / `.inkboard` v1/v2 格式 100% 互通**：跨平台版严格遵守冻结的 `.sumink` v2 JSON 规范（见 [sumink-format-v2.md](./sumink-format-v2.md)），新建与保存默认使用 `.sumink`，向下兼容打开 `.inkboard`，并无损读写笔迹颜色、贴图、分块标签、AI 分组、`autoCheck` 以及顶层可选扩展 `asks`（局部提问）、`notes`（画布便签）与 `context`（参考资料上下文）。
- **Golden 回归基线持续生效**：根目录 `test/` 下的真实手写样本与 `cross-platform/golden/fixtures/` 冻结基线继续作为 Rust 与 WASM 自动化测试的校验依据。

---

## 全阶段完成进度

| 阶段 | 核心内容 | 状态 |
| :--- | :--- | :--- |
| **Stage 0** | 架构契约冻结、Swift Golden 基线提取、纯 Rust `sumink-core` 算法对齐与 Golden 回归测试 | ✅ 已完成 |
| **Stage 1** | `sumink-wasm` 桥接与全功能 Web / PWA 手写白板（压感笔迹、橡皮擦、套索/框选、插入空间、贴图、分块叠加层、`.sumink`/`.inkboard` 读写、PNG 导出、离线持久化） | ✅ 已完成 |
| **Stage 2** | 跨平台 AI 能力（四大独立模块：局部转换 LaTeX、全局转换 Markdown、分块识别/AI 分组、书写自动检查与原生 MathML 详情弹窗；多服务 OpenAI 兼容 API）与纯 Rust 矢量 PDF 导出 | ✅ 已完成 |
| **Stage 3** | 纯 Rust ACP 客户端（`sumink-acp`）、Local Companion Bridge（`sumink-bridge`）、Tauri v2 桌面端（原生文件关联、同目录 `.md`、系统钥匙串、原生菜单与 PDF 导出）与 iPadOS / Android 移动端适配 | ✅ 已完成 |

AI 与 PDF 详见 [ai-and-pdf-guide.md](./ai-and-pdf-guide.md)，桌面端、移动端与桥接配对详见 [desktop-mobile-bridge-guide.md](./desktop-mobile-bridge-guide.md)，完整里程碑与验收清单见 [stage-roadmap.md](./stage-roadmap.md)。

---

## 核心能力一览（Stage 1 – Stage 3）

- **纯 Rust 核心与 Golden 对齐（`sumink-core` & `sumink-wasm`）**：
  - 向心 Catmull-Rom 增量平滑、逆时针压感轮廓几何与紧凑 `Float64Array` 命令流、全部矢量编辑算子、矢量分块与 `PageAssembler` 装页、`.sumink`/`.inkboard` v1/v2 无损读写（含 `asks`/`notes`/`context` 扩展与单条错误隔离）；
  - `auto_check.rs`（自动检查状态机、固定/开放页、解析与冻结提示词）、`latex_mathml.rs`（零依赖 LaTeX → 原生 MathML）与 `pdf.rs`（纯 Rust 矢量 PDF 1.4 生成器，支持前景 `overlayImages` 便签层，WASM 与原生双端通用）。
- **五大独立 AI 模块、局部提问与参考资料分屏**：
  - 局部提问（选区操作胶囊、淡紫匀速流光框、4 快捷芯片与手写 `?` 优先、多轮追问、问答记录与可钉在画布上的便签卡片）、选区转 LaTeX（原生 MathML 预览气泡与三键复制）、全局转换（画板 → Markdown，桌面端直接写同目录 `.md`）、分块识别（识别分块类型 / AI 识别分块）、自动检查（串行多轮上下文 + 画布标记 + 原生 MathML 详情弹窗与「对此块提问」联动），五个模块各自独立选择服务连接、模型与思考强度。
  - **参考资料上下文与左侧可调宽分屏面板**：支持挂载 `.pdf`/`.md`/`.markdown`/`.txt`/`.tex` 文件或文件夹（基于 `pdfjs-dist` 离线渲染与 `markdown-it` + MathML 安全排版，支持 PDF 框选插图）；通过 L0 目录地图 / L1 聚焦证据 / L2 按需深查（OpenAI 5 只读工具循环或桌面 ACP 每文档只读沙箱）渐进赋能 AI。
  - 同时支持 **OpenAI 兼容 API** 与 **本地 ACP Agent（`sumink-acp`：Antigravity `agy acp`、Claude Code ACP、Codex ACP 及自定义 Agent）**，每会话只读沙箱白名单隔离，`npx` 预设防意外下载。
- **Tauri v2 桌面/移动端与 Local Companion Bridge（`sumink-bridge` & `apps/tauri`）**：
  - 桌面端支持 `.sumink`/`.inkboard` 文件双击关联、原生文件与图片拖放（`read_image_bytes`）、参考资料安全扫描与零信任路径授权、系统原生菜单栏、同目录 `.md` 落盘、原生 Rust 矢量 PDF 导出、系统钥匙串（macOS Keychain / Windows Credential Manager / Linux Secret Service）与免 CORS HTTP 直连。
  - 内置与独立 CLI 双模式 **Local Companion Bridge**（默认仅监听 `127.0.0.1:18420`，可选 `--lan` 局域网模式 + 64 位十六进制 Bearer Token 恒定时间鉴权），让浏览器与 iPadOS / Android 平板安全调用电脑端 ACP Agent（参考资料自动降级为 L0/L1）并免 CORS 转发 OpenAI API。
  - 移动端支持 PWA 开箱即用（Apple Pencil / S-Pen 压感与防误触、IndexedDB v3 离线文档与参考缓存、Service Worker `sumink-shell-v2`、Web Share 原生分享）及 Tauri v2 Mobile（`#[cfg_attr(mobile, tauri::mobile_entry_point)]`）原生打包。

---

## 快速开始

### 1. 环境准备

- **Rust 工具链**（建议最新 stable）：通过 [rustup](https://rustup.rs/) 安装，并添加 WASM 目标：
  ```bash
  rustup target add wasm32-unknown-unknown
  ```
- **wasm-pack**：
  ```bash
  cargo install wasm-pack
  ```
- **Node.js**（建议 v20 LTS 或以上）与 `npm`。
- **Tauri CLI v2**（构建桌面端或移动端时需要）：
  ```bash
  cargo install tauri-cli --version "^2"
  ```

### 2. 运行全量 Rust 测试（核心、Golden、ACP 与 Bridge）

在 `cross-platform/` 目录执行：

```bash
cd cross-platform
cargo test --workspace
```

该命令将运行全部 Rust workspace crate 测试：
- `sumink-core` 单元测试与 Stage 0 / Stage 2 Golden 回归测试（含 `test/` 下 5 份真实样本）；
- `sumink-acp` 协议、预设探测、进程池与离线 Mock Agent 自动化测试；
- `sumink-bridge` 鉴权、CORS 预检、ACP 桥接与 OpenAI 代理端到端测试。

### 3. 编译 WASM 并启动 Web / PWA 开发与测试

```bash
cd cross-platform/web
npm install
npm run build:wasm  # 编译 crates/sumink-wasm -> web/src/wasm/pkg
npm run dev         # 启动本地 Web / PWA 开发服务器
npm run typecheck   # TypeScript 严格类型检查
npm test            # 运行前端、AI Mock HTTP、Bridge 客户端、AutoChecker 与 WASM Golden 测试
npm run build       # 类型检查并构建生产静态资源（含 PWA Service Worker）
```

> `web/src/wasm/pkg/` 已加入 `.gitignore`，全新检出仓库后请先执行一次 `npm run build:wasm`。

### 4. 运行独立 Local Companion Bridge（命令行模式）

```bash
cd cross-platform

# 仅本机 127.0.0.1:18420 监听（供本机浏览器调用桌面 ACP Agent / 免 CORS 代理）
cargo run -p sumink-bridge

# 启用局域网监听 0.0.0.0:18420（供同一 Wi-Fi 下的 iPad / Android 配对连接）
cargo run -p sumink-bridge -- --lan
```

### 5. 启动或打包 Tauri v2 桌面端与移动端

```bash
cd cross-platform/apps/tauri

# 桌面端开发与打包（macOS / Windows / Linux）
cargo tauri dev
cargo tauri build

# iOS / iPadOS（需 macOS + Xcode + iOS Rust targets）
cargo tauri ios init
cargo tauri ios dev

# Android（需 Android SDK / NDK + Android Rust targets）
cargo tauri android init
cargo tauri android dev
```

详细系统依赖、ACP 登录与 Bridge 配对步骤请参阅 [desktop-mobile-bridge-guide.md](./desktop-mobile-bridge-guide.md)。

---

## 目录结构

```text
cross-platform/
├── Cargo.toml                           # Rust Workspace（sumink-core / wasm / acp / bridge / tauri）
├── contracts/
│   ├── ARCHITECTURE_CONTRACT.md         # Stage 0 / Stage 1 跨平台架构契约
│   ├── STAGE2_CONTRACT.md               # Stage 2 AI 管线与矢量 PDF 导出契约
│   └── STAGE3_CONTRACT.md               # Stage 3 ACP / Bridge / Tauri v2 IPC 契约
├── golden/                              # 冻结 Golden 回归基线夹具与 Schema
│   ├── fixtures/
│   │   ├── core-vectors-golden.json     # Stage 0 核心几何与算子 Golden 基线
│   │   ├── real-samples-golden.json     # test/ 下 5 份真实样本分块与装页基线
│   │   └── stage2-vectors-golden.json   # Stage 2 自动检查、MathML 与 PDF 布局基线
│   └── schema/                          # JSON Schema 定义
├── crates/
│   ├── sumink-core/                     # 纯 Rust 核心引擎（零 UI / OS 依赖）
│   │   └── src/
│   │       ├── smoother.rs / geometry.rs / ops.rs / layout.rs / pages.rs / store.rs / types.rs
│   │       ├── auto_check.rs            # 自动检查状态机、分页、回复/分块解析与冻结提示词
│   │       ├── latex_mathml.rs          # 纯 Rust 零依赖 LaTeX -> 原生 MathML 渲染器
│   │       └── pdf.rs                   # 纯 Rust 矢量 PDF 1.4 生成器（WASM & 原生共用）
│   ├── sumink-wasm/                     # wasm-bindgen 桥接层（向 Web 暴露 InkEngineApi）
│   ├── sumink-acp/                      # 纯 Rust 通用 ACP 客户端（stdio JSON-RPC、预设、进程池、只读沙箱白名单）
│   └── sumink-bridge/                   # Local Companion Bridge 受鉴权 REST 服务与独立 CLI
├── apps/
│   └── tauri/                           # Tauri v2 桌面端与移动端统一壳层
│       ├── tauri.conf.json              # 应用标识、窗口、.sumink/.inkboard 文件关联与打包配置
│       └── src-tauri/                   # 原生 Rust IPC（钥匙串、参考扫描/沙箱/图片、原生 PDF、文件/菜单、ACP 与内置 Bridge）
├── web/                                 # 六端共享前端（React + TypeScript + 分屏工作区 + 三层 Canvas 2D + PWA）
│   └── src/
│       ├── wasm/                        # 冻结契约 contract.ts、WASM 适配器与 pkg/
│       ├── platform/                    # 平台抽象层（Web/PWA、IndexedDB v3、Tauri IPC 与原生拖放）
│       ├── ai/                          # 五模块设置、OpenAI/ACP 路由、局部提问、参考资料 L0/L1/L2、toolHarness 与 AutoChecker
│       └── ui/                          # 中文文案契约 copyTypes.ts / copy.ts、提问/便签层、参考分屏面板与交互组件
└── docs/                                # 跨平台设计文档（本目录）
    ├── README.md                        # 项目总览与快速开始（本文件）
    ├── ai-and-pdf-guide.md              # 五大 AI 模块、局部提问、参考资料与矢量 PDF 导出指南
    ├── desktop-mobile-bridge-guide.md   # Stage 3 桌面端、移动端与 Local Companion Bridge 指南
    ├── architecture.md                  # 方案 A2 六端完整技术架构
    ├── sumink-format-v2.md              # 冻结的 .sumink v2 JSON 文件格式权威规范
    └── stage-roadmap.md                 # 分阶段实施路线图（Stage 0 – Stage 3，全部完成）
```

---

## 文档导航

- [桌面端、移动端与 Local Companion Bridge 使用指南（Stage 3）](./desktop-mobile-bridge-guide.md)
- [AI 能力、参考资料与矢量 PDF 导出指南](./ai-and-pdf-guide.md)
- [技术架构详解（方案 A2）](./architecture.md)
- [`.sumink` v2 文件格式规范](./sumink-format-v2.md)
- [分阶段路线图（Stage 0 – Stage 3）](./stage-roadmap.md)
- [Stage 0/1 架构契约（英文参考）](../contracts/ARCHITECTURE_CONTRACT.md)
- [Stage 2 技术契约（英文参考）](../contracts/STAGE2_CONTRACT.md)
- [Stage 3 技术契约（英文参考）](../contracts/STAGE3_CONTRACT.md)
