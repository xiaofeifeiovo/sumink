# `.sumink` v2 文件格式规范（兼容 `.inkboard`）

本文档定义 Sumink（原 Inkboard）遵守的 **冻结 `.sumink` v2 JSON 文件格式**。该格式与历史上 macOS 原型使用的 `.inkboard` v1/v2 JSON 结构完全一致，由跨平台契约 `cross-platform/contracts/ARCHITECTURE_CONTRACT.md` 锁定，保证所有平台读写 100% 双向互通。

---

## 1. 基本约定

- **编码**：UTF-8 编码的标准 JSON 文档，默认文件扩展名为 `.sumink`（macOS UTI：`local.sumink.board`，MIME：`application/x-sumink+json`），打开时向下兼容旧版 `.inkboard` 文件。
- **画布坐标系**：浮点数画布单位（`f64`），原点位于左上角，**x 轴向右、y 轴向下**。
- **坐标与压力舍入规则（1/100 舍入）**：写入 `strokes[].points`（每个点的 `x, y, pressure`）、`images[].frame`（`x, y, width, height`）、`asks[].lastCompleteBounds`（`[x, y, width, height]`）以及 `notes[]`（`x, y, width`）时，统一按以下公式保留至 0.01 精度，以减小文件体积并使 diff 稳定：
  $$\text{round}_{100}(v) = \frac{\operatorname{round}(v \times 100.0)}{100.0}$$
- **规范化 UUID 格式与确定性排序**：
  - 所有笔画与图片共享同一 UUID 命名空间，序列化为标准 **大写连字符形式**（如 `550E8400-E29B-41D4-A716-446655440000`，与 Swift `UUID.uuidString` 完全一致）。
  - 扩展记录中的 `Identifier` 字段（如 `asks[].id`、`notes[].id`、`notes[].askId`、`context.roots[].id`、`context.items[].id`）拒绝空/纯空白字符串；若值为合法 36 字符 UUID，解码与规范化时同样统一转为大写连字符形式，自定义短标识（如 `ref_1`、`root_1`）则保持原样。
  - 凡表示集合的 ID 数组（`labels[].strokes`、`groups[].strokes`、`autoCheck.checks[].strokes`、`autoCheck.pages[].ids`），写入前必须按大写 UUID 字符串**字典序升序排序**；`labels` 数组本身再按每条记录首个笔画 ID 的字典序排序，确保同一画板重复保存字节稳定。

---

## 2. 顶层结构与完整字段参考

### 2.1 顶层对象

| 字段 | 类型 | 必填 | 默认/省略规则 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `version` | `integer` | 是 | 写入固定为 `2` | 文件格式版本号；读取时兼容 `1` 与 `2` |
| `strokes` | `StrokeRecord[]` | 是 | 空画板为 `[]` | 全部笔迹，按绘制顺序（Z-order 从下到上）排列 |
| `images` | `ImageRecord[]` | 否 | v1 无此字段；v2 写入为数组（可为空 `[]`） | 全部贴图，按层级从下到上排列，始终绘制在笔迹下方 |
| `labels` | `LabelRecord[]` | 否 | 为空时省略 | 单行或单图形的分块类型覆盖标签（本地计算模式「识别分块类型」产出） |
| `groups` | `LabelRecord[]` | 否 | 为空时省略 | AI 辅助分块产出的笔画分组与类型（`useGroups = true` 时生效） |
| `autoCheck` | `AutoCheckObject` | 否 | 为空状态时省略 | 自动检查开关、块级检查结果与固定页缓存（独立于撤销栈） |
| `asks` | `AskRecord[]` | 否 | 为空数组时省略 | 局部提问问答记录（多轮对话、引用来源与画布淡紫框锚点，独立于撤销栈） |
| `notes` | `PinnedNoteRecord[]` | 否 | 为空数组时省略 | 钉在画布上的 Markdown+LaTeX 便签卡片（独立于撤销栈，仅存源码不存光栅图） |
| `context` | `BoardContextRecord` | 否 | 默认空上下文时省略 | 关联参考资料清单、目录缓存与参考面板阅读状态（独立于撤销栈，不存文件正文或原始字节） |

### 2.2 `strokes[]`（笔迹记录）

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `id` | `string` (UUID) | 是 | 笔迹唯一标识（大写 UUID） |
| `width` | `number` | 是 | 名义笔宽（画布单位直径；预设为细 `1.6` / 中 `2.6` / 粗 `4.5`） |
| `points` | `number[]` | 是 | 扁平三元组 `[x0, y0, p0, x1, y1, p1, ...]`，长度至少为 `3`（否则解码丢弃）；压力 `p` 归一化至 `[0, 1]`，写入前经 1/100 舍入 |
| `color` | `string \| null` | 否 | sRGB 十六进制颜色 `#RRGGBB` 或 `#RRGGBBAA`。**不透明纯黑（`#000000`，alpha 255）写入时省略**；读取时缺失、为 `null` 或格式非法均回退为不透明纯黑 |

### 2.3 `images[]`（贴图记录）

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `id` | `string` (UUID) | 是 | 贴图唯一标识（大写 UUID，与笔迹共用 ID 空间） |
| `frame` | `[number, number, number, number]` | 是 | `[x, y, width, height]`（画布坐标，1/100 舍入）；解码时要求长度为 `4` 且 `width > 0 && height > 0`，否则跳过 |
| `data` | `string` (Base64) | 是 | 标准 Base64 编码的 PNG 或 JPEG 原始图像字节 |

### 2.4 `labels[]` 与 `groups[]`（分块标签 / AI 分组）

两者共用同一记录结构：

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `strokes` | `string[]` (UUID) | 是 | 组成该行/单元或分组的笔迹 ID 列表（写入时大写字典序排序） |
| `kind` | `string` | 是 | 块类型枚举：`text` / `formula` / `drawing` / `diagram` / `image` / `figure`。<br>**注意**：`groups` 仅接受 `text`、`formula`、`drawing`、`diagram` 四种类型，`image` 与 `figure` 在解码时忽略 |

### 2.5 `autoCheck`（自动检查状态）

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `enabled` | `boolean` | 是 | 当前文稿的自动检查开关状态 |
| `nextTag` | `integer` | 是 | 下一个分配的块编号计数（生成 `B1`、`B2`…，永不复用）；解码时需满足 `nextTag > 0` |
| `checks` | `BlockCheckRecord[]` | 是 | 各已检查块的 AI 判定记录 |
| `pages` | `FixedPageRecord[]` | 是 | 已完成转写并固定的历史页面列表（按页序排列） |

**`autoCheck.checks[]` 子字段**：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `tag` | `string` | 永久块号（如 `"B1"`、`"B12"`），绝不重新编号 |
| `strokes` | `string[]` (UUID) | 检查时该块包含的笔迹 ID 集合（大写字典序排序） |
| `reading` | `string` | AI 识别到的内容（含 LaTeX 公式），供详情弹窗核对是否误读 |
| `dismissed` | `boolean` | 是否已被用户点击「忽略」（隐藏警告/错误框直至重查） |
| `issues` | `CheckIssueRecord[]` | 问题列表（空数组表示无误） |

**`issues[]` 子字段**：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `severity` | `"warning" \| "error"` | 问题严重级别（`warning` 黄框 / `error` 红框） |
| `summary` | `string` | 一句话问题摘要 |
| `detail` | `string` | 详细说明（可包含 LaTeX 公式） |
| `related` | `string[]` | 关联块号列表（如 `["B1"]`，表示与该块矛盾或依赖） |

**`autoCheck.pages[]` 子字段**：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `ids` | `string[]` (UUID) | 固定时该页包含的全部笔迹与贴图 ID（大写字典序排序） |
| `rect` | `[number, number, number, number]` | `[x, y, width, height]`（画布坐标）；解码时要求长度为 `4` 且 `width > 0 && height > 0` |
| `tags` | `string[]` | 该页按阅读顺序排列的块号列表（如 `["B1", "B2"]`） |
| `markdown` | `string` | 带 `<!-- B1 -->` 块号注释的页面 Markdown 转写，供后续页与全局转换复用 |

### 2.6 `asks[]`（局部提问记录，可选扩展）

每个元素对应一次选区局部提问及其完整多轮对话（`sumink-core::store::AskRecord` / `contract.ts` `AskRecord`）：

| 字段 | 类型 | 必填 | 默认/省略规则 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `id` | `string` | 是 | — | 问答唯一标识（非空；36 字符 UUID 规范化为大写） |
| `strokeIds` | `string[]` (UUID) | 是 | 可为 `[]` | 提问时选中的笔迹 UUID 列表（规范化大写） |
| `imageIds` | `string[]` (UUID) | 是 | 可为 `[]` | 提问时选中的贴图 UUID 列表（规范化大写） |
| `lastCompleteBounds` | `[number, number, number, number]` | 是 | 1/100 舍入 | 选区最后一次完整存在时的包围盒 `[x, y, width, height]`（墨迹改动变为 `stale` 时冻结画布灰虚线框位置） |
| `status` | `"ready" \| "error" \| "interrupted"` | 是 | 写入绝不输出 `"pending"` | 请求状态。**持久化归一化**：若读入 `"pending"`（运行期序列化或崩溃残留），解码时通过 `#[serde(alias = "pending")]` 自动归一化为 `"interrupted"`，防止重开文稿时出现永久旋转的思考中状态 |
| `dismissed` | `boolean` | 是 | — | 是否已被用户点击「忽略」或钉为便签后隐藏画布淡紫框（记录仍保留于「问答记录」） |
| `unread` | `boolean` | 否 | `undefined` 时省略 | 回答返回时浮窗处于关闭状态则标为 `true`（徽章显示未读点） |
| `errorMessage` | `string` | 否 | 为 `null`/无时省略 | 失败时的简要错误提示 |
| `model` | `string` | 否 | 无时省略 | 生成当前回答的模型 ID |
| `turns` | `AskTurnRecord[]` | 是 | — | 按时间顺序排列的对话轮次列表 |
| `createdAt` | `number` | 是 | — | 创建时间戳（毫秒） |
| `updatedAt` | `number` | 是 | — | 最近更新时间戳（毫秒） |

**`asks[].turns[]` 子字段**：

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `role` | `"user" \| "assistant"` | 是 | 发言角色 |
| `content` | `string` | 是 | 提问文字（可为空字符串，表示直接针对手写 `?` 或解释选区）或 Markdown + LaTeX 回答正文 |
| `createdAt` | `number` | 是 | 本轮时间戳（毫秒） |
| `citations` | `Citation[]` | 否 | 回答引用的参考资料出处（为空数组时省略）：`{ refId: string, page?: number, section?: string }` |

### 2.7 `notes[]`（画布便签，可选扩展）

保存用户通过 **「钉在画布上」** 生成的持久化便签（`PinnedNoteRecord`）。便签**仅存储 Markdown + LaTeX 源码**，导出 PDF / PNG 时才临时光栅化，绝不向 `images[]` 写入冗余图片：

| 字段 | 类型 | 必填 | 默认/省略规则 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `id` | `string` | 是 | — | 便签唯一标识（非空；UUID 规范化大写） |
| `askId` | `string` | 否 | 无时省略 | 关联的 `asks[].id`（同一提问再次钉在画布上时幂等更新该便签，也用于「定位原墨迹」） |
| `x` | `number` | 是 | 1/100 舍入 | 画布左上角 X 坐标 |
| `y` | `number` | 是 | 1/100 舍入 | 画布左上角 Y 坐标 |
| `width` | `number` | 是 | 1/100 舍入 | 便签宽度（画布单位，默认 `320`，拖拽范围 `200–960`；高度由渲染内容自适应） |
| `title` | `string` | 是 | — | 便签标题（通常取首问前 24 字，空则回退「AI 便签」） |
| `markdown` | `string` | 是 | — | Markdown + LaTeX 正文源码 |
| `collapsed` | `boolean` | 是 | — | 是否处于折叠态（折叠时画布与导出均显示标题 + 首行摘要） |
| `createdAt` | `number` | 是 | — | 创建时间戳（毫秒） |
| `updatedAt` | `number` | 是 | — | 最近更新时间戳（毫秒） |

### 2.8 `context`（参考资料上下文，可选扩展）

保存当前笔记关联的参考资料来源、缓存目录与阅读面板状态（`BoardContextRecord`）。**绝不内嵌参考文件原始字节或全文正文**，确保 `.sumink` 文件轻量：

| 字段 | 类型 | 必填 | 默认/省略规则 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `roots` | `ReferenceRoot[]` | 否 | 默认 `[]` | 用户挂载的文件/文件夹根：`{ id, kind: "file" \| "folder", name, path? }` |
| `items` | `ReferenceItemRecord[]` | 否 | 默认 `[]` | 展开后的参考文件条目列表 |
| `activeRefId` | `string` | 否 | 无时省略 | 当前参考面板聚焦的资料 `id`（如 `"ref_1"`） |
| `activePage` | `number` | 否 | 无时省略 | PDF 当前阅读页码（1 起，作为 L1 阅读焦点） |
| `activeAnchor` | `string` | 否 | 无时省略 | Markdown / 文本当前阅读锚点（如 `"L42"`） |
| `panelOpen` | `boolean` | 否 | 未展开时省略 | 参考资料分屏面板是否展开 |
| `panelSide` | `"left" \| "right"` | 否 | 默认 `"left"` 时省略 | 面板停靠侧 |
| `panelWidth` | `number` | 否 | 未自定义时省略 | 面板宽度（CSS 像素） |

**`context.items[]` 子字段**：

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `id` | `string` | 是 | 资料稳定标识（如 `"ref_1"`，同时用于 AI 引用与 L2 工具参数） |
| `name` | `string` | 是 | 文件名 |
| `kind` | `"pdf" \| "markdown" \| "text"` | 是 | 资料类型（`.pdf` → `pdf`；`.md`/`.markdown` → `markdown`；`.txt`/`.tex` → `text`） |
| `sourceKind` | `"file" \| "folder"` | 是 | 来源是单文件还是文件夹扫描 |
| `path` | `string` | 否 | 桌面端优先存相对于当前 `.sumink` 所在目录的相对路径（便于整目录迁移），不可相对表达时存绝对路径；Web/移动端省略 |
| `relativePath` | `string` | 否 | 文件夹扫描时相对于 `root` 的 `/`-分隔子路径（用于刷新目录时稳定保留 `refId`） |
| `sha256` | `string` | 否 | 文件内容 SHA-256 十六进制摘要（用于变更检测及浏览器 IndexedDB `references` 字节查找键） |
| `size` | `number` | 否 | 文件字节数 |
| `pageCount` | `number` | 否 | PDF 总页数 |
| `charCount` | `number` | 否 | 可见字数（去除空白） |
| `outline` | `ReferenceOutline[]` | 否 | 缓存目录（为空时省略）：`{ title: string, page?: number, line?: number }`，即使原文件离线缺失仍可读目录 |

---

## 3. 带注释的完整 JSON 示例

```json
{
  "version": 2,
  "strokes": [
    {
      "id": "A1B2C3D4-1111-4222-8333-444455556666",
      "width": 2.6,
      "points": [120.5, 84.25, 0.58, 121.48, 84.3, 0.62, 122.5, 84.4, 0.6]
    },
    {
      "id": "B2C3D4E5-2222-4333-8444-555566667777",
      "width": 2.6,
      "color": "#1D4ED8",
      "points": [140.0, 128.75, 0.6, 152.35, 128.9, 0.65]
    }
  ],
  "images": [
    {
      "id": "C3D4E5F6-3333-4444-8555-666677778888",
      "frame": [420.0, 60.5, 320.0, 240.0],
      "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    }
  ],
  "labels": [
    {
      "strokes": [
        "B2C3D4E5-2222-4333-8444-555566667777"
      ],
      "kind": "formula"
    }
  ],
  "groups": [
    {
      "strokes": [
        "A1B2C3D4-1111-4222-8333-444455556666",
        "B2C3D4E5-2222-4333-8444-555566667777"
      ],
      "kind": "formula"
    }
  ],
  "autoCheck": {
    "enabled": true,
    "nextTag": 2,
    "checks": [
      {
        "tag": "B1",
        "strokes": [
          "A1B2C3D4-1111-4222-8333-444455556666",
          "B2C3D4E5-2222-4333-8444-555566667777"
        ],
        "reading": "$$E = mc^2$$",
        "dismissed": false,
        "issues": []
      }
    ],
    "pages": [
      {
        "ids": [
          "A1B2C3D4-1111-4222-8333-444455556666",
          "B2C3D4E5-2222-4333-8444-555566667777",
          "C3D4E5F6-3333-4444-8555-666677778888"
        ],
        "rect": [96.0, 36.0, 668.0, 288.0],
        "tags": ["B1"],
        "markdown": "<!-- B1 -->\n$$E = mc^2$$"
      }
    ]
  }
}
```

> **说明**：上例第一笔省略了 `color` 字段，表示不透明黑色（`#000000`）；第二笔带有 `"color": "#1D4ED8"`（预设蓝色）。

---

## 4. 关键兼容与修剪规则

### 4.1 v1 向后兼容

- 早期 `version: 1` 文件仅含 `version` 与 `strokes`（无 `images`、`labels`、`groups`、`autoCheck` 且笔迹不含 `color`）。
- 所有解码器必须无缝打开 v1 文件：缺失的 `images` 视为空数组，缺失的 `color` 视为不透明黑色，重新保存时自动升级写入 `version: 2`。

### 4.2 颜色编码与解析规则

- **写入**：
  - 若 `color == (0, 0, 0, 255)`（不透明纯黑），`color` 字段**必须省略**（不写 `"#000000"`），保持与不含颜色的旧版 v2 文件完全向后兼容。
  - 其他不透明色（`alpha == 255`）写为大写 6 位 `#RRGGBB`（如 `#1D4ED8`）。
  - 半透明色（`alpha < 255`）写为大写 8 位 `#RRGGBBAA`。
- **读取**：
  - 去除首尾空白，允许省略前导 `#`，接受 6 位（alpha 补 `255`）或 8 位十六进制数字（大小写不敏感）。
  - 缺失、`null` 或无法解析时一律静默回退为不透明纯黑 `#000000`，不抛解码错误。

### 4.3 失效 ID 修剪规则（Stale ID Pruning）

由于用户可能擦除、删除笔迹或删去贴图，读写时必须对引用 ID 的元数据执行确定性清理（令 `presentStrokes` 为当前存活笔迹 ID 集合，`presentAll` 为当前存活笔迹与贴图 ID 并集）：

1. **`labels`（严格全集匹配）**：
   - 只要某条记录的 `strokes` 为空、包含**任意一条**已不存在的笔迹 ID（`!strokes.isSubset(of: presentStrokes)`），或 `kind` 非法，即整条丢弃。
   - 清理后无剩余记录时，写入时省略 `labels` 键。
2. **`groups`（交集收缩）**：
   - 仅保留 `kind ∈ {text, formula, drawing, diagram}` 的记录，并将 `strokes` 与 `presentStrokes` 取交集（`restricted(to: presentStrokes)`）。
   - 取交集后为空的组丢弃；清理后无剩余组时，写入时省略 `groups` 键。
3. **`autoCheck`（非空交集保留）**：
   - `checks` 中与 `presentStrokes` **完全不相交**（`isDisjoint`）的记录丢弃；只要仍有至少一笔存活就予以保留，供自动检查识别为「已修改的块」。
   - `pages` 中与 `presentAll` **完全不相交**（`isDisjoint`）或 `rect` 无效的固定页丢弃。
   - 若清理后满足 `!enabled && checks.isEmpty && pages.isEmpty`（即 `isEmpty`），写入时省略 `autoCheck` 键。

### 4.4 扩展字段（`asks` / `notes` / `context`）的空值省略与单条错误隔离

1. **空字段省略与字节兼容**：当 `asks` 为空、`notes` 为空且 `context` 为 `None` 或等同于默认空结构（`BoardContextRecord::default()`）时，编码器**不写入**对应顶层键，确保不含扩展数据的画板与旧版 `.sumink` v2 编码结果字节完全一致。
2. **单条错误隔离（Per-record Fault Isolation）**：`sumink-core::store` 对 `asks`、`notes`、`turns`、`citations`、`context.roots`、`context.items`、`context.items[].outline` 以及 `context` 整体采用容错反序列化——若某条扩展记录被手工改坏或字段类型不合法，仅跳过该坏条目并输出警告日志，**绝不会导致整份白板文稿无法打开**。
3. **`pending -> interrupted` 自动归一化**：任何以 `"status": "pending"` 落盘的局部提问记录在解码时均自动映射为 `"interrupted"`，重新编码时绝不写出 `"pending"`。

---

## 5. 跨版本无损互通保证

跨平台版对 `.sumink` / `.inkboard` v2 提供**端到端无损兼容承诺**：

- **保留未知/扩展业务状态**：打开一份包含完整 `labels`、`groups`、`autoCheck`、`asks`、`notes`、`context` 数据的 `.sumink` 或历史 `.inkboard` 文稿时，`sumink-core`（`decode_full` / `encode_full`）会完整解码并在内存中保留全部状态。
- **编辑后再保存不丢数据**：用户在增删笔迹、平移内容或贴图后重新保存为 `.sumink` 时，除按 §4.3 规则清理已彻底删除的失效引用外，所有未受影响的 `autoCheck` 开关、块级判定、已忽略标记、固定页 Markdown，以及局部提问 `asks`、画布便签 `notes` 与参考上下文 `context` 均原样写回，保持跨平台与历史文稿无损互通。
- **旧版软件重存兼容说明**：未升级的旧版 Sumink / Inkboard 解码器在读取含 `asks`/`notes`/`context` 的 `version: 2` 文件时会静默忽略未知顶层字段，画板笔迹、贴图、分块与 `autoCheck` 均可正常打开；但需注意**若用旧版软件重新覆盖保存**，旧版不会写回其不认识的 `asks`/`notes`/`context` 字段，建议统一使用最新版本编辑含问答与参考上下文的文稿。
