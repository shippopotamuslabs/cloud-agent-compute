import { useEffect, useRef, useState, type ReactNode } from "react";
import { copyToClipboard } from "../api.js";
import { useDashboardActions } from "../context.js";

export interface CopyButtonProps {
  text: string;
  label?: string;
  className?: string;
  title?: string;
  /** Optional icon rendered instead of the label text (the "Copied" state still shows text). */
  icon?: ReactNode;
  /** Optional accessible name; omitted, the button keeps its text name as before. */
  ariaLabel?: string;
}

export function CopyButton({
  text,
  label = "Copy",
  className = "btn-ghost btn-sm",
  title,
  icon,
  ariaLabel,
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { showToast } = useDashboardActions();

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleClick = async () => {
    try {
      const ok = await copyToClipboard(text);
      if (ok) {
        setCopied(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1400);
        showToast("Copied to clipboard.", "ok");
      } else {
        showToast("Copy unavailable in this browser context.", "err");
      }
    } catch {
      showToast("Copy unavailable in this browser context.", "err");
    }
  };

  return (
    <button
      type="button"
      className={className}
      title={title}
      aria-label={ariaLabel}
      onClick={() => {
        void handleClick();
      }}
    >
      {copied ? "Copied" : icon !== undefined ? icon : label}
    </button>
  );
}
