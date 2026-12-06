// Pure formatting helpers shared between Node unit tests and the inline
// dashboard <script> (embedded via Function.prototype.toString). Keep every
// exported function self-contained: no external imports and no module-scope state.

export interface FormatTimeOptions {
  locale?: string;
  timeZone?: string;
  now?: number;
  includeRelative?: boolean;
}

export interface FormattedTimestamp {
  absolute: string;
  relative: string | null;
  text: string;
  title: string;
}

/**
 * Format an ISO-8601 timestamp in the viewer's local timezone using
 * Intl.DateTimeFormat (e.g. "Dec 6, 2026, 1:45 AM").
 */
export function formatLocalTime(iso: string | null | undefined, opts?: FormatTimeOptions): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return String(iso);
  const dtfOpts: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  };
  if (opts && opts.timeZone) dtfOpts.timeZone = opts.timeZone;
  const locale = opts && opts.locale ? opts.locale : undefined;
  return new Intl.DateTimeFormat(locale, dtfOpts).format(new Date(ms)).replace(/\u202f/g, " ");
}

/**
 * Return a compact relative hint ("just now", "5m ago", "2h ago", "3d ago")
 * for recent timestamps (< 30 days). Returns null for older, future (>30s),
 * or unparseable timestamps.
 */
export function formatRelativeTime(iso: string | null | undefined, nowMs?: number): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const now = typeof nowMs === "number" ? nowMs : Date.now();
  const diffMs = now - ms;
  if (diffMs < -30_000) return null;
  if (diffMs < 60_000) return "just now";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return null;
}

/**
 * Format a timestamp for display: keeps the absolute local time visible,
 * preserves the exact ISO string in title for hover inspection, and appends
 * a relative hint when includeRelative is true.
 */
export function formatTimestamp(iso: string | null | undefined, opts?: FormatTimeOptions): FormattedTimestamp {
  if (!iso) return { absolute: "", relative: null, text: "", title: "" };
  const absolute = formatLocalTime(iso, opts);
  const relative = opts && opts.includeRelative ? formatRelativeTime(iso, opts.now) : null;
  const text = relative ? `${absolute} (${relative})` : absolute;
  return { absolute, relative, text, title: String(iso) };
}
