/**
 * Which page of the 设置 window is shown, and the deep links into it. Framework-free and owned by the
 * app (menus, shortcuts, the canvas and the AI layer all open the same window through it).
 */
import type { AIModule } from '../ai/types';

export type SettingsSection =
  | 'input'
  | 'canvas'
  | 'document'
  | 'ai-modules'
  | 'ai-providers'
  | 'shortcuts'
  | 'storage'
  | 'about';

export type SettingsTarget =
  | { section: 'ai-modules'; module?: AIModule }
  | { section: 'ai-providers'; providerId?: string }
  | { section: Exclude<SettingsSection, 'ai-modules' | 'ai-providers'> };

export type SettingsGroup = 'general' | 'ai' | 'app';

/** The sidebar, top to bottom. */
export const SETTINGS_GROUPS: ReadonlyArray<{ id: SettingsGroup; sections: readonly SettingsSection[] }> = [
  { id: 'general', sections: ['input', 'canvas', 'document'] },
  { id: 'ai', sections: ['ai-modules', 'ai-providers'] },
  { id: 'app', sections: ['shortcuts', 'storage', 'about'] },
];
export const SETTINGS_SECTIONS: readonly SettingsSection[] = SETTINGS_GROUPS.flatMap((g) => g.sections);

export interface SettingsNavigatorSnapshot {
  readonly open: boolean;
  /** The page shown (or, while closed, the page `open()` returns to). */
  readonly target: SettingsTarget;
  /** Counts `open` calls: asking for the same card again scrolls to it again. */
  readonly request: number;
}

export interface SettingsNavigator {
  /** Without a target: the page shown last in this session (first 书写与输入). */
  open(target?: SettingsTarget): void;
  close(): void;
  subscribe(listener: () => void): () => void;
  snapshot(): SettingsNavigatorSnapshot;
}

export function createSettingsNavigator(): SettingsNavigator {
  let current: SettingsNavigatorSnapshot = { open: false, target: { section: 'input' }, request: 0 };
  const listeners = new Set<() => void>();
  const update = (next: SettingsNavigatorSnapshot) => {
    current = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    open(target) {
      // Returning to a page is not a deep link: the card or service asked for earlier is dropped.
      update({ open: true, target: target ?? { section: current.target.section }, request: current.request + 1 });
    },
    close() {
      if (current.open) update({ ...current, open: false });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => current,
  };
}

/** The section `steps` away in the sidebar (arrow keys wrap around). */
export function adjacentSection(section: SettingsSection, steps: number): SettingsSection {
  const n = SETTINGS_SECTIONS.length;
  const index = SETTINGS_SECTIONS.indexOf(section);
  return SETTINGS_SECTIONS[(((index + steps) % n) + n) % n];
}
