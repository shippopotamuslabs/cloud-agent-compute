import type { ToastItem } from "../types.js";

export function ToastHost({ toasts }: { toasts: readonly ToastItem[] }) {
  return (
    <div id="toast-host" className="toast-host" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`toast${t.tone === "ok" ? " toast-ok" : t.tone === "err" ? " toast-err" : ""}`}
        >
          {t.message}
        </div>
      ))}
    </div>
  );
}
