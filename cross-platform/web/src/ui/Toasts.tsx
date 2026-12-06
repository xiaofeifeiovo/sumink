import type { AppStore, Toast } from '../model/store';

/** Toasts; one with an action (「撤销」 after 删除便签 / 忽略) shows it as a button. */
export function Toasts({ store, toasts }: { store: AppStore; toasts: readonly Toast[] }) {
  return (
    <div className="toasts" aria-live="polite" aria-atomic="false">
      {toasts.map((toast) =>
        toast.action ? (
          <div key={toast.id} className={`toast glass toast--${toast.tone} toast--action`} role="status">
            <span className="toast__dot" aria-hidden="true" />
            <span className="toast__message">{toast.message}</span>
            <button
              type="button"
              className="toast__action"
              onClick={() => {
                store.dismissToast(toast.id);
                toast.action?.onClick();
              }}
            >
              {toast.action.label}
            </button>
          </div>
        ) : (
          <button key={toast.id} type="button" className={`toast glass toast--${toast.tone}`} onClick={() => store.dismissToast(toast.id)}>
            <span className="toast__dot" aria-hidden="true" />
            {toast.message}
          </button>
        ),
      )}
    </div>
  );
}
