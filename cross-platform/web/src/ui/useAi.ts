import { useCallback, useEffect, useReducer, useSyncExternalStore } from 'react';
import type { AiController, AiSnapshot } from '../ai/controller';
import type { AISettings } from '../ai/settings';
import type { AskManagerSnapshot } from '../ai/askManager';
import type { ReferenceSnapshot } from '../ai/referenceStore';
import { Change, type AppStore } from '../model/store';

/** React view of the AI controller (jobs, 自动检查 display, dialogs). */
export function useAi(ai: AiController): AiSnapshot {
  return useSyncExternalStore(ai.subscribe, ai.snapshot);
}

/** React view of the AI settings. */
export function useAiSettings(ai: AiController): AISettings {
  return useSyncExternalStore(ai.settings.subscribe, ai.settings.getSnapshot);
}

/** Re-renders on the given store change flags (e.g. viewport for anchored overlays). */
export function useStoreChanges(store: AppStore, mask: number = Change.viewport): void {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => store.subscribe((changes) => changes & mask && bump()), [store, mask]);
}

/** React view of the 局部提问 scheduler (open popover, running asks, LaTeX preview). */
export function useAskManager(ai: AiController): AskManagerSnapshot {
  return useSyncExternalStore(ai.askManager.subscribe, ai.askManager.snapshot);
}

/** React view of the attached references (panel state, reader focus, items). */
export function useReferences(ai: AiController): ReferenceSnapshot {
  const store = ai.referenceStore;
  return useSyncExternalStore(
    useCallback((listener: () => void) => store.subscribe(() => listener()), [store]),
    useCallback(() => store.snapshot(), [store]),
  );
}
