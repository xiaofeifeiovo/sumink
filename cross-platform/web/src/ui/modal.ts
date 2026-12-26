/**
 * A modal `<dialog>` (设置, 全局转换…) covers the app: keys, pastes and dropped files are not meant for
 * what lies underneath.
 */
export function isDialogOpen(): boolean {
  return document.querySelector('dialog[open]') !== null;
}
