import { useState } from "react";
import { useDashboardActions } from "../context.js";

export interface InlineConfirmProps {
  promptText: string;
  confirmLabel: string;
  confirmClassName: string;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}

export function InlineConfirm({
  promptText,
  confirmLabel,
  confirmClassName,
  onConfirm,
  onCancel,
}: InlineConfirmProps) {
  const [busy, setBusy] = useState(false);
  const { showToast } = useDashboardActions();

  const handleConfirm = async () => {
    setBusy(true);
    try {
      await onConfirm();
    } catch (e) {
      setBusy(false);
      const msg = e instanceof Error ? e.message : String(e);
      showToast(`Action failed (${msg}). Try again.`, "err");
    }
  };

  return (
    <div className="confirm-bar">
      <span>{promptText}</span>
      <button
        type="button"
        className={`${confirmClassName} btn-sm`}
        disabled={busy}
        onClick={() => {
          void handleConfirm();
        }}
      >
        {confirmLabel}
      </button>
      <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}
