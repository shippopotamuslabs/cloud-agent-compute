import { useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { useDashboardActions } from "../context.js";

export interface NoteComposerProps {
  sessionId: string;
  draftNotesMap: Map<string, string>;
  autoFocus?: boolean;
  onSubmitted?: () => void;
  textareaId?: string;
}

export function NoteComposer({
  sessionId,
  draftNotesMap,
  autoFocus = false,
  onSubmitted,
  textareaId = "session-note-composer",
}: NoteComposerProps) {
  const { showToast, triggerRefresh } = useDashboardActions();
  const [draft, setDraft] = useState<string>(() => draftNotesMap.get(sessionId) || "");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setDraft(draftNotesMap.get(sessionId) || "");
  }, [sessionId, draftNotesMap]);

  useEffect(() => {
    if (autoFocus) textareaRef.current?.focus();
  }, [autoFocus]);

  const handleChange = (value: string) => {
    setDraft(value);
    if (value) draftNotesMap.set(sessionId, value);
    else draftNotesMap.delete(sessionId);
  };

  const handleSubmit = async () => {
    const text = draft.trim();
    if (!text) return;
    setBusy(true);
    try {
      await api(`/api/sessions/${encodeURIComponent(sessionId)}/notes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      setDraft("");
      draftNotesMap.delete(sessionId);
      setStatus("Note appended.");
      showToast("Note appended.", "ok");
      triggerRefresh();
      onSubmitted?.();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setStatus(`Save failed (${msg}). Your text stays in the box. Try again.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <textarea
        id={textareaId}
        ref={textareaRef}
        placeholder="Write a note for Tensor"
        value={draft}
        onChange={(e) => handleChange(e.target.value)}
      />
      <div className="note-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={busy}
          onClick={() => {
            void handleSubmit();
          }}
        >
          Append note
        </button>
        <span className="muted small">{status}</span>
      </div>
    </>
  );
}
