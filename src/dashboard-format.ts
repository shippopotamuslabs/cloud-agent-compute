// Pure formatting helpers shared between Node unit tests and the inline
// dashboard <script> (embedded via Function.prototype.toString). Keep every
// exported function self-contained: no external imports and no module-scope state.
// (A type-only import such as WakeCondition below is erased at compile time
// and does not break that runtime constraint.)
import type { WakeCondition } from "./types.js";

export interface FormatTimeOptions {
  locale?: string;
  timeZone?: string;
  now?: number;
  nowMs?: number;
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
 * Compact list timestamp: clock time ("5:53 PM") on the same calendar day
 * as now, otherwise the relative hint, otherwise a short absolute date.
 * With withSeconds, dense event surfaces get seconds in the clock time
 * and in the older absolute date. Returns "" for empty input and the raw
 * string for unparseable input.
 */
export function formatListTimestamp(
  iso: string | null | undefined,
  nowMs?: number,
  opts?: { locale?: string; timeZone?: string; withSeconds?: boolean },
): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return String(iso);
  const now = typeof nowMs === "number" ? nowMs : Date.now();
  const locale = opts && opts.locale ? opts.locale : undefined;
  const timeZone = opts && opts.timeZone ? opts.timeZone : undefined;
  const sameDay = (a: number, b: number): boolean => {
    const da = new Date(a);
    const db = new Date(b);
    if (timeZone) {
      const parts = (d: Date) =>
        new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" })
          .format(d);
      return parts(da) === parts(db);
    }
    return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
  };
  const withSeconds = Boolean(opts && opts.withSeconds);
  if (sameDay(ms, now)) {
    const clockOpts: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
    if (withSeconds) clockOpts.second = "2-digit";
    if (timeZone) clockOpts.timeZone = timeZone;
    return new Intl.DateTimeFormat(locale, clockOpts).format(new Date(ms)).replace(/\u202f/g, " ");
  }
  const relative = formatRelativeTime(iso, now);
  if (relative) return relative;
  const dateOpts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" };
  if (withSeconds) {
    dateOpts.hour = "numeric";
    dateOpts.minute = "2-digit";
    dateOpts.second = "2-digit";
  }
  if (timeZone) dateOpts.timeZone = timeZone;
  return new Intl.DateTimeFormat(locale, dateOpts).format(new Date(ms)).replace(/\u202f/g, " ");
}

/**
 * Disambiguating label for an environment reference: the built-in
 * environment is named "default" (always published, reserved), so its
 * label says so; every other name renders as itself. Use in title
 * attributes where the bare name displays; visible slugs stay "default".
 */
export function environmentRefLabel(name: string | null | undefined): string {
  if (name === "default") return "default (built-in)";
  return typeof name === "string" ? name : "";
}

/**
 * Format a timestamp for display: keeps the absolute local time visible,
 * preserves the exact ISO string in title for hover inspection, and appends
 * a relative hint when includeRelative is true.
 */
export function formatTimestamp(iso: string | null | undefined, opts?: FormatTimeOptions): FormattedTimestamp {
  if (!iso) return { absolute: "", relative: null, text: "", title: "" };
  const absolute = formatLocalTime(iso, opts);
  const relative = opts && opts.includeRelative ? formatRelativeTime(iso, opts.now ?? opts.nowMs) : null;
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

/**
 * Format a byte count as a concise human-readable string ("512 B",
 * "1.5 KB", "2 MB"). Returns "unavailable" for missing, negative, or
 * non-finite values so storage surfaces can render one label for a
 * measurement the daemon could not take.
 */
export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "unavailable";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  const text = value.toFixed(1).replace(/\.0$/, "");
  return `${text} ${units[unit]}`;
}

/**
 * Format a minute count for display ("60 min", "1.5 min"): one decimal
 * place, with a trailing ".0" dropped so whole minutes read plainly.
 */
export function formatMinutes(minutes: number): string {
  return `${minutes.toFixed(1).replace(/\.0$/, "")} min`;
}

/**
 * Shorten a long identifier for table display: ids longer than the
 * given length (twelve by default) keep that many characters plus an
 * ellipsis; shorter ids render whole.
 */
export function shortId(id: string, length = 12): string {
  return id.length > length ? `${id.slice(0, length)}…` : id;
}

/**
 * Plain-language label for a wake condition. Known conditions (the
 * WakeCondition union in types.ts, emitted by the wake engine) map to
 * sentences; unknown conditions are humanized by splitting on dots and
 * underscores and capitalizing the first letter, so a raw snake_case or
 * dot-case value never reaches the page.
 */
export function wakeConditionLabel(condition: string | null | undefined): string {
  const known: Record<WakeCondition, string> = {
    "session.completed": "Session finished",
    "session.failed": "Session failed",
    "session.waiting": "Session needs an answer",
    "intent.note_left": "Note left on a session",
    "process.failed": "Background process failed",
    "env.published": "Environment published",
    "env.publish_failed": "Environment publish failed",
  };
  const raw = typeof condition === "string" ? condition.trim() : "";
  if (!raw) return "Wake update";
  const mapped = known[raw as WakeCondition];
  if (mapped) return mapped;
  const words = raw.split(/[._]+/).filter((w) => w.length > 0);
  if (!words.length) return "Wake update";
  const joined = words.join(" ");
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}


/**
 * Format integer micro-units of currency as a cost string ("$2.50" for
 * 2,500,000 micros in USD; "<CODE> 2.50" for other currencies). Returns
 * "unavailable" for missing, negative, or non-finite values.
 */
export function formatCostMicros(costMicros: number | null | undefined, currency?: string | null): string {
  if (typeof costMicros !== "number" || !Number.isFinite(costMicros) || costMicros < 0) return "unavailable";
  const amount = (costMicros / 1_000_000).toFixed(2);
  const code = typeof currency === "string" && currency.trim() ? currency.trim() : "USD";
  return code === "USD" ? `$${amount}` : `${code} ${amount}`;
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

export interface DashboardRoute {
  page:
    | "sessions"
    | "session_detail"
    | "environments"
    | "environment_detail"
    | "system"
    | "system_hooks"
    | "system_storage"
    | "tokens"
    | "account"
    | "admin";
  sessionId: string | null;
  envName?: string | null;
}

/** The System subpage routes, in nav order. */
export const SYSTEM_PAGES: readonly DashboardRoute["page"][] = [
  "system",
  "system_hooks",
  "system_storage",
];

/** Whether a route page is one of the System subpages. */
export function isSystemRoute(page: DashboardRoute["page"] | null | undefined): boolean {
  return page === "system" || page === "system_hooks" || page === "system_storage";
}

/**
 * Resolve a dashboard URL pathname to a distinct page route.
 * Returns null for non-page paths (API routes, assets, unknown paths).
 */
export function resolveDashboardRoute(pathname: string | null | undefined): DashboardRoute | null {
  const path = typeof pathname === "string" ? pathname : "";
  if (path === "/") return { page: "sessions", sessionId: null };
  if (path === "/environments") return { page: "environments", sessionId: null };
  if (path === "/system") return { page: "system", sessionId: null };
  if (path === "/system/hooks") return { page: "system_hooks", sessionId: null };
  if (path === "/system/storage") return { page: "system_storage", sessionId: null };
  if (path === "/tokens") return { page: "tokens", sessionId: null };
  if (path === "/account") return { page: "account", sessionId: null };
  if (path === "/admin") return { page: "admin", sessionId: null };
  const envMatch = path.match(/^\/environments\/([^/]+)$/);
  if (envMatch) {
    let envName = envMatch[1];
    try {
      envName = decodeURIComponent(envMatch[1]);
    } catch {
      envName = envMatch[1];
    }
    return { page: "environment_detail", sessionId: null, envName };
  }
  const m = path.match(/^\/sessions\/([^/]+)$/);
  if (m) {
    let sessionId = m[1];
    try {
      sessionId = decodeURIComponent(m[1]);
    } catch {
      sessionId = m[1];
    }
    return { page: "session_detail", sessionId };
  }
  return null;
}

export interface DedupeableEnvironment {
  name?: string | null;
  version?: number | null;
  script_revision?: number | null;
  updated_at?: string | null;
  created_at?: string | null;
}

/**
 * Return a new array containing at most one entry per environment name,
 * preserving first-seen slot order. When duplicate names appear, prefer
 * higher published version, then higher script revision, then newer timestamp.
 */
export function dedupeEnvironments<T extends DedupeableEnvironment>(envs: readonly T[]): T[] {
  if (!Array.isArray(envs)) return [];
  const out: T[] = [];
  const indexByName = new Map<string, number>();
  for (const env of envs) {
    if (!env || typeof env.name !== "string") continue;
    const key = env.name.trim();
    if (!key) continue;
    const existingIdx = indexByName.get(key);
    if (existingIdx === undefined) {
      indexByName.set(key, out.length);
      out.push(env);
      continue;
    }
    const prev = out[existingIdx];
    const prevVer = typeof prev.version === "number" && Number.isFinite(prev.version) ? prev.version : 0;
    const nextVer = typeof env.version === "number" && Number.isFinite(env.version) ? env.version : 0;
    if (nextVer !== prevVer) {
      if (nextVer > prevVer) out[existingIdx] = env;
      continue;
    }
    const prevRev = typeof prev.script_revision === "number" && Number.isFinite(prev.script_revision) ? prev.script_revision : 0;
    const nextRev = typeof env.script_revision === "number" && Number.isFinite(env.script_revision) ? env.script_revision : 0;
    if (nextRev !== prevRev) {
      if (nextRev > prevRev) out[existingIdx] = env;
      continue;
    }
    const prevTsRaw = Date.parse((prev.updated_at || prev.created_at) || "");
    const nextTsRaw = Date.parse((env.updated_at || env.created_at) || "");
    const prevTs = Number.isNaN(prevTsRaw) ? -Infinity : prevTsRaw;
    const nextTs = Number.isNaN(nextTsRaw) ? -Infinity : nextTsRaw;
    if (nextTs > prevTs) out[existingIdx] = env;
  }
  return out;
}

export interface FilterableSession {
  session_id?: string;
  kind?: string;
  status?: string;
  live?: boolean;
  archived?: boolean;
  environment?: string | null;
  project?: string | null;
  provider?: string | null;
  created_at?: string | null;
  last_activity_at?: string | null;
  event_count?: number;
  waiting_question?: string | null;
  last_error?: string | null;
  completion_summary?: string | null;
}

/**
 * Wire shape of one session summary row (GET /api/sessions), shared by
 * the legacy bare array and the ENC-1010 paged envelope and mirrored
 * by SessionSummary in src/web/types.ts. Declared here so the summary
 * builder carries a concrete return type: the server filter/sort/facet
 * code consumes summaries as FilterableSession with no cast.
 */
export interface SessionSummaryPayload extends FilterableSession {
  session_id: string;
  kind: string;
  status: string;
  live: boolean;
  archived: boolean;
  archived_at: string | null;
  environment: string | null;
  project: string | null;
  provider: string | null;
  title: string | null;
  created_at: string | null;
  last_activity_at: string | null;
  event_count: number;
  waiting_question: string | null;
  todo_progress: { done: number; total: number };
  last_error: string | null;
  completion_summary: string | null;
}

export interface SessionFilterOptions {
  query?: string;
  status?: string;
  environment?: string;
  provider?: string;
  kind?: string;
  archivedMode?: "exclude" | "only" | "include";
  /**
   * Multi-select status categories (ENC-1002). When set, each session's
   * statusCategory must be listed; archived sessions additionally need
   * includeArchived (or "archived" in categories), and an empty category
   * list with includeArchived shows archived sessions of every status.
   */
  categories?: readonly string[];
  includeArchived?: boolean;
  /** Multi-select environments; null/undefined means unfiltered. */
  environments?: readonly string[] | null;
}

/**
 * ENC-999 zombie threshold: a session with no live handle whose last
 * activity is older than this is a zombie (both run and setup kinds).
 * The daemon reap path uses the same 24h threshold.
 */
export const ZOMBIE_STALE_MS = 24 * 60 * 60 * 1000;

export type SessionStatusCategoryId = "active" | "waiting" | "done" | "failed" | "stopped";
export type SessionFilterCategoryId = SessionStatusCategoryId | "archived";

export const SESSION_STATUS_CATEGORIES: readonly { id: SessionStatusCategoryId; label: string }[] = [
  { id: "active", label: "Active" },
  { id: "waiting", label: "Waiting" },
  { id: "done", label: "Done" },
  { id: "failed", label: "Failed" },
  { id: "stopped", label: "Stopped" },
];

/**
 * Map a raw session status to its filter category. SessionStatus values
 * are provisioning, running, idle, waiting, done, failed, stopped:
 * waiting, done, failed, and stopped are their own categories, and every
 * other status (provisioning, running, idle, a publishing-shaped value,
 * or any future non-terminal status) falls in Active.
 */
export function sessionStatusCategory(status: string | null | undefined): SessionStatusCategoryId {
  if (status === "waiting") return "waiting";
  if (status === "done") return "done";
  if (status === "failed") return "failed";
  if (status === "stopped") return "stopped";
  return "active";
}

/** Filter category for a session: Archived when archived, else its status category. */
export function sessionFilterCategory(s: FilterableSession | null | undefined): SessionFilterCategoryId {
  if (s && s.archived) return "archived";
  return sessionStatusCategory(s ? s.status : undefined);
}

/**
 * Finished (terminal) status test, single-sourced for the daemon's
 * enforcement paths, the dashboard routes, and the client display:
 * done, failed, or stopped. The daemon stays authoritative; the
 * client uses this only to display affordances.
 */
export function isFinishedStatus(status: unknown): boolean {
  return status === "done" || status === "failed" || status === "stopped";
}

export interface ArchivableSessionLike {
  archived?: boolean;
  live?: boolean;
  status?: string | null;
  environment?: string | null;
}

/**
 * Archivable predicate for the Archive finished action: not archived,
 * no live handle, and a finished status. Single-sourced so the
 * dashboard count, the client legacy fallback, and (via
 * isFinishedStatus plus its live-handle check) the daemon bulk
 * archive agree on the set.
 */
export function isArchivableSession(s: ArchivableSessionLike | null | undefined): boolean {
  return Boolean(s) && !s!.archived && !s!.live && isFinishedStatus(s!.status);
}

/** Unfiltered facet counts over a full session set (ENC-1010). */
export interface SessionFacetCounts {
  status: Record<string, number>;
  environments: Record<string, number>;
  /** Archived sessions sit outside the five status buckets, as in the funnel menu. */
  archived: number;
}

/**
 * Derive status/environment/archived facets over the unfiltered set:
 * status facets exclude archived sessions (their count rides in
 * `archived`), while environment facets count every session,
 * archived included. Single-sourced for the server paged envelope
 * and the client's legacy bare-array fallback.
 */
export function deriveSessionFacets(
  sessions: readonly ArchivableSessionLike[],
): SessionFacetCounts {
  const status: Record<string, number> = {};
  for (const c of SESSION_STATUS_CATEGORIES) status[c.id] = 0;
  const environments: Record<string, number> = {};
  let archived = 0;
  for (const s of sessions) {
    if (!s) continue;
    if (s.archived) archived += 1;
    else {
      const category = sessionStatusCategory(s.status);
      status[category] = (status[category] || 0) + 1;
    }
    if (typeof s.environment === "string" && s.environment) {
      environments[s.environment] = (environments[s.environment] || 0) + 1;
    }
  }
  return { status, environments, archived };
}

/**
 * Strict integer query value for opt-in paging (ENC-1010): digits only
 * (an optional leading minus parses, then fails the range check), so
 * floats, blanks, and trailing junk answer the one plain 400 message.
 */
export function parsePagingInt(raw: string, min: number, max: number): number | null {
  if (!/^-?\d+$/.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < min || value > max) return null;
  return value;
}

export type PagingParamsResult = { limit: number; offset: number } | { error: string };

/**
 * Shared limit/offset parsing for the paged routes (ENC-1010):
 * defaults limit 50 and offset 0, limit bounded 1..200, offset any
 * non-negative safe integer. One validation contract (and wording)
 * for GET /api/sessions and GET /api/wake.
 */
export function parsePagingParams(url: URL): PagingParamsResult {
  const limitRaw = url.searchParams.get("limit");
  const limit = limitRaw === null ? 50 : parsePagingInt(limitRaw, 1, 200);
  if (limit === null) return { error: "limit must be an integer between 1 and 200" };
  const offsetRaw = url.searchParams.get("offset");
  const offset = offsetRaw === null ? 0 : parsePagingInt(offsetRaw, 0, Number.MAX_SAFE_INTEGER);
  if (offset === null) return { error: "offset must be a non-negative integer" };
  return { limit, offset };
}

export interface ZombieLikeSession {
  status?: string | null;
  live?: boolean;
  archived?: boolean;
  last_activity_at?: string | null;
  created_at?: string | null;
}

/**
 * ENC-999 zombie definition: folded status is non-terminal (not done,
 * failed, or stopped), there is no live handle, and last_activity_at
 * (falling back to created_at) is older than staleMs (default
 * ZOMBIE_STALE_MS; the daemon passes its resolved configured value
 * from /api/system zombie_stale_ms when present). An
 * unparseable timestamp cannot prove staleness, so it is not a zombie.
 */
export function isZombieSession(
  s: ZombieLikeSession | null | undefined,
  now?: number | Date,
  staleMs?: number,
): boolean {
  if (!s || s.live) return false;
  if (isFinishedStatus(s.status)) return false;
  const ms = Date.parse((s.last_activity_at || s.created_at) || "");
  if (Number.isNaN(ms)) return false;
  const nowMs = now instanceof Date ? now.getTime() : typeof now === "number" ? now : Date.now();
  const threshold = typeof staleMs === "number" && Number.isFinite(staleMs) && staleMs > 0 ? staleMs : ZOMBIE_STALE_MS;
  return nowMs - ms > threshold;
}

export type SessionTreeGroupBy = "project" | "environment" | "status" | "none";

export interface TreeGroupableSession {
  session_id?: string;
  status?: string | null;
  live?: boolean;
  archived?: boolean;
  environment?: string | null;
  project?: string | null;
  created_at?: string | null;
  last_activity_at?: string | null;
}

export interface SessionTreeGroup<T extends TreeGroupableSession> {
  key: string;
  label: string;
  sessions: T[];
}

export interface GroupSessionsForTreeOptions {
  showArchived?: boolean;
  /** Accepted for call-site symmetry with zombie checks; grouping itself is time-independent. */
  now?: number;
}

/**
 * ENC-1007: group sessions for the sidebar session tree. Archived sessions
 * are dropped unless showArchived. Sessions sit newest-first inside each
 * folder (last_activity_at desc, created_at fallback, via
 * sortSessionsByActivity), and folders are ordered by their newest
 * session's activity, newest first. Project folders key on
 * session.project, falling back to "default" (the daemon creation
 * default; the Sessions table cell itself shows "-" for a missing
 * project). Environment folders key on session.environment, falling back
 * to "-" to mirror the Sessions table cell. Status folders use the
 * ENC-1002 category id and label. "none" returns one flat group
 * { key: "all", label: "" } so callers can render rows with no folder
 * header. Empty input (or everything filtered out) returns [] in every
 * mode. Pure and non-mutating.
 */
export function groupSessionsForTree<T extends TreeGroupableSession>(
  sessions: readonly T[],
  by: SessionTreeGroupBy,
  opts?: GroupSessionsForTreeOptions,
): SessionTreeGroup<T>[] {
  if (!Array.isArray(sessions)) return [];
  const showArchived = Boolean(opts && opts.showArchived);
  const visible = sessions.filter((s) => Boolean(s) && (showArchived || !s.archived));
  const sorted = sortSessionsByActivity(visible);
  if (sorted.length === 0) return [];
  if (by === "none") return [{ key: "all", label: "", sessions: sorted }];
  const groups: SessionTreeGroup<T>[] = [];
  const indexByKey = new Map<string, number>();
  for (const s of sorted) {
    let key: string;
    let label: string;
    if (by === "environment") {
      key = s.environment || "-";
      label = key;
    } else if (by === "status") {
      const cat = sessionStatusCategory(s.status);
      key = cat;
      const entry = SESSION_STATUS_CATEGORIES.find((c) => c.id === cat);
      label = entry ? entry.label : cat;
    } else {
      key = s.project || "default";
      label = key;
    }
    const existingIdx = indexByKey.get(key);
    if (existingIdx === undefined) {
      indexByKey.set(key, groups.length);
      groups.push({ key, label, sessions: [s] });
    } else {
      groups[existingIdx].sessions.push(s);
    }
  }
  return groups;
}

export interface SessionCounts {
  total: number;
  active: number;
  live: number;
  waiting: number;
  done: number;
  failed: number;
  stopped: number;
  archived: number;
}

/**
 * Filter sessions by archived visibility, status bucket, environment,
 * provider, session kind, and free-text query. Pure and non-mutating.
 */
export function filterSessions<T extends FilterableSession>(
  sessions: readonly T[],
  opts?: SessionFilterOptions,
): T[] {
  if (!Array.isArray(sessions)) return [];
  const o = opts || {};
  const archivedMode = o.archivedMode || "exclude";
  const status = o.status || "all";
  const environment = o.environment || "all";
  const provider = o.provider || "all";
  const kind = o.kind || "all";
  const q = typeof o.query === "string" ? o.query.trim().toLowerCase() : "";

  return sessions.filter((s) => {
    if (!s) return false;
    const isArch = Boolean(s.archived);
    if (Array.isArray(o.categories)) {
      const includeArchived = o.includeArchived ?? o.categories.includes("archived");
      const statusCats = o.categories.filter((c) => c !== "archived");
      const cat = sessionStatusCategory(s.status);
      if (isArch) {
        if (!includeArchived) return false;
        if (statusCats.length > 0 && !statusCats.includes(cat)) return false;
      } else if (!statusCats.includes(cat)) {
        return false;
      }
    } else {
      if (archivedMode === "exclude" && isArch) return false;
      if (archivedMode === "only" && !isArch) return false;

      if (status === "active") {
        if (s.status !== "provisioning" && s.status !== "running" && s.status !== "idle" && s.status !== "waiting") {
          return false;
        }
      } else if (status !== "all" && s.status !== status) {
        return false;
      }
    }

    if (Array.isArray(o.environments) && !o.environments.includes(s.environment || "")) return false;
    if (environment !== "all" && (s.environment || "") !== environment) return false;
    if (provider !== "all" && (s.provider || "") !== provider) return false;
    if (kind !== "all" && (s.kind || "run") !== kind) return false;

    if (q) {
      const hay = [
        s.project,
        s.environment,
        s.provider,
        s.session_id,
        s.waiting_question,
        s.last_error,
        s.completion_summary,
      ]
        .filter(Boolean)
        .join("\n")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/**
 * Sort sessions by activity (default), created time, event count, or project name.
 * opts.direction flips the primary key ("desc" keeps the historical
 * newest-first for activity/created/events and reverses project A-Z;
 * "asc" does the opposite). Tie-breaking stays session_id ascending.
 */
export function sortSessions<T extends FilterableSession>(
  sessions: readonly T[],
  sortBy?: string,
  opts?: { direction?: "asc" | "desc" },
): T[] {
  const dir = opts && opts.direction ? opts.direction : undefined;
  if (sortBy === "created") {
    const flip = dir === "asc" ? -1 : 1;
    return [...sessions].sort((a, b) => {
      const ta = Date.parse((a && a.created_at) || "");
      const tb = Date.parse((b && b.created_at) || "");
      const av = !Number.isNaN(ta);
      const bv = !Number.isNaN(tb);
      if (av && bv && ta !== tb) return flip * (tb - ta);
      if (av !== bv) return av ? -1 : 1;
      const sa = String((a && a.session_id) || "");
      const sb = String((b && b.session_id) || "");
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    });
  }
  if (sortBy === "events") {
    const flip = dir === "asc" ? -1 : 1;
    return [...sessions].sort((a, b) => {
      const ea = typeof a.event_count === "number" ? a.event_count : 0;
      const eb = typeof b.event_count === "number" ? b.event_count : 0;
      if (ea !== eb) return flip * (eb - ea);
      const ta = Date.parse((a && (a.last_activity_at || a.created_at)) || "");
      const tb = Date.parse((b && (b.last_activity_at || b.created_at)) || "");
      if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb - ta;
      const sa = String((a && a.session_id) || "");
      const sb = String((b && b.session_id) || "");
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    });
  }
  if (sortBy === "project") {
    const flip = dir === "desc" ? -1 : 1;
    return [...sessions].sort((a, b) => {
      const pa = String((a && a.project) || "").toLowerCase();
      const pb = String((b && b.project) || "").toLowerCase();
      if (pa !== pb) return flip * (pa < pb ? -1 : 1);
      const ta = Date.parse((a && (a.last_activity_at || a.created_at)) || "");
      const tb = Date.parse((b && (b.last_activity_at || b.created_at)) || "");
      if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb - ta;
      const sa = String((a && a.session_id) || "");
      const sb = String((b && b.session_id) || "");
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    });
  }
  if (dir === "asc") {
    return [...sessions].sort((a, b) => {
      const ta = Date.parse((a && (a.last_activity_at || a.created_at)) || "");
      const tb = Date.parse((b && (b.last_activity_at || b.created_at)) || "");
      const aValid = !Number.isNaN(ta);
      const bValid = !Number.isNaN(tb);
      if (aValid && bValid && ta !== tb) return ta - tb;
      if (aValid !== bValid) return aValid ? -1 : 1;
      const sa = String((a && a.session_id) || "");
      const sb = String((b && b.session_id) || "");
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    });
  }
  return sortSessionsByActivity(sessions);
}

/**
 * Count sessions across status buckets (excluding archived from main totals).
 */
export function computeSessionCounts(sessions: readonly FilterableSession[]): SessionCounts {
  const counts: SessionCounts = {
    total: 0,
    active: 0,
    live: 0,
    waiting: 0,
    done: 0,
    failed: 0,
    stopped: 0,
    archived: 0,
  };
  if (!Array.isArray(sessions)) return counts;
  for (const s of sessions) {
    if (!s) continue;
    if (s.archived) {
      counts.archived += 1;
      continue;
    }
    counts.total += 1;
    if (s.live) counts.live += 1;
    if (s.status === "provisioning" || s.status === "running" || s.status === "idle" || s.status === "waiting") {
      counts.active += 1;
    }
    if (s.status === "waiting") counts.waiting += 1;
    else if (s.status === "done") counts.done += 1;
    else if (s.status === "failed") counts.failed += 1;
    else if (s.status === "stopped") counts.stopped += 1;
  }
  return counts;
}

export interface FilterableToolCall {
  tool?: string;
  target?: string;
  finished_at?: string;
  exit_status?: number | string;
  error?: string;
}

/**
 * Filter tool calls by query text, outcome bucket, and display order.
 */
export function filterToolCalls<T extends FilterableToolCall>(
  calls: readonly T[],
  opts?: { query?: string; status?: string; newestFirst?: boolean },
): T[] {
  if (!Array.isArray(calls)) return [];
  const o = opts || {};
  const status = o.status || "all";
  const q = typeof o.query === "string" ? o.query.trim().toLowerCase() : "";

  const out = calls.filter((c) => {
    if (!c) return false;
    const isRunning = !c.finished_at;
    const isFailed =
      Boolean(c.error) ||
      (!isRunning &&
        c.exit_status !== undefined &&
        c.exit_status !== 0 &&
        c.exit_status !== "0" &&
        c.exit_status !== "ok");
    if (status === "running" && !isRunning) return false;
    if (status === "failed" && !isFailed) return false;
    if (status === "ok" && (isRunning || isFailed)) return false;

    if (q) {
      const hay = [c.tool, c.target, c.error].filter(Boolean).join("\n").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return o.newestFirst ? [...out].reverse() : out;
}

export interface FallbackFileGroup {
  path: string;
  edits: number;
  /** started_at of the most recent successful edit in the group ("" when unknown). */
  mostRecent: string;
}

/**
 * Group successful structured file edits (session.write/session.edit) by
 * target path for the no-diff Files changed fallback. Only calls that
 * finished successfully count: a failed or still-running write/edit did
 * not change the file. Groups keep first-seen order; mostRecent tracks
 * the latest started_at in the group.
 */
export function fallbackFileGroups(
  calls: readonly (FilterableToolCall & { started_at?: string })[],
): FallbackFileGroup[] {
  if (!Array.isArray(calls)) return [];
  const groups: FallbackFileGroup[] = [];
  const indexByPath = new Map<string, number>();
  for (const c of calls) {
    if (!c) continue;
    if (c.tool !== "session.write" && c.tool !== "session.edit") continue;
    if (!c.target) continue;
    const succeeded =
      Boolean(c.finished_at) &&
      !c.error &&
      (c.exit_status === undefined || c.exit_status === 0 || c.exit_status === "0" || c.exit_status === "ok");
    if (!succeeded) continue;
    const startedAt = c.started_at || "";
    const existingIdx = indexByPath.get(c.target);
    if (existingIdx === undefined) {
      indexByPath.set(c.target, groups.length);
      groups.push({ path: c.target, edits: 1, mostRecent: startedAt });
    } else {
      const group = groups[existingIdx];
      group.edits += 1;
      if (Date.parse(startedAt) >= Date.parse(group.mostRecent)) group.mostRecent = startedAt;
    }
  }
  return groups;
}

export interface DisplayableSession {
  session_id: string;
  title?: string | null;
}

/** Display name for a session: the agent-supplied title when present, else the short id with an ellipsis. */
export function sessionDisplayName(sess: DisplayableSession): string {
  if (sess.title && sess.title.trim()) return sess.title;
  return `${sess.session_id.slice(0, 8)}…`;
}

export interface FilterableEvent {
  type?: string;
  payload?: unknown;
}

/**
 * Filter events by query text, event type, and display order. The query
 * matches case-insensitively against the event type and its compact
 * payload JSON. A string type of "all", "" or undefined means
 * unfiltered; any array type restricts to exactly the listed types
 * (an empty array matches no events). Pure and non-mutating.
 */
export function filterEvents<T extends FilterableEvent>(
  rows: readonly T[],
  opts?: { query?: string; type?: string | readonly string[]; newestFirst?: boolean },
): T[] {
  if (!Array.isArray(rows)) return [];
  const o = opts || {};
  const typeFilter: ReadonlySet<string> | null = Array.isArray(o.type)
    ? new Set(o.type)
    : typeof o.type === "string" && o.type !== "" && o.type !== "all"
      ? new Set([o.type])
      : null;
  const q = typeof o.query === "string" ? o.query.trim().toLowerCase() : "";

  const out = rows.filter((ev) => {
    if (!ev) return false;
    if (typeFilter && !typeFilter.has(typeof ev.type === "string" ? ev.type : "")) return false;
    if (q) {
      let payloadText = "";
      try {
        payloadText = JSON.stringify(ev.payload) ?? "";
      } catch {
        payloadText = "";
      }
      const hay = [typeof ev.type === "string" ? ev.type : "", payloadText].join("\n").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return o.newestFirst ? [...out].reverse() : out;
}

export interface FilterableMessage {
  text?: string;
}

/**
 * Filter messages by query text and display order. The query matches
 * case-insensitively against the message text.
 */
export function filterMessages<T extends FilterableMessage>(
  messages: readonly T[],
  opts?: { query?: string; newestFirst?: boolean },
): T[] {
  if (!Array.isArray(messages)) return [];
  const o = opts || {};
  const q = typeof o.query === "string" ? o.query.trim().toLowerCase() : "";

  const out = messages.filter((m) => {
    if (!m) return false;
    if (q) {
      const hay = (typeof m.text === "string" ? m.text : "").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return o.newestFirst ? [...out].reverse() : out;
}

export interface FilterableFile {
  path?: string;
}

/**
 * Filter file rows by query text. The query is trimmed and matched
 * case-insensitively as a substring of the full path (which includes
 * the basename). Pure and non-mutating; non-array input returns [].
 */
export function filterFiles<T extends FilterableFile>(
  rows: readonly T[],
  opts?: { query?: string },
): T[] {
  if (!Array.isArray(rows)) return [];
  const q = typeof opts?.query === "string" ? opts.query.trim().toLowerCase() : "";
  return rows.filter((r) => {
    if (!r) return false;
    if (!q) return true;
    const hay = (typeof r.path === "string" ? r.path : "").toLowerCase();
    return hay.includes(q);
  });
}

/**
 * Split a path into its directory portion and basename. The name is
 * the segment after the last "/"; the dir is everything before it (""
 * when there is no slash). A trailing slash is trimmed first, so
 * "a/b/" splits as dir "a", name "b". Non-string or empty input
 * returns two empty strings. Pure.
 */
export function splitFilePath(path: string | null | undefined): { dir: string; name: string } {
  if (typeof path !== "string") return { dir: "", name: "" };
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed) return { dir: "", name: "" };
  const idx = trimmed.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: trimmed };
  return { dir: trimmed.slice(0, idx), name: trimmed.slice(idx + 1) };
}

export type FileCategory = "test" | "source" | "config" | "resource" | "other";

/**
 * Coarse category for a file path, by ordered rules: "test" when the
 * basename matches /Test\./ or /(Test|Tests)\.[^.]+$/ or any path
 * segment is test, tests, or __tests__; "config" when the extension
 * is .kts, .toml, .gradle, .properties, .json, .yaml, or .yml, or the
 * basename is build.gradle, build.gradle.kts, settings.gradle,
 * settings.gradle.kts, or gradle.properties; "resource" for .xml;
 * "source" for common code and style extensions (.kt, .java, .ts,
 * .tsx, .js, .jsx, .mjs, .cjs, .py, .rs, .go, .swift, .c, .cpp, .cc,
 * .h, .hpp, .css, .scss, .html, .vue, .svelte); otherwise "other".
 * Extension matching is case-insensitive. Pure.
 */
export function fileCategory(path: string | null | undefined): FileCategory {
  if (typeof path !== "string" || !path) return "other";
  const { name } = splitFilePath(path);
  const segments = path.replace(/\/+$/, "").split("/");
  const isTestSegment = segments.some((s) => s === "test" || s === "tests" || s === "__tests__");
  if (isTestSegment || /Test\./.test(name) || /(Test|Tests)\.[^.]+$/.test(name)) return "test";
  const dotIdx = name.lastIndexOf(".");
  const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : "";
  const configNames = ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradle.properties"];
  if (configNames.includes(name) || [".kts", ".toml", ".gradle", ".properties", ".json", ".yaml", ".yml"].includes(ext)) {
    return "config";
  }
  if (ext === ".xml") return "resource";
  const sourceExts = [
    ".kt", ".java", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go", ".swift",
    ".c", ".cpp", ".cc", ".h", ".hpp", ".css", ".scss", ".html", ".vue", ".svelte",
  ];
  if (sourceExts.includes(ext)) return "source";
  return "other";
}

/**
 * Shared leading path segments across all paths (split on "/"). The
 * prefix never consumes the filename segment of the shortest path, so
 * a bare filename anywhere yields []. Non-array or empty input
 * returns []; non-string entries are ignored. Pure and non-mutating.
 */
export function commonStripPrefix(paths: readonly string[]): string[] {
  if (!Array.isArray(paths)) return [];
  const lists: string[][] = [];
  for (const p of paths) {
    if (typeof p !== "string" || !p) continue;
    lists.push(p.replace(/\/+$/, "").split("/"));
  }
  if (!lists.length) return [];
  const maxLen = Math.min(...lists.map((segs) => Math.max(0, segs.length - 1)));
  const prefix: string[] = [];
  for (let i = 0; i < maxLen; i += 1) {
    const seg = lists[0][i];
    if (!lists.every((segs) => segs[i] === seg)) break;
    prefix.push(seg);
  }
  return prefix;
}

/**
 * Directory portion of a path after stripping a common prefix (see
 * commonStripPrefix). Returns "" when the file sits at the stripped
 * root; a non-matching prefix leaves the full directory intact. Pure.
 */
export function displayDirFor(path: string, prefix: readonly string[]): string {
  const pfx = Array.isArray(prefix) ? prefix : [];
  const segs = typeof path === "string" ? path.replace(/\/+$/, "").split("/") : [];
  const remaining = pfx.every((seg, i) => segs[i] === seg) ? segs.slice(pfx.length) : segs;
  return remaining.slice(0, -1).join("/");
}

/**
 * Group key for a path under a common prefix: the first remaining
 * segment, or "(root)" when the stripped path is a bare filename.
 * Pure.
 */
export function fileGroupKey(path: string, prefix: readonly string[]): string {
  const pfx = Array.isArray(prefix) ? prefix : [];
  const segs = typeof path === "string" ? path.replace(/\/+$/, "").split("/") : [];
  const remaining = pfx.every((seg, i) => segs[i] === seg) ? segs.slice(pfx.length) : segs;
  return remaining.length > 1 ? remaining[0] : "(root)";
}

export interface FilterableProcess {
  command?: string;
  pid?: number;
  started_at?: string;
  exited_at?: string;
  exit_code?: number | null;
}

export type ProcessStatusKind = "running" | "failed" | "ok" | "exited";

/**
 * Status bucket for a background process: "running" when there is no
 * exited_at; otherwise "failed" when exit_code is a nonzero number,
 * "ok" when exit_code is 0, and "exited" when no exit code was
 * recorded. A missing process record is "exited". Pure.
 */
export function processStatusKind(p: FilterableProcess | null | undefined): ProcessStatusKind {
  if (!p || typeof p !== "object") return "exited";
  if (!p.exited_at) return "running";
  if (p.exit_code != null && p.exit_code !== 0) return "failed";
  if (p.exit_code === 0) return "ok";
  return "exited";
}

/**
 * Wall-clock runtime of a process in milliseconds: exited_at (or nowMs,
 * defaulting to Date.now()) minus started_at. Returns null when either
 * timestamp is unparseable or the result is negative. Pure.
 */
export function processDurationMs(
  p: FilterableProcess | null | undefined,
  nowMs?: number,
): number | null {
  if (!p || typeof p !== "object") return null;
  const start = Date.parse(typeof p.started_at === "string" ? p.started_at : "");
  if (Number.isNaN(start)) return null;
  const endRaw = p.exited_at ?? null;
  const end = endRaw ? Date.parse(endRaw) : typeof nowMs === "number" ? nowMs : Date.now();
  if (typeof end !== "number" || Number.isNaN(end)) return null;
  const diff = end - start;
  return diff < 0 ? null : diff;
}

/**
 * Display form of a shell command with leading "cd <dir> &&" segments
 * stripped. Only a "cd" at the very start of the command (word
 * boundary, followed by its directory and "&&") is removed, repeatedly
 * for consecutive cd segments; a "cd" later in the command is left
 * alone. When stripping would leave nothing, the original trimmed
 * command is returned. Non-string or empty input returns "". Pure.
 */
export function displayProcessCommand(command: string | null | undefined): string {
  if (typeof command !== "string") return "";
  const original = command.trim();
  if (!original) return "";
  let rest = original;
  const cdPattern = /^cd\s+[^\s&]+\s*&&\s*/;
  let match = cdPattern.exec(rest);
  while (match) {
    rest = rest.slice(match[0].length);
    match = cdPattern.exec(rest);
  }
  return rest ? rest : original;
}

/**
 * Filter background processes by status bucket and query text. Status
 * "all" (the default) matches every process; "running", "failed",
 * and "exited" match processStatusKind buckets, where the exited
 * bucket covers both "ok" and "exited" kinds. The query is trimmed
 * and matched case-insensitively as a substring of the full command
 * or String(pid ?? ""). Order is preserved (never reversed). Pure and
 * non-mutating; non-array input returns [].
 */
export function filterProcesses<T extends FilterableProcess>(
  list: readonly T[],
  opts?: { query?: string; status?: string },
): T[] {
  if (!Array.isArray(list)) return [];
  const status = typeof opts?.status === "string" && opts.status ? opts.status : "all";
  const q = typeof opts?.query === "string" ? opts.query.trim().toLowerCase() : "";
  return list.filter((p) => {
    if (!p) return false;
    if (status !== "all") {
      const kind = processStatusKind(p);
      if (status === "running" && kind !== "running") return false;
      if (status === "failed" && kind !== "failed") return false;
      if (status === "exited" && kind !== "ok" && kind !== "exited") return false;
    }
    if (q) {
      const hay = `${typeof p.command === "string" ? p.command : ""}\n${String(p.pid ?? "")}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export interface DisplayableEnvironment {
  name?: string | null;
  curated?: boolean;
  curated_default?: boolean;
  display_name?: string | null;
}

/** Display name for an environment: the curated friendly name when present, else the slug. */
export function environmentDisplayName(env: DisplayableEnvironment | null | undefined): string {
  if (env && (env.curated || env.curated_default) && env.display_name) return env.display_name;
  return (env && env.name) || "";
}

/**
 * ENC-1003: true when an environment belongs in the Curated defaults
 * section. Tenant-projected curated views carry curated:true from the
 * daemon projection; operator-owned curated environments carry
 * curated:false in the fold, so the dashboard enrichment supplies
 * curated_default from the ENC-806 slug allowlist. Either flag counts.
 */
export function isCuratedDefaultEnvironment(env: DisplayableEnvironment | null | undefined): boolean {
  return Boolean(env && (env.curated_default || env.curated));
}

/** Partition environments into Curated defaults and Your environments, preserving order within each. */
export function partitionEnvironmentsByCurated<T extends DisplayableEnvironment>(
  envs: readonly T[],
): { curatedDefaults: T[]; yourEnvironments: T[] } {
  const curatedDefaults: T[] = [];
  const yourEnvironments: T[] = [];
  if (!Array.isArray(envs)) return { curatedDefaults, yourEnvironments };
  for (const env of envs) {
    if (isCuratedDefaultEnvironment(env)) curatedDefaults.push(env);
    else yourEnvironments.push(env);
  }
  return { curatedDefaults, yourEnvironments };
}

export interface PublishStepEnvironment {
  status?: string | null;
  provider?: string | null;
  version?: number | null;
  current_script?: string | null;
  script_revision?: number | null;
  script_sha256?: string | null;
  pending_script_revision?: number | null;
  approved_script_revision?: number | null;
  last_publish_error?: { message?: string | null } | null;
}

/**
 * ENC-1136: the shared published/version core behind every publish
 * surface (card meta, publish stepper, detail summary). The fold forces
 * status "published" for the default environment while version stays 0,
 * so published-by-status wins over the version check: an environment is
 * published when its status is "published" or it carries a version > 0.
 */
export function environmentPublishInfo(env: {
  status?: string | null;
  version?: number | null;
} | null | undefined): { published: boolean; version: number | null } {
  const e = env || {};
  const version = typeof e.version === "number" && e.version > 0 ? e.version : null;
  return { published: version !== null || e.status === "published", version };
}

/**
 * ENC-1136: the card-meta publish label, derived from
 * environmentPublishInfo: version>0 reads "v<n> published", a published
 * status without a version reads "published", anything else is
 * "unpublished".
 */
export function environmentPublishLabel(env: {
  status?: string | null;
  version?: number | null;
} | null | undefined): string {
  const { published, version } = environmentPublishInfo(env);
  if (version !== null) return `v${version} published`;
  if (published) return "published";
  return "unpublished";
}

export type EnvPublishStepState = "done" | "current" | "todo";

export interface EnvPublishStep {
  label: string;
  state: EnvPublishStepState;
}

export interface EnvPublishStepResult {
  steps: EnvPublishStep[];
  currentIndex: number;
  actorText: string;
}

/**
 * ENC-1003 publish stepper derivation from EnvironmentState.
 * Steps: Setup, Script set, Approve, Publish (verify), Published.
 * Mapping (status is the folded status union):
 * - published: steps 1-4 done, step 5 current and done.
 * - publishing: 1-3 done, 4 current (verification running), 5 todo.
 * - approved: 1-3 done, 4 current awaiting the operator Publish click, 5 todo.
 * - pending_approval: 1-2 done, 3 current awaiting the operator Approve click, 4-5 todo.
 * - draft with no script yet (no current_script and no revision/SHA):
 *   1 done, 2 current, 3-5 todo. The setup session owns this step.
 * - draft with a script (current_script or revision/SHA present), awaiting
 *   submission for approval: 1-2 done, 3 current, 4-5 todo. The setup
 *   session submits; the operator cannot act until pending_approval.
 * - any other or missing status falls back to the draft derivation.
 */
export function envPublishStep(env: PublishStepEnvironment | null | undefined): EnvPublishStepResult {
  const labels = ["Setup", "Script set", "Approve", "Publish (verify)", "Published"];
  const e = env || {};
  const status = typeof e.status === "string" ? e.status : "";
  const hasScript =
    Boolean(e.current_script) ||
    (typeof e.script_revision === "number" && e.script_revision > 0) ||
    Boolean(e.script_sha256);
  let currentIndex = 0;
  let actorText = "";
  if (status === "published") {
    currentIndex = 4;
    const { version } = environmentPublishInfo(e);
    actorText = version !== null ? `Published v${version}.` : "Published.";
  } else if (status === "publishing") {
    currentIndex = 3;
    actorText = e.provider
      ? `Verifying the setup on a ${e.provider === "sprites" ? "Sprites" : e.provider} VM...`
      : "Verifying the setup on a VM...";
  } else if (status === "approved") {
    currentIndex = 3;
    actorText = e.last_publish_error
      ? "Approved. Publish again when ready."
      : "Approved. Publish when ready.";
  } else if (status === "pending_approval") {
    currentIndex = 2;
    const rev =
      typeof e.pending_script_revision === "number"
        ? e.pending_script_revision
        : typeof e.script_revision === "number"
          ? e.script_revision
          : null;
    actorText = rev ? `Waiting for you to approve script rev ${rev}.` : "Waiting for you to approve the setup script.";
  } else if (hasScript) {
    // draft (or unknown status) with a script set, awaiting submission.
    currentIndex = 2;
    const rev = typeof e.script_revision === "number" && e.script_revision > 0 ? e.script_revision : null;
    actorText = rev
      ? `Script rev ${rev} set. Waiting for the setup session to submit it for approval.`
      : "Script set. Waiting for the setup session to submit it for approval.";
  } else {
    // draft (or unknown status) with no script yet.
    currentIndex = 1;
    actorText = "Waiting for the setup session to set a script.";
  }
  const steps: EnvPublishStep[] = labels.map((label, i) => ({
    label,
    state: i < currentIndex || (status === "published" && i <= currentIndex) ? "done" : i === currentIndex ? "current" : "todo",
  }));
  return { steps, currentIndex, actorText };
}

/**
 * ENC-1003: render a raw publish failure as one plain sentence. Quota
 * failures (free_plan_limit, quota, or a 402-shaped message) read as a
 * sprite quota message. Other messages keep the daemon's own sentence
 * with JSON-ish braces stripped. Empty input reads as a generic failure.
 * Never returns raw JSON.
 */
export function publishErrorMessage(raw: string | null | undefined): string {
  const generic = "Publish failed. Try again.";
  const quotaMessage =
    "Sprite quota reached. Free a sprite or wait for one to finish. A live sprite may be holding the free plan slot.";
  const quotaPattern = /free[_\s-]?plan[_\s-]?limit|quota|\b402\b/i;
  if (typeof raw !== "string") return generic;
  let text = raw.trim();
  if (!text) return generic;
  if (quotaPattern.test(text)) return quotaMessage;
  let fromJson = false;
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as { error?: unknown; message?: unknown } | null;
      const inner =
        parsed && typeof parsed.error === "string"
          ? parsed.error
          : parsed && typeof parsed.message === "string"
            ? parsed.message
            : "";
      if (!inner.trim()) return generic;
      text = inner.trim();
      fromJson = true;
    } catch {
      return generic;
    }
  }
  if (quotaPattern.test(text)) return quotaMessage;
  if (fromJson) return text;
  const cleaned = text
    .replace(/[{}]/g, " ")
    .replace(/^\s*"(error|message)"\s*:\s*"/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return generic;
  return cleaned;
}

export interface FilterableEnvironment {
  name?: string | null;
  provider?: string | null;
  status?: string | null;
  archived?: boolean;
  current_script?: string | null;
  published_script?: string | null;
}

export interface EnvironmentFilterOptions {
  query?: string;
  status?: string;
  provider?: string;
  archivedMode?: "exclude" | "only" | "include";
}

export interface EnvironmentCounts {
  total: number;
  pending_approval: number;
  approved: number;
  publishing: number;
  published: number;
  draft: number;
  archived: number;
}

/**
 * Filter environments by archived visibility, status, provider, and text query.
 */
export function filterEnvironments<T extends FilterableEnvironment>(
  envs: readonly T[],
  opts?: EnvironmentFilterOptions,
): T[] {
  if (!Array.isArray(envs)) return [];
  const o = opts || {};
  const archivedMode = o.archivedMode || "exclude";
  const status = o.status || "all";
  const provider = o.provider || "all";
  const q = typeof o.query === "string" ? o.query.trim().toLowerCase() : "";

  return envs.filter((e) => {
    if (!e) return false;
    const isArch = Boolean(e.archived);
    if (archivedMode === "exclude" && isArch) return false;
    if (archivedMode === "only" && !isArch) return false;
    if (status !== "all" && e.status !== status) return false;
    if (provider !== "all" && (e.provider || "") !== provider) return false;
    if (q) {
      const hay = [e.name, e.provider, e.current_script, e.published_script]
        .filter(Boolean)
        .join("\n")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/**
 * Count environments across lifecycle statuses (excluding archived from main total).
 */
export function computeEnvironmentCounts(envs: readonly FilterableEnvironment[]): EnvironmentCounts {
  const counts: EnvironmentCounts = {
    total: 0,
    pending_approval: 0,
    approved: 0,
    publishing: 0,
    published: 0,
    draft: 0,
    archived: 0,
  };
  if (!Array.isArray(envs)) return counts;
  for (const e of envs) {
    if (!e) continue;
    if (e.archived) {
      counts.archived += 1;
      continue;
    }
    counts.total += 1;
    if (e.status === "pending_approval") counts.pending_approval += 1;
    else if (e.status === "approved") counts.approved += 1;
    else if (e.status === "publishing") counts.publishing += 1;
    else if (e.status === "published") counts.published += 1;
    else if (e.status === "draft") counts.draft += 1;
  }
  return counts;
}

/** Internal session-detail tab ids. */
export type SessionViewTab = "toolcalls" | "events" | "messages" | "files" | "processes" | "notes";

/** Parsed session-detail view params; only present params are set. */
export interface ParsedSessionView {
  tab?: SessionViewTab;
  q?: string;
  status?: string;
  type?: string;
  focus?: string;
}

/** Session-detail view to serialize into the URL search string. */
export interface SessionViewToSerialize {
  tab: SessionViewTab;
  q?: string;
  status?: string;
  type?: string;
  focus?: string;
}

/**
 * Parse a session-detail search string into tab and per-tab filter params.
 * The toolcalls tab uses the URL form "tool-calls"; an unknown tab value is
 * dropped (tab stays undefined). q/status/type/focus are present only when
 * the param exists, so an explicit empty type ("type=") survives as "".
 * Pure.
 */
export function parseSessionViewFromSearch(search: string): ParsedSessionView {
  const params = new URLSearchParams(typeof search === "string" ? search : "");
  const out: ParsedSessionView = {};
  const rawTab = params.get("tab");
  if (rawTab === "tool-calls") out.tab = "toolcalls";
  else if (rawTab === "events" || rawTab === "messages" || rawTab === "files" || rawTab === "processes" || rawTab === "notes") {
    out.tab = rawTab;
  }
  if (params.has("q")) out.q = params.get("q") ?? "";
  if (params.has("status")) out.status = params.get("status") ?? "";
  if (params.has("type")) out.type = params.get("type") ?? "";
  if (params.has("focus")) out.focus = params.get("focus") ?? "";
  return out;
}

/**
 * Serialize a session-detail view into a search string ("?tab=...").
 * The tab is always set (toolcalls uses the URL form "tool-calls");
 * q/status/type/focus are set only when provided (not undefined), so an
 * explicit empty type is preserved as "type=". Returns "" only if the
 * params end up empty, which cannot happen while tab is always set. Pure.
 */
export function buildSessionViewSearch(view: SessionViewToSerialize): string {
  const params = new URLSearchParams();
  params.set("tab", view.tab === "toolcalls" ? "tool-calls" : view.tab);
  if (view.q !== undefined) params.set("q", view.q);
  if (view.status !== undefined) params.set("status", view.status);
  if (view.type !== undefined) params.set("type", view.type);
  if (view.focus !== undefined) params.set("focus", view.focus);
  const text = params.toString();
  return text ? `?${text}` : "";
}

// ---- Structured event descriptors (ENC-1139) ----
// Human labels, mono badges, one-line summaries, and labelled drawer
// fields for every event type in types.ts. Payload shapes mirror the
// emit sites (agent.ts, daemon.ts) and the folds (fold-cache.ts,
// store.ts). Unknown types fall back to a compact-JSON descriptor.

export interface EventField {
  label: string;
  value: string;
}

export interface EventDescriptor {
  label: string;
  badge: string;
  summary: (payload: Record<string, unknown>) => string;
  fields: (payload: Record<string, unknown>) => EventField[];
}

function evObj(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {};
}

function evStr(p: Record<string, unknown>, key: string): string {
  const v = p[key];
  return typeof v === "string" ? v : "";
}

function evFirstLine(text: string): string {
  return text.split("\n")[0].trim();
}

function evText(p: Record<string, unknown>, key: string): string {
  return evFirstLine(evStr(p, key));
}

function evNum(p: Record<string, unknown>, key: string): number | null {
  const v = p[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function evVal(v: unknown): string {
  if (typeof v === "string") return evFirstLine(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `${v.length} items`;
  try {
    return evFirstLine(JSON.stringify(v) ?? "");
  } catch {
    return "";
  }
}

function evFields(p: Record<string, unknown>, spec: readonly (readonly [string, string])[]): EventField[] {
  const out: EventField[] = [];
  for (const [key, label] of spec) {
    const v = p[key];
    if (v === undefined || v === null || v === "") continue;
    const value = evVal(v);
    if (value) out.push({ label, value });
  }
  return out;
}

function evJoin(parts: readonly string[]): string {
  return parts.filter((part) => part.length > 0).join(" · ");
}

function evToolFailed(p: Record<string, unknown>): boolean {
  if (evStr(p, "error")) return true;
  const exit = p["exit_status"];
  if (typeof exit === "number") return exit !== 0;
  if (typeof exit === "string") return exit !== "" && exit !== "0" && exit !== "ok";
  return false;
}

function evTodoCounts(p: Record<string, unknown>): { total: number; done: number } {
  const todos = Array.isArray(p["todos"]) ? p["todos"] : [];
  let done = 0;
  for (const t of todos) {
    if (t !== null && typeof t === "object") {
      const status = (t as Record<string, unknown>)["status"];
      if (status === "done" || status === "completed" || status === "complete") done += 1;
    }
  }
  return { total: todos.length, done };
}

function evDurationField(p: Record<string, unknown>): EventField[] {
  const ms = evNum(p, "duration_ms");
  return ms !== null ? [{ label: "Duration", value: `${formatDuration(ms)} (${ms} ms)` }] : [];
}

function evRevision(p: Record<string, unknown>): string {
  const rev = evNum(p, "script_revision");
  return rev !== null ? `revision ${rev}` : "";
}

export const EVENT_DESCRIPTORS: Record<string, EventDescriptor> = {
  "session.created": {
    label: "Session created",
    badge: "created",
    summary: (raw) => {
      const p = evObj(raw);
      return (
        evJoin([evStr(p, "environment"), evStr(p, "project"), evStr(p, "provider"), evStr(p, "kind")]) ||
        "Session created"
      );
    },
    fields: (raw) => {
      const p = evObj(raw);
      return evFields(p, [
        ["environment", "Environment"],
        ["project", "Project"],
        ["provider", "Provider"],
        ["kind", "Kind"],
        ["initial_status", "Initial status"],
        ["published_script_revision", "Published script revision"],
      ]);
    },
  },
  "session.state_changed": {
    label: "State changed",
    badge: "state",
    summary: (raw) => {
      const p = evObj(raw);
      const to = evStr(p, "status");
      const from = evStr(p, "from") || evStr(p, "previous_status") || evStr(p, "prev_status");
      const head = from && to ? `${from} -> ${to}` : to ? `-> ${to}` : "State changed";
      const reason = evText(p, "reason");
      return reason ? `${head} (${reason})` : head;
    },
    fields: (raw) => {
      const p = evObj(raw);
      return [
        ...evFields(p, [
          ["from", "From"],
          ["previous_status", "From"],
          ["status", "Status"],
          ["environment", "Environment"],
          ["script_revision", "Script revision"],
          ["reason", "Reason"],
          ["source", "Source"],
        ]),
        ...evDurationField(p),
      ];
    },
  },
  "todos.updated": {
    label: "Todos updated",
    badge: "todos",
    summary: (raw) => {
      const { total, done } = evTodoCounts(evObj(raw));
      return total > 0 ? `${done} of ${total} todos done` : "Todos updated";
    },
    fields: (raw) => {
      const { total, done } = evTodoCounts(evObj(raw));
      return total > 0 ? [{ label: "Todos", value: `${done} done of ${total} total` }] : [];
    },
  },
  "message.posted": {
    label: "Message posted",
    badge: "msg",
    summary: (raw) => evText(evObj(raw), "text") || "Message posted",
    fields: (raw) => evFields(evObj(raw), [["text", "Message"]]),
  },
  "tool_call.started": {
    label: "Tool call started",
    badge: "tool+",
    summary: (raw) => {
      const p = evObj(raw);
      const tool = evStr(p, "tool");
      const target = evText(p, "target");
      return evJoin([tool, target]) || "Tool call started";
    },
    fields: (raw) =>
      evFields(evObj(raw), [
        ["tool", "Tool"],
        ["target", "Target"],
        ["call_id", "Call ID"],
      ]),
  },
  "tool_call.finished": {
    label: "Tool call finished",
    badge: "tool",
    summary: (raw) => {
      const p = evObj(raw);
      const tool = evStr(p, "tool") || "Tool call";
      const error = evText(p, "error");
      if (error) return `Failed: ${error}`;
      const exit = p["exit_status"];
      if (typeof exit === "number" || typeof exit === "string") return `${tool} exit ${exit}`;
      return `${tool} finished`;
    },
    fields: (raw) => {
      const p = evObj(raw);
      return [
        ...evFields(p, [
          ["tool", "Tool"],
          ["call_id", "Call ID"],
          ["process_id", "Process ID"],
        ]),
        ...evDurationField(p),
        ...evFields(p, [
          ["exit_status", "Exit"],
          ["error", "Error"],
        ]),
      ];
    },
  },
  "process.started": {
    label: "Process started",
    badge: "proc+",
    summary: (raw) => {
      const p = evObj(raw);
      const pid = evNum(p, "pid");
      return evText(p, "command") || (pid !== null ? `pid ${pid}` : "Process started");
    },
    fields: (raw) =>
      evFields(evObj(raw), [
        ["command", "Command"],
        ["pid", "PID"],
        ["process_id", "Process ID"],
      ]),
  },
  "process.exited": {
    label: "Process exited",
    badge: "proc",
    summary: (raw) => {
      const p = evObj(raw);
      const code = evNum(p, "exit_code");
      if (code !== null) return `exit ${code}`;
      return evText(p, "note") || "Process exited";
    },
    fields: (raw) =>
      evFields(evObj(raw), [
        ["process_id", "Process ID"],
        ["exit_code", "Exit code"],
        ["note", "Note"],
      ]),
  },
  "checkpoint.created": {
    label: "Checkpoint created",
    badge: "ckpt+",
    summary: (raw) => {
      const p = evObj(raw);
      const ref =
        evStr(p, "checkpoint_ref") || evStr(p, "checkpoint_id") || evStr(p, "ref") || evStr(p, "id");
      return ref || "Checkpoint created";
    },
    fields: (raw) =>
      evFields(evObj(raw), [
        ["checkpoint_ref", "Checkpoint"],
        ["checkpoint_id", "Checkpoint"],
        ["ref", "Checkpoint"],
        ["id", "Checkpoint ID"],
        ["name", "Name"],
        ["source", "Source"],
      ]),
  },
  "intent.note_left": {
    label: "Note left",
    badge: "note",
    summary: (raw) => evText(evObj(raw), "text") || "Note left",
    fields: (raw) =>
      evFields(evObj(raw), [
        ["text", "Note"],
        ["source", "Source"],
      ]),
  },
  "session.heartbeat": {
    label: "Heartbeat",
    badge: "hb",
    summary: (raw) => {
      const p = evObj(raw);
      return evStr(p, "status") || "Heartbeat";
    },
    fields: (raw) => evFields(evObj(raw), [["status", "Status"]]),
  },
  "session.waiting": {
    label: "Session waiting",
    badge: "wait",
    summary: (raw) => evText(evObj(raw), "question") || "Session waiting",
    fields: (raw) => evFields(evObj(raw), [["question", "Question"]]),
  },
  "session.resumed": {
    label: "Session resumed",
    badge: "resume",
    summary: () => "Session resumed",
    fields: () => [],
  },
  "session.completed": {
    label: "Session completed",
    badge: "done",
    summary: (raw) => evText(evObj(raw), "summary") || "Session completed",
    fields: (raw) => evFields(evObj(raw), [["summary", "Summary"]]),
  },
  "session.failed": {
    label: "Session failed",
    badge: "failed",
    summary: (raw) => {
      const p = evObj(raw);
      const error = evText(p, "error");
      if (error) return error;
      const phase = evStr(p, "phase");
      return phase ? `Failed (${phase})` : "Session failed";
    },
    fields: (raw) => {
      const p = evObj(raw);
      return [
        ...evFields(p, [
          ["error", "Error"],
          ["phase", "Phase"],
          ["environment", "Environment"],
          ["script_revision", "Script revision"],
          ["exit_code", "Exit code"],
        ]),
        ...evDurationField(p),
      ];
    },
  },
  "session.archived": {
    label: "Session archived",
    badge: "arch",
    summary: (raw) => evStr(evObj(raw), "source") || "Session archived",
    fields: (raw) => evFields(evObj(raw), [["source", "Source"]]),
  },
  "session.unarchived": {
    label: "Session unarchived",
    badge: "unarch",
    summary: (raw) => evStr(evObj(raw), "source") || "Session unarchived",
    fields: (raw) => evFields(evObj(raw), [["source", "Source"]]),
  },
  "session.diff_captured": {
    label: "Diff captured",
    badge: "diff",
    summary: (raw) => {
      const p = evObj(raw);
      const base = evStr(p, "base");
      const diff = evStr(p, "diff");
      const parts: string[] = [];
      if (base) parts.push(`base ${base}`);
      if (diff) parts.push(`${diff.length} chars`);
      if (p["truncated"] === true) parts.push("truncated");
      return parts.length ? `Diff captured (${parts.join(", ")})` : "Diff captured";
    },
    fields: (raw) => {
      const p = evObj(raw);
      const diff = evStr(p, "diff");
      const out = evFields(p, [["base", "Base"]]);
      if (diff) out.push({ label: "Diff size", value: `${diff.length} chars` });
      if (typeof p["truncated"] === "boolean") {
        out.push({ label: "Truncated", value: p["truncated"] ? "yes" : "no" });
      }
      return out;
    },
  },
  "env.setup_started": {
    label: "Environment setup started",
    badge: "env+",
    summary: (raw) => {
      const p = evObj(raw);
      return evJoin([evStr(p, "environment"), evStr(p, "provider")]) || "Environment setup started";
    },
    fields: (raw) =>
      evFields(evObj(raw), [
        ["environment", "Environment"],
        ["provider", "Provider"],
      ]),
  },
  "env.script_updated": {
    label: "Environment script updated",
    badge: "script",
    summary: (raw) => {
      const p = evObj(raw);
      return evJoin([evStr(p, "environment"), evRevision(p)]) || "Environment script updated";
    },
    fields: (raw) => {
      const p = evObj(raw);
      const out = evFields(p, [
        ["environment", "Environment"],
        ["script_revision", "Script revision"],
        ["script_sha256", "Script SHA-256"],
      ]);
      const script = evStr(p, "script");
      if (script) out.push({ label: "Script size", value: `${script.length} chars` });
      return out;
    },
  },
  "env.approval_requested": {
    label: "Environment approval requested",
    badge: "env?",
    summary: (raw) => {
      const p = evObj(raw);
      return evJoin([evStr(p, "environment"), evRevision(p)]) || "Environment approval requested";
    },
    fields: (raw) =>
      evFields(evObj(raw), [
        ["environment", "Environment"],
        ["script_revision", "Script revision"],
        ["script_sha256", "Script SHA-256"],
      ]),
  },
  "env.approved": {
    label: "Environment approved",
    badge: "env✓",
    summary: (raw) => {
      const p = evObj(raw);
      return evJoin([evStr(p, "environment"), evRevision(p)]) || "Environment approved";
    },
    fields: (raw) =>
      evFields(evObj(raw), [
        ["environment", "Environment"],
        ["script_revision", "Script revision"],
        ["script_sha256", "Script SHA-256"],
        ["source", "Source"],
      ]),
  },
  "env.rejected": {
    label: "Environment rejected",
    badge: "env✗",
    summary: (raw) => {
      const p = evObj(raw);
      return evJoin([evStr(p, "environment"), evRevision(p)]) || "Environment rejected";
    },
    fields: (raw) =>
      evFields(evObj(raw), [
        ["environment", "Environment"],
        ["script_revision", "Script revision"],
        ["script_sha256", "Script SHA-256"],
        ["source", "Source"],
      ]),
  },
  "env.publish_started": {
    label: "Environment publish started",
    badge: "env↑",
    summary: (raw) => {
      const p = evObj(raw);
      const target = evNum(p, "target_version");
      return (
        evJoin([evStr(p, "environment"), target !== null ? `target version ${target}` : "", evRevision(p)]) ||
        "Environment publish started"
      );
    },
    fields: (raw) =>
      evFields(evObj(raw), [
        ["environment", "Environment"],
        ["target_version", "Target version"],
        ["script_revision", "Script revision"],
        ["script_sha256", "Script SHA-256"],
        ["provider", "Provider"],
        ["strategy", "Strategy"],
        ["verify_session_id", "Verify session ID"],
      ]),
  },
  "env.published": {
    label: "Environment published",
    badge: "env✓",
    summary: (raw) => {
      const p = evObj(raw);
      const version = evNum(p, "version");
      return (
        evJoin([
          evStr(p, "environment"),
          version !== null ? `version ${version}` : "",
          evStr(p, "provider"),
        ]) || "Environment published"
      );
    },
    fields: (raw) => {
      const p = evObj(raw);
      return [
        ...evFields(p, [
          ["environment", "Environment"],
          ["version", "Version"],
          ["script_revision", "Script revision"],
          ["provider", "Provider"],
          ["strategy", "Strategy"],
          ["checkpoint_ref", "Checkpoint"],
          ["checkpoint_source_ref", "Checkpoint source"],
          ["checkpoint_error", "Checkpoint error"],
        ]),
        ...evDurationField({ duration_ms: evNum(p, "verification_duration_ms") }),
      ];
    },
  },
  "env.publish_failed": {
    label: "Environment publish failed",
    badge: "env✗",
    summary: (raw) => {
      const p = evObj(raw);
      const error = evText(p, "error");
      return error ? `Failed: ${error}` : "Environment publish failed";
    },
    fields: (raw) => {
      const p = evObj(raw);
      return [
        ...evFields(p, [
          ["environment", "Environment"],
          ["error", "Error"],
          ["script_revision", "Script revision"],
          ["provider", "Provider"],
          ["verify_session_id", "Verify session ID"],
          ["exit_code", "Exit code"],
          ["timed_out", "Timed out"],
        ]),
        ...evDurationField(p),
      ];
    },
  },
  "env.checkpoint_reaped": {
    label: "Environment checkpoint reaped",
    badge: "ckpt−",
    summary: (raw) => {
      const p = evObj(raw);
      return evJoin([evStr(p, "environment"), evStr(p, "reason")]) || "Environment checkpoint reaped";
    },
    fields: (raw) =>
      evFields(evObj(raw), [
        ["environment", "Environment"],
        ["checkpoint_ref", "Checkpoint"],
        ["checkpoint_source_ref", "Checkpoint source"],
        ["reason", "Reason"],
      ]),
  },
  "env.archived": {
    label: "Environment archived",
    badge: "arch",
    summary: (raw) => {
      const p = evObj(raw);
      return evStr(p, "environment") || "Environment archived";
    },
    fields: (raw) =>
      evFields(evObj(raw), [
        ["environment", "Environment"],
        ["source", "Source"],
      ]),
  },
  "env.unarchived": {
    label: "Environment unarchived",
    badge: "unarch",
    summary: (raw) => {
      const p = evObj(raw);
      return evStr(p, "environment") || "Environment unarchived";
    },
    fields: (raw) =>
      evFields(evObj(raw), [
        ["environment", "Environment"],
        ["source", "Source"],
      ]),
  },
  "env.secret_bound": {
    label: "Secret bound",
    badge: "secret+",
    summary: (raw) => evStr(evObj(raw), "secret_name") || "Secret bound",
    fields: (raw) =>
      evFields(evObj(raw), [
        ["secret_name", "Secret name"],
        ["environment", "Environment"],
        ["source", "Source"],
      ]),
  },
  "env.secret_unbound": {
    label: "Secret unbound",
    badge: "secret−",
    summary: (raw) => evStr(evObj(raw), "secret_name") || "Secret unbound",
    fields: (raw) =>
      evFields(evObj(raw), [
        ["secret_name", "Secret name"],
        ["environment", "Environment"],
        ["source", "Source"],
      ]),
  },
  "admin.audit": {
    label: "Admin audit",
    badge: "audit",
    summary: (raw) => {
      const p = evObj(raw);
      const action = evStr(p, "action") || evStr(p, "event") || evStr(p, "type");
      if (action) return action;
      const keys = Object.keys(p);
      return keys.length ? `Admin audit (${keys.length} fields)` : "Admin audit";
    },
    fields: (raw) => {
      const p = evObj(raw);
      const out: EventField[] = [];
      for (const key of Object.keys(p)) {
        const value = evVal(p[key]);
        if (value) out.push({ label: key, value });
      }
      return out;
    },
  },
};

/**
 * Descriptor for an event: the curated entry for known types, and an
 * "Unknown event" fallback (badge "?", compact-JSON first line as the
 * summary) for anything else. The raw type stays visible in the row
 * drawer, so a new event type never renders as a bare code.
 */
export function eventDescriptor(type: string, payload?: Record<string, unknown>): EventDescriptor {
  const known = EVENT_DESCRIPTORS[type];
  if (known) return known;
  const p = evObj(payload);
  let compact = "";
  try {
    compact = evFirstLine(JSON.stringify(p) ?? "");
  } catch {
    compact = "";
  }
  return {
    label: "Unknown event",
    badge: "?",
    summary: () => compact || "Unknown event",
    fields: () => {
      const out: EventField[] = [];
      for (const key of Object.keys(p)) {
        const value = evVal(p[key]);
        if (value) out.push({ label: key, value });
      }
      return out;
    },
  };
}

/** Whether a tool_call.finished payload describes a failed call. */
export function toolCallFinishedFailed(payload: Record<string, unknown>): boolean {
  return evToolFailed(evObj(payload));
}

/** Human label for an event type ("Unknown event" for unlisted types). */
export function eventTypeLabel(type: string): string {
  return eventDescriptor(type).label;
}
