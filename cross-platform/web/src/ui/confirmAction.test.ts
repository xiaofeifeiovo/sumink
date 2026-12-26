import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirmAction } from './confirmAction';

/** `window.confirm` as the test wants it: a browser's answers at once, Tauri's returns a promise. */
function dialog(confirm: (message: string) => unknown) {
  const asked: string[] = [];
  vi.stubGlobal('window', { confirm: (message: string) => (asked.push(message), confirm(message)) });
  return asked;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('confirmAction', () => {
  it('gives the answer of a browser and of the Tauri app', async () => {
    for (const answer of [true, false]) {
      const asked = dialog(() => answer);
      expect(await confirmAction('删除？')).toBe(answer);
      dialog(async () => answer);
      expect(await confirmAction('删除？')).toBe(answer);
      expect(asked).toEqual(['删除？']);
    }
  });

  it('waits for the user', async () => {
    let answer!: (yes: boolean) => void;
    dialog(() => new Promise<boolean>((resolve) => (answer = resolve)));
    let agreed: boolean | null = null;
    const done = confirmAction('删除？').then((yes) => (agreed = yes));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(agreed).toBeNull();
    answer(true);
    await done;
    expect(agreed).toBe(true);
  });

  it('a question that can’t be asked is a no, and does not block the next one', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    dialog(() => Promise.reject(new Error('dialog.message not allowed')));
    expect(await confirmAction('a')).toBe(false);
    dialog(() => {
      throw new Error('blocked');
    });
    expect(await confirmAction('b')).toBe(false);
    dialog(async () => undefined); // not an answer
    expect(await confirmAction('c')).toBe(false);
    dialog(async () => true);
    expect(await confirmAction('d')).toBe(true);
  });

  it('asks one question at a time: a second click is answered with no', async () => {
    let answer!: (yes: boolean) => void;
    const asked = dialog(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const first = confirmAction('清空？');
    expect(await confirmAction('清空？')).toBe(false);
    expect(await confirmAction('移除全部？')).toBe(false);
    expect(asked).toEqual(['清空？']);
    answer(true);
    expect(await first).toBe(true);
    const again = confirmAction('清空？');
    answer(false);
    expect(await again).toBe(false);
    expect(asked).toHaveLength(2);
  });
});

/**
 * In the Tauri app a dialog function that is not awaited has answered yes before the user has (see
 * `confirmAction.ts`), and TypeScript does not know: the DOM types declare a plain boolean.
 */
describe('no other code asks with the browser’s dialogs', () => {
  const src = fileURLToPath(new URL('..', import.meta.url));
  const DIALOGS = new Set(['confirm', 'alert', 'prompt']);
  const GLOBALS = new Set(['window', 'globalThis', 'self']);

  /** What `code` does with dialogs that it must not do. */
  function misuses(name: string, code: string): string[] {
    const file = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      const text = () => `${name}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText().split('\n')[0]}`;
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && GLOBALS.has(node.expression.text) && DIALOGS.has(node.name.text)) {
        found.push(text());
      } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const awaited = ts.isAwaitExpression(node.parent);
        const passedOn = ts.isArrowFunction(node.parent) || ts.isReturnStatement(node.parent);
        // `confirm(…)` can also be a function the caller handed in: fine when it is awaited.
        if (DIALOGS.has(node.expression.text) && !awaited) found.push(text());
        if (node.expression.text === 'confirmAction' && !awaited && !passedOn) found.push(text());
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return found;
  }

  it('finds them however they are written', () => {
    const bad = ['if (window.confirm("x")) clear();', 'const ok = confirm("x");', 'alert("x");', 'ask({ confirm: window.confirm });', 'if (confirmAction("x")) clear();', 'globalThis.prompt("x");'];
    for (const code of bad) expect(misuses('a.ts', code), code).toHaveLength(1);
    const good = ['if (await confirmAction("x")) clear();', 'ask((n) => confirmAction(n));', 'if (!(await confirm(copies))) return;', '// window.confirm(x)', 'const t = "window.confirm(x)";', 'store.confirm("x");'];
    for (const code of good) expect(misuses('a.ts', `async () => { ${code}\n }`), code).toEqual([]);
  });

  it('in the whole app', () => {
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith('.d.ts'));
    expect(files.length).toBeGreaterThan(80);
    const helper = relative(src, fileURLToPath(new URL('confirmAction.ts', import.meta.url)));
    expect(files).toContain(helper);
    const found = files.filter((name) => name !== helper).flatMap((name) => misuses(name, readFileSync(join(src, name), 'utf8')));
    expect(found).toEqual([]);
  });
});
