import { describe, expect, it } from 'vitest';
import { renderLatexHtml } from '../wasm/fallback/latexMathMl';
import { extractMarkdownOutline, renderMarkdownMath, renderPlainTextWithMath } from './markdownMath';

/** Records every formula; renders a recognisable marker instead of MathML. */
function recorder() {
  const calls: Array<{ latex: string; display: boolean }> = [];
  const fn = (latex: string, display: boolean) => {
    calls.push({ latex, display });
    return `<math data-display="${display}">${latex.replace(/</g, '&lt;')}</math>`;
  };
  return { calls, fn };
}

describe('renderMarkdownMath: safety', () => {
  it('escapes raw HTML (<script>, <img onerror>) instead of injecting it', () => {
    const { fn } = recorder();
    const html = renderMarkdownMath('hi <script>alert(1)</script>\n\n<img src=x onerror="alert(2)">', fn);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(2)&quot;&gt;');
  });

  it('opens external links in a new window and refuses javascript: / relative links', () => {
    const { fn } = recorder();
    const html = renderMarkdownMath('[ok](https://example.com) [bad](javascript:alert(1)) [rel](./x.md) [top](#a) <https://b.test>', fn);
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">ok</a>');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('[bad](javascript:alert(1))');
    expect(html).not.toContain('href="./x.md"');
    expect(html).toContain('<a href="#a">top</a>');
    expect(html).toContain('href="https://b.test" target="_blank"');
  });
});

describe('renderMarkdownMath: images', () => {
  const { fn } = recorder();

  it('never loads a remote image by itself: it becomes a link', () => {
    const html = renderMarkdownMath('![图 <1>](https://example.com/a.png?q="x") ![](http://b.test/c.png)', fn);
    expect(html).not.toContain('<img');
    expect(html).toContain('<a href="https://example.com/a.png?q=%22x%22" target="_blank" rel="noopener noreferrer">🖼 图 &lt;1&gt;</a>');
    expect(html).toContain('>🖼 http://b.test/c.png</a>');
    // Reference-style images and images inside a link take the same path.
    expect(renderMarkdownMath('![x][r]\n\n[r]: https://example.com/r.png', fn)).not.toContain('<img');
    const linked = renderMarkdownMath('[![x](https://example.com/a.png)](https://example.com/page) ![y](https://example.com/b.png)', fn);
    expect(linked).toContain('<a href="https://example.com/page" target="_blank" rel="noopener noreferrer">🖼 x</a>');
    expect(linked.match(/<a /g)).toHaveLength(2);
  });

  it('shows inline raster images', () => {
    expect(renderMarkdownMath('![点](data:image/png;base64,AAAA)', fn)).toContain('<img src="data:image/png;base64,AAAA" alt="点">');
    expect(renderMarkdownMath('![x](data:image/svg+xml;base64,AAAA)', fn)).not.toContain('<img');
  });
});

describe('renderMarkdownMath: math', () => {
  it('renders inline $…$ and \\(…\\) as inline MathML', () => {
    const { calls, fn } = recorder();
    const html = renderMarkdownMath('设 $x^2+1$ 与 \\(a_n\\) 收敛。', fn);
    expect(calls).toEqual([
      { latex: 'x^2+1', display: false },
      { latex: 'a_n', display: false },
    ]);
    expect(html).toContain('<math data-display="false">x^2+1</math>');
  });

  it('renders $$…$$ / \\[…\\] blocks (single and multi-line) as display MathML', () => {
    const { calls, fn } = recorder();
    const html = renderMarkdownMath('前文\n\n$$\n\\int_0^1 f\n$$\n\n\\[ a+b \\]\n\n$$c=d$$\n\n行内 $$e$$ 结束', fn);
    expect(calls).toEqual([
      { latex: '\\int_0^1 f', display: true },
      { latex: 'a+b', display: true },
      { latex: 'c=d', display: true },
      { latex: 'e', display: true },
    ]);
    expect(html).toContain('<div class="md-math-block" data-line="3"><math data-display="true">\\int_0^1 f</math></div>');
    expect(html).toContain('<span class="md-math-display"><math data-display="true">e</math></span>');
  });

  it('leaves $ inside inline code and fenced / indented code blocks verbatim', () => {
    const { calls, fn } = recorder();
    const html = renderMarkdownMath('用 `$x$` 表示\n\n```tex\n$y$ and $$z$$\n```\n\n    $w$\n', fn);
    expect(calls).toEqual([]);
    expect(html).toContain('<code>$x$</code>');
    expect(html).toContain('$y$ and $$z$$');
    expect(html).toContain('$w$');
  });

  it('keeps \\$ escapes and currency amounts as literal dollars', () => {
    const { calls, fn } = recorder();
    const html = renderMarkdownMath('价格 \\$100，另有 $5 and $10，以及 \\$a\\$。', fn);
    expect(calls).toEqual([]);
    expect(html).toContain('价格 $100');
    expect(html).toContain('$5 and $10');
    expect(html).toContain('$a$');
  });

  it('honours \\$ inside a formula and falls back to escaped source when rendering throws', () => {
    const { calls, fn } = recorder();
    renderMarkdownMath('$a\\$b$', fn);
    expect(calls).toEqual([{ latex: 'a\\$b', display: false }]);
    const html = renderMarkdownMath('$<bad>$', () => {
      throw new Error('boom');
    });
    expect(html).toContain('<code class="md-math-error">&lt;bad&gt;</code>');
  });

  it('works with the real MathML converter', () => {
    const html = renderMarkdownMath('# 定理\n\n$x^2$', (latex, display) => renderLatexHtml(display ? `$$${latex}$$` : `$${latex}$`));
    expect(html).toContain('<h1 data-line="1">定理</h1>');
    expect(html).toContain('<math');
  });
});

describe('renderPlainTextWithMath', () => {
  it('keeps paragraphs and line breaks, renders only math, never Markdown', () => {
    const html = renderPlainTextWithMath('# not a heading\n**plain** $x$ <b>\n\n第二段\n$$\na\n\nb\n$$', renderLatexHtml);
    expect(html).not.toContain('<h1');
    expect(html).not.toContain('<strong>');
    expect(html).not.toContain('<b>');
    expect(html).toContain('<p class="txt-para" data-line="1"># not a heading<br>**plain** ');
    expect(html).toContain('&lt;b&gt;');
    expect(html.match(/<p /g)).toHaveLength(2);
    expect(html).toContain('<p class="txt-para" data-line="4">');
    expect(html).toContain('<math');
  });
});

describe('extractMarkdownOutline', () => {
  it('lists ATX / setext headings with lines and levels, skipping code blocks', () => {
    const md = ['# 第一章', '', '```bash', '# not a heading', '```', '', '## 1.1 $L^2$ 空间', '', '    # indented code', '', '附录', '---', '', '### `code` 标题'].join('\n');
    expect(extractMarkdownOutline(md)).toEqual([
      { title: '第一章', line: 1, level: 1 },
      { title: '1.1 $L^2$ 空间', line: 7, level: 2 },
      { title: '附录', line: 11, level: 2 },
      { title: 'code 标题', line: 14, level: 3 },
    ]);
  });
});
