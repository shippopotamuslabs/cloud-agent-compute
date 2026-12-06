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

/**
 * Format a duration in milliseconds as a concise human-readable string
 * ("42ms", "1.4s", "1m 32s"). Returns "" for missing, negative, or non-finite values.
 */
export function formatDuration(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 59_950) {
    const secs = (ms / 1000).toFixed(1).replace(/\.0$/, "");
    return `${secs}s`;
  }
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
}

export interface ActivitySortable {
  session_id?: string;
  last_activity_at?: string | null;
  created_at?: string | null;
}

/**
 * Return a new array of sessions sorted descending by last_activity_at
 * (falling back to created_at), with unparseable/missing timestamps last
 * and deterministic tie-breaking by session_id.
 */
export function sortSessionsByActivity<T extends ActivitySortable>(sessions: readonly T[]): T[] {
  return [...sessions].sort((a, b) => {
    const ta = Date.parse((a && (a.last_activity_at || a.created_at)) || "");
    const tb = Date.parse((b && (b.last_activity_at || b.created_at)) || "");
    const aValid = !Number.isNaN(ta);
    const bValid = !Number.isNaN(tb);
    if (aValid && bValid && ta !== tb) return tb - ta;
    if (aValid !== bValid) return aValid ? -1 : 1;
    const sa = String((a && a.session_id) || "");
    const sb = String((b && b.session_id) || "");
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  });
}
