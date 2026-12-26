/**
 * The commit a build was made from (used by `vite.config.ts`, never bundled into the app).
 *
 * Git answers for the closest repository above a folder, whichever that is: sources unpacked inside
 * another project would be labelled with a commit of that project. Its answer therefore counts only
 * when the repository keeps this folder where ours does and has it in that very commit.
 */
import { execFileSync } from 'node:child_process';
import { relative, resolve } from 'node:path';

/** The web client in our repository, as git writes it. */
const WEB_FOLDER = 'cross-platform/web/';

/** Runs git in the web folder; throws when git is missing or refuses. */
export type RunGit = (...args: string[]) => string;

const gitIn = (folder: string): RunGit => (...args) =>
  execFileSync('git', args, { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/** The full hash; null when the sources in `folder` are not known to come from a commit of ours. */
export function buildCommit(folder: string, env: Record<string, string | undefined> = process.env, git: RunGit = gitIn(folder)): string | null {
  let prefix: string;
  let commit: string;
  try {
    [prefix, commit] = git('rev-parse', '--show-prefix', 'HEAD').split(/\r?\n/);
  } catch {
    // No git, no repository or no commit. `GITHUB_SHA` helps where a workflow downloaded its own
    // repository without git; for sources from anywhere else it is just as unrelated.
    const checkedOut = env.GITHUB_WORKSPACE && relative(resolve(env.GITHUB_WORKSPACE, WEB_FOLDER), folder) === '';
    return (checkedOut && env.GITHUB_SHA) || null;
  }
  if (prefix !== WEB_FOLDER) return null;
  try {
    git('rev-parse', '--verify', 'HEAD:./package.json');
  } catch {
    return null; // unpacked at the top of another project's repository
  }
  return commit;
}
