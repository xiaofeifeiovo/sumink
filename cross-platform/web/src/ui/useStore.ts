import { useSyncExternalStore } from 'react';
import type { SettingsNavigator, SettingsNavigatorSnapshot } from '../model/settingsNavigator';
import type { AppStore, UiSnapshot } from '../model/store';

/** React view of the store: re-renders when the UI snapshot changes. */
export function useStore(store: AppStore): UiSnapshot {
  return useSyncExternalStore(
    (onChange) => store.subscribe(onChange),
    () => store.snapshot(),
  );
}

/** React view of the 设置 window: open or not, and the page asked for. */
export function useSettingsNavigator(navigator: SettingsNavigator): SettingsNavigatorSnapshot {
  return useSyncExternalStore(navigator.subscribe, navigator.snapshot);
}
