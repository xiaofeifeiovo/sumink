import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCommit } from './buildCommit';

const SHA = 'c15d2b9f52d707d4f29afdb56462991fc9c3b73c';

describe('the commit of a build, by what git says', () => {
  const folder = join('/work', 'sumink', 'cross-platform', 'web');
  const workflow = { GITHUB_SHA: SHA, GITHUB_WORKSPACE: join('/work', 'sumink') };
  const refuse = (): never => {
    throw new Error('fatal: not a git repository');
  };

  it('is HEAD of our repository, whatever a workflow says', () => {
    const git = vi.fn((...args: string[]) => (args.includes('--show-prefix') ? `cross-platform/web/\n${SHA}\n` : 'blob\n'));
    expect(buildCommit(folder, {}, git)).toBe(SHA);
    expect(buildCommit(folder, { ...workflow, GITHUB_SHA: 'f'.repeat(40) }, git)).toBe(SHA);
  });

  it('is unknown without git, except for what a workflow checked out itself', () => {
    expect(buildCommit(folder, {}, refuse)).toBeNull();
    expect(buildCommit(folder, workflow, refuse)).toBe(SHA);
    expect(buildCommit(folder, { ...workflow, GITHUB_SHA: '' }, refuse)).toBeNull();
    // The workflow of another project that unpacked our sources next to its own or inside them.
    expect(buildCommit(folder, { ...workflow, GITHUB_WORKSPACE: join('/work', 'other') }, refuse)).toBeNull();
    expect(buildCommit(folder, { ...workflow, GITHUB_WORKSPACE: '/work' }, refuse)).toBeNull();
    expect(buildCommit(folder, { GITHUB_SHA: SHA }, refuse)).toBeNull();
  });
});

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasGit)('the commit of a build, with real repositories', () => {
  let root = '';
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'sumink-commit-'));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  // A git hook exports `GIT_DIR` & co. Tests started from one must not work on that repository.
  beforeEach(() => {
    for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) vi.stubEnv(name, undefined);
    vi.stubEnv('GIT_CEILING_DIRECTORIES', root);
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  /** Unpacks the sources in `parent`; returns the web folder. */
  function unpack(parent: string): string {
    const web = join(parent, 'cross-platform', 'web');
    mkdirSync(web, { recursive: true });
    writeFileSync(join(web, 'package.json'), '{}');
    return web;
  }
  /** A repository with one commit of everything in `folder`; returns the commit. */
  function commitAll(folder: string): string {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'README.md'), folder);
    git(folder, 'init', '--quiet');
    git(folder, 'add', '--all');
    git(folder, 'commit', '--quiet', '--message', 'Everything');
    return git(folder, 'rev-parse', 'HEAD');
  }

  it('a checkout of ours is labelled with its commit', () => {
    const repository = join(root, 'ours');
    const web = unpack(repository);
    const commit = commitAll(repository);
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    expect(buildCommit(web, {})).toBe(commit);
  });

  it('sources unpacked inside another repository are not labelled with its commit', () => {
    const other = join(root, 'other');
    const commit = commitAll(other);
    const workflow = { GITHUB_SHA: commit, GITHUB_WORKSPACE: other };
    const below = unpack(join(other, 'downloads', 'sumink'));
    const top = unpack(other);
    for (const web of [below, top]) {
      expect(git(web, 'rev-parse', 'HEAD')).toBe(commit); // what a plain question to git gets
      expect(buildCommit(web, {})).toBeNull();
      expect(buildCommit(web, workflow)).toBeNull();
    }
    // Not even once that repository keeps them somewhere below.
    git(other, 'add', '--all', 'downloads');
    git(other, 'commit', '--quiet', '--message', 'Vendor Sumink');
    expect(buildCommit(below, {})).toBeNull();
  });

  it('sources without a repository, or in one without commits, have none', () => {
    const web = unpack(join(root, 'archive'));
    expect(buildCommit(web, {})).toBeNull();
    git(join(root, 'archive'), 'init', '--quiet');
    expect(buildCommit(web, {})).toBeNull();
  });
});
