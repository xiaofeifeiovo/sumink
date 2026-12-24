import { describe, expect, it, vi } from 'vitest';
import { MAX_TRANSCRIPTS, TRANSCRIPTS_KEY, loadTranscriptRecord, saveTranscriptRecord, transcriptBoardKey } from './transcriptRecords';

function memory(initial?: string) {
  const map = new Map<string, string>(initial === undefined ? [] : [[TRANSCRIPTS_KEY, initial]]);
  return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
}

describe('transcript records (全局转换 beside the board)', () => {
  it('remembers one file per board', () => {
    const storage = memory();
    expect(loadTranscriptRecord(storage, '/w/a.sumink')).toBeNull();
    saveTranscriptRecord(storage, '/w/a.sumink', { path: '/w/a.md', sha256: '1' });
    saveTranscriptRecord(storage, '/w/b.sumink', { path: '/w/b.md', sha256: '2' });
    saveTranscriptRecord(storage, '/w/a.sumink', { path: '/w/a（转写）.md', sha256: '3' });
    expect(loadTranscriptRecord(storage, '/w/a.sumink')).toEqual({ path: '/w/a（转写）.md', sha256: '3' });
    expect(loadTranscriptRecord(storage, '/w/b.sumink')).toEqual({ path: '/w/b.md', sha256: '2' });
  });

  it('finds a board however Windows spells its path, but keeps POSIX paths apart', () => {
    expect(transcriptBoardKey('C:\\Users\\me\\A.sumink')).toBe(transcriptBoardKey('c:/users/me/A.sumink'));
    expect(transcriptBoardKey('/w//a.sumink')).toBe('/w/a.sumink');
    expect(transcriptBoardKey('/w/A.sumink')).not.toBe(transcriptBoardKey('/w/a.sumink'));
    expect(transcriptBoardKey('/w/a\\b.sumink')).toBe('/w/a\\b.sumink'); // a backslash is a legal character here
  });

  it('keeps the most recently converted boards', () => {
    const storage = memory();
    for (let i = 0; i < MAX_TRANSCRIPTS; i++) saveTranscriptRecord(storage, `/w/${i}.sumink`, { path: `/w/${i}.md`, sha256: 'x' });
    saveTranscriptRecord(storage, '/w/0.sumink', { path: '/w/0.md', sha256: 'again' }); // now the latest
    saveTranscriptRecord(storage, '/w/new.sumink', { path: '/w/new.md', sha256: 'x' });
    expect(Object.keys(JSON.parse(storage.map.get(TRANSCRIPTS_KEY)!))).toHaveLength(MAX_TRANSCRIPTS);
    expect(loadTranscriptRecord(storage, '/w/0.sumink')?.sha256).toBe('again');
    expect(loadTranscriptRecord(storage, '/w/1.sumink')).toBeNull();
    expect(loadTranscriptRecord(storage, '/w/2.sumink')).not.toBeNull();
  });

  it('survives damaged data and storage that cannot be written', () => {
    for (const bad of ['not json', '[]', '"x"', '{"/w/a.sumink":{"path":1}}']) expect(loadTranscriptRecord(memory(bad), '/w/a.sumink')).toBeNull();
    expect(loadTranscriptRecord(null, '/w/a.sumink')).toBeNull();
    const full = { getItem: () => null, setItem: vi.fn(() => { throw new Error('QuotaExceededError'); }) };
    expect(() => saveTranscriptRecord(full, '/w/a.sumink', { path: '/w/a.md', sha256: '1' })).not.toThrow();
    expect(full.setItem).toHaveBeenCalled();
  });
});
