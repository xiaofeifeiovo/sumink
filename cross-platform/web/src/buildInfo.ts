/** Version and commit of this build, filled in by `vite.config.ts`. */
declare const __SUMINK_BUILD__: { version: string; commit: string | null };

export interface BuildInfo {
  version: string;
  /** Short commit hash; null when the build did not come from a git checkout. */
  commit: string | null;
}

export const BUILD_INFO: BuildInfo = __SUMINK_BUILD__;
