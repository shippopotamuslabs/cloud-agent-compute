import { useEffect, useRef, useState } from "react";
import { copyToClipboard } from "../api.js";
import { useDashboardActions } from "../context.js";

export interface CopyButtonProps {
  text: string;
  label?: string;
  className?: string;
  title?: string;
}

export function CopyButton({
  text,
  label = "Copy",
  className = "btn-ghost btn-sm",
  title,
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
      onClick={() => {
        void handleClick();
      }}
    >
      {copied ? "Copied" : label}
    </button>
  );
}
