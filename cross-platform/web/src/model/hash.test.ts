import { describe, expect, it } from 'vitest';
import { textDigest } from './hash';

describe('textDigest', () => {
  it('is stable for equal text and carries the length', () => {
    expect(textDigest('{"version":2}')).toBe(textDigest('{"version":' + '2}'));
    expect(textDigest('')).toMatch(/^0-[0-9a-f]{16}$/);
    expect(textDigest('a'.repeat(255))).toMatch(/^ff-[0-9a-f]{16}$/);
  });

  it('tells small edits apart: one digit, swapped characters, CJK, trailing newline', () => {
    const texts = ['{"x":1}', '{"x":2}', '{"1":x}', '笔记', '记笔', '笔记\n', ' ', '\u0000', '\u0000\u0000'];
    expect(new Set(texts.map(textDigest)).size).toBe(texts.length);
  });

  it('has no collisions over many near-identical boards', () => {
    const digests = new Set<string>();
    for (let i = 0; i < 5000; i++) digests.add(textDigest(`{"version":2,"strokes":[{"x":${i}}]}`).slice(-16));
    expect(digests.size).toBe(5000);
  });
});
