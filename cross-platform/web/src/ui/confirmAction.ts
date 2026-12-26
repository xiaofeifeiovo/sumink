/**
 * The one way to ask before something is lost; the answer must always be awaited.
 *
 * `window.confirm` answers at once in a browser, but `tauri-plugin-dialog` replaces it with an async
 * function on every target except Android. There `if (window.confirm(…))` is true before the user has
 * chosen anything, and 「取消」 changes nothing any more.
 */

/** The app goes on while the native dialog is up: a second click or a menu shortcut may ask again. */
let asking = false;

/**
 * True only for an explicit yes. Also false when the question can't be shown, and while another one
 * is still open (nobody has agreed to the second one).
 */
export async function confirmAction(message: string): Promise<boolean> {
  if (asking) return false;
  asking = true;
  try {
    // Declared as a boolean, but a promise in the desktop and iPad apps.
    return (await Promise.resolve<unknown>(window.confirm(message))) === true;
  } catch (error) {
    console.warn('[sumink] the confirmation failed', error);
    return false;
  } finally {
    asking = false;
  }
}
