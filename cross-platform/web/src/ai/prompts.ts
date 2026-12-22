/**
 * Prompt builders of macOS `AutoCheckPrompts` (the constant parts come from `engine.aiPrompts()`).
 * Wording is frozen: the answer formats are a contract with the reply parsers.
 */
import type { AiPromptBundle } from '../wasm/contract';

const tagList = (tags: readonly string[]) => tags.join('、');

export function blockComment(tag: string): string {
  return `<!-- ${tag} -->`;
}

/** Text right before a block image ("B3："). */
export function blockLabel(tag: string): string {
  return `${tag}：`;
}

/** After a re-sent block image: the earlier verdict as an answer-format JSON object. */
export function previousVerdict(json: string): string {
  return `此块之前的检查结果：${json}`;
}

/**
 * Before the pictures sent as context with a conversation or page request (`added`: pasted after
 * the conversation started). Not part of the frozen bundle: nothing in the answer depends on it.
 */
export function picturesIntro(count: number, added: boolean): string {
  return `以下是当前页${added ? '新增' : '附带'}的贴图（可能是题目、原文、参考答案或资料），共 ${count} 张，仅作上下文。不要检查贴图中的文字，也不要为贴图输出结果；请结合贴图内容判断手写块是否有误，例如抄错条件、漏译或与原文不符。`;
}

/** Text right before a picture ("贴图 1："). */
export function pictureLabel(number: number): string {
  return `贴图 ${number}：`;
}

export function checkBlock(tag: string): string {
  return `下面图片是新写完的块 ${tag}。请只判断 ${tag}，按上述 JSON 格式输出结果：`;
}

export function recheckBlock(tag: string, later: readonly string[]): string {
  const other = later.filter((t) => t !== tag);
  if (other.length === 0) {
    return `块 ${tag} 已经修改或补充了内容，它之前的版本和检查结果全部作废。下面图片是 ${tag} 的最新内容。请只重新判断 ${tag}，按上述 JSON 格式输出结果：`;
  }
  const laterList = tagList(other);
  const targets = tagList([tag, ...other]);
  return `块 ${tag} 已经修改或补充了内容，它之前的版本和检查结果全部作废。下面图片是 ${tag} 的最新内容。请根据新图片重新判断 ${tag}，并结合这一改动重新判断本对话中之前发过图片的后续块 ${laterList}（它们之前的检查结果也作废）。将 ${targets} 全部写入 JSON 的 blocks 数组并按上述格式输出：`;
}

export function recheckFrom(tags: readonly string[], changed: readonly string[]): string {
  const list = tagList(tags);
  const edited = changed.length === 0 ? '' : `其中 ${tagList(changed)} 在上次检查后修改过或尚未检查；`;
  return `下面按阅读顺序给出当前页从 ${tags[0] ?? ''} 起各块的最新内容（每张图片前标有块号）。${edited}这些块之前的检查结果全部作废（前面的块改了，后面的块的前提也可能随之改变）。请结合上文重新判断 ${list}，将它们全部写入 JSON 的 blocks 数组并按上述格式输出：`;
}

export function checkPage(tags: readonly string[]): string {
  if (tags.length === 0) return '下面图片是当前页，本页没有需要判断的块。请只输出 {"blocks": []}。';
  const list = tagList(tags);
  return `下面图片是当前页，图中用红框和块号标出了各个块。请只判断以下块：${list}（图上若还有其他块号，仅作上下文，不要输出在结果里）。将 ${list} 全部写入 JSON 的 blocks 数组并按上述格式输出：`;
}

export function checkAndTranscribePage(tags: readonly string[], modified: readonly string[], prompts: AiPromptBundle): string {
  const lines: string[] = [];
  if (tags.length === 0) {
    lines.push('下面图片是这一页的完整内容，图中用红框和块号标出了各个块。本页没有需要判断的块，JSON 部分输出 {"blocks": []} 即可。');
  } else {
    const list = tagList(tags);
    lines.push(`下面图片是这一页的完整内容，图中用红框和块号标出了各个块。请只判断以下块：${list}（图上若还有其他块号，只转写、不要放进 JSON 的 blocks 里）。`);
  }
  if (modified.length > 0) lines.push(`其中 ${tagList(modified)} 已经修改过，之前对它们的检查结果全部作废，请按最新图片重新判断。`);
  lines.push(
    `请按上述格式先输出 JSON，再单独一行输出 ${prompts.pageMarker}，最后输出这一页完整的 Markdown 转写（包含图上所有块，每个标有块号的块前加如 ${blockComment('B12')} 的注释）：`,
  );
  return lines.join('\n');
}

export function recheckLater(tags: readonly string[], changed: readonly string[]): string {
  if (tags.length === 0) return '没有需要重新判断的块。请只输出 {"blocks": []}。';
  const list = tagList(tags);
  if (changed.length === 0) {
    return `请根据上面的最新文字内容，重新判断以下块：${list}（这些块之前的检查结果作废）。只判断这些块，将它们全部写入 JSON 的 blocks 数组并按上述格式输出。`;
  }
  return `前面的块 ${tagList(changed)} 已经修改，请结合这一改动与上面的最新文字内容，重新判断以下块：${list}（这些块之前的检查结果作废）。只判断这些块，将它们全部写入 JSON 的 blocks 数组并按上述格式输出。`;
}

/** "第 2/3 页：" before each page image of 全局转换 / 识别分块. */
export function pageCaption(index: number, count: number): string {
  return `第 ${index + 1}/${count} 页：`;
}

// MARK: - Local Ask & Reference Context Prompts

export const ASK_QUICK_PROMPTS = ['解释这一步', '检查推导', '继续往下推', '只给提示'] as const;

export const DEFAULT_ASK_QUESTION =
  '请先查看选区内是否有手写问号（?）、疑问词或批注；若有，直接针对该问题作答；若无，请简要解释选区内容的含义与推导思路，并核查是否有笔误或逻辑漏洞。';

export interface AskSystemPromptOptions {
  allowTools: boolean;
  hasReference: boolean;
  isAcp?: boolean;
}

export interface AskUserPromptOptions {
  fromAutoCheck?: {
    tag: string;
    summary: string;
  };
}

export interface ReferenceContextPromptOptions {
  manifestText: string;
  currentFocusText?: string;
  inlineExcerpt?: string;
  sandboxPaths?: string[];
  allowTools: boolean;
  isAcp: boolean;
  mode: 'ask' | 'check' | 'document';
}

/**
 * Builds the system prompt for local selection Q&A (`ask` module).
 * Prioritizes handwritten `?` / annotations in the selection and enforces concise MathML-friendly output.
 */
export function buildAskSystemPrompt(options: AskSystemPromptOptions): string {
  const lines: string[] = [
    '你是 Sumink 手写白板的 AI 学习与推导助手。用户会在手写白板上圈选一块局部内容向你提问。',
    '',
    '图片说明：',
    '- 你可能会收到两张图（第一张是精准裁切的选区图，完整保留原有墨迹颜色；第二张是周边语境图，其中用淡紫色虚线框标出了本次提问目标），也可能收到单张带淡紫色虚线框标注的语境图。',
    '- 淡紫色虚线框仅用于标示选区位置，不是手写笔记内容。',
    '',
    '回答规则：',
    '- 手写问号优先：如果选区内有手写的「?」、疑问词或批注（例如「为什么？」「这里怎么推的」、红笔圈注或箭头），即使文字问题留空，也优先将其作为用户的核心问题直接作答。',
    '- 若选区与输入中都没有明确问题，请直接解释所选步骤的核心含义与推导依据，并顺带指出明显的笔误或逻辑缺口。',
    '- 使用中文作答，表达简洁清晰、直击要点，通常控制在 3–6 句或简短分步要点。',
    '- 数学公式一律使用 LaTeX：行内公式用 $…$，独立公式用 $$…$$，确保定界符成对闭合以便渲染。',
    '- 可使用简洁段落和 `- ` 列表组织内容；避免复杂 Markdown 表格，也不要用代码块包裹整段回答。',
  ];

  if (options.hasReference) {
    lines.push(
      '- 参考资料引用：回答中引用所附参考资料时，请标注来源（例如 `[ref_1, P.12]` 或 `[ref_1, 第2节]`）；严禁编造参考资料中不存在的页码、定理号、公式编号或原文内容。',
    );
  }

  if (!options.allowTools) {
    lines.push('- 不要调用任何工具。');
  } else if (options.isAcp) {
    lines.push(
      '- 如当前已提供的上下文不足，可按需只读查阅隔离沙箱 `./ref/` 目录中的参考文件；严禁修改文件、执行终端命令或访问沙箱外的任何路径。',
    );
  } else {
    lines.push(
      '- 如当前已提供的上下文不足，可按需调用提供的只读参考资料工具（仅使用清单中的 `refId`）检索文本、阅读片段或查看 PDF 页面，保持调用克制精准。',
    );
  }

  return lines.join('\n');
}

/**
 * Builds the user turn prompt for a local ask request.
 */
export function buildAskUserPrompt(question: string, options?: AskUserPromptOptions): string {
  const trimmed = question.trim();
  const autoCheck = options?.fromAutoCheck;
  const lines: string[] = [];

  if (autoCheck) {
    lines.push(`背景：这是自动检查标注的块 ${autoCheck.tag}，检查提示为「${autoCheck.summary}」。`);
  }

  if (trimmed.length > 0) {
    lines.push(`问题：${trimmed}`);
  } else if (autoCheck) {
    lines.push('请优先回答选区内的手写问号或批注；若无，请结合上述自动检查提示详细解释问题所在，并给出正确的推导或修正思路。');
  } else {
    lines.push(DEFAULT_ASK_QUESTION);
  }

  return lines.join('\n');
}

/**
 * Builds the `<reference_context>` block shared by `ask`, `check`, and `document` modes,
 * with mode-specific anti-false-positive and fidelity constraints.
 */
export function buildReferenceContextPrompt(options: ReferenceContextPromptOptions): string {
  const sections: string[] = ['<reference_context>'];

  if (options.mode === 'ask') {
    sections.push(
      '以下参考资料与当前手写笔记关联，供回答问题时核对定义、定理与上下文。引用具体出处时请标注 `[refId, P.页码]`（或 `[refId, 章节名]`），严禁编造不存在的页码或定理号。',
    );
  } else if (options.mode === 'check') {
    sections.push(
      '以下参考资料与当前手写笔记关联，仅作为检查手写笔记的对照依据。请遵守防误报约束：\n' +
        '- 重点核对用户笔记中的定义、定理前提条件以及抄录的公式与结论是否准确；\n' +
        '- 宽容用户自主补充的合理中间推导、等价写法与显式重定义的记号，不要仅因表述或符号与参考资料不同就判错；\n' +
        '- 只检查用户的手写笔记块，不要检查或评价参考资料本身，也不要把参考资料中的问题输出到检查结果里。',
    );
  } else {
    sections.push(
      '以下参考资料目录与术语信息仅用于辅助准确拼写专有名词、定理名称与数学符号。请忠实保留用户手写笔记的原貌，不要把参考资料正文抄入转写结果，也不要替用户补充或修改观点。',
    );
  }

  const manifest = options.manifestText.trim();
  if (manifest.length > 0) {
    sections.push(`【参考资料清单与目录（L0）】\n${manifest}`);
  }

  const focus = options.currentFocusText?.trim();
  if (focus && focus.length > 0) {
    sections.push(`【当前阅读焦点（L1）】\n${focus}`);
  }

  const excerpt = options.inlineExcerpt?.trim();
  if (excerpt && excerpt.length > 0) {
    sections.push(`【参考资料摘录】\n${excerpt}`);
  }

  if (options.sandboxPaths && options.sandboxPaths.length > 0) {
    const pathLines = options.sandboxPaths.map((p) => `- ${p}`).join('\n');
    sections.push(`【隔离沙箱只读文件（./ref/）】\n${pathLines}`);
  }

  if (options.mode === 'document' || !options.allowTools) {
    sections.push('权限说明：仅使用以上已提供的参考信息，不要调用任何工具。');
  } else if (options.isAcp) {
    sections.push(
      '权限说明：如以上摘要不足，可按需只读查阅隔离沙箱 `./ref/` 内对应的参考文件；禁止写入、删除、执行命令或访问沙箱外路径。',
    );
  } else {
    sections.push(
      '权限说明：如以上摘要不足，可按需调用只读参考资料工具（仅接受清单内的 `refId`）进行检索或查看指定 PDF 页。',
    );
  }

  sections.push('</reference_context>');
  return sections.join('\n\n');
}

/**
 * Safely removes frozen "不要调用任何工具" clauses from an existing prompt
 * when the user explicitly enables L2 reference tools for AutoCheck.
 */
export function stripNoToolsRule(prompt: string): string {
  return prompt
    .replace(/^[ \t]*[-*•]\s*不要调用任何工具[。.]?[ \t]*(?:\r?\n|$)/, '')
    .replace(/\r?\n[ \t]*[-*•]\s*不要调用任何工具[。.]?[ \t]*(?=\r?\n|$)/g, '')
    .replace(/[，,]\s*不要调用任何工具(?=[。.)）\r\n]|$)/g, '')
    .replace(/[ \t]*不要调用任何工具[。.]?/g, '');
}
