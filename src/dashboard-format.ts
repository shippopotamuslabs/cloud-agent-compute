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
 * Shorten a long identifier for table display: ids longer than twelve
 * characters keep their first twelve plus an ellipsis; shorter ids
 * render whole.
 */
export function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 12)}…` : id;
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
 * (falling back to created_at) is older than ZOMBIE_STALE_MS. An
 * unparseable timestamp cannot prove staleness, so it is not a zombie.
 */
export function isZombieSession(
  s: ZombieLikeSession | null | undefined,
  now?: number | Date,
): boolean {
  if (!s || s.live) return false;
  if (s.status === "done" || s.status === "failed" || s.status === "stopped") return false;
  const ms = Date.parse((s.last_activity_at || s.created_at) || "");
  if (Number.isNaN(ms)) return false;
  const nowMs = now instanceof Date ? now.getTime() : typeof now === "number" ? now : Date.now();
  return nowMs - ms > ZOMBIE_STALE_MS;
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

export interface DisplayableSession {
  session_id: string;
  title?: string | null;
}

/** Display name for a session: the agent-supplied title when present, else the short id with an ellipsis. */
export function sessionDisplayName(sess: DisplayableSession): string {
  if (sess.title && sess.title.trim()) return sess.title;
  return `${sess.session_id.slice(0, 8)}…`;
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
    actorText =
      typeof e.version === "number" && e.version > 0 ? `Published v${e.version}.` : "Published.";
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
export type ParsedDiffLineKind = "context" | "add" | "del" | "hunk";

export interface ParsedDiffLine {
  kind: ParsedDiffLineKind;
  text: string;
}

export type ParsedDiffFileStatus = "added" | "deleted" | "modified";

export interface ParsedDiffFile {
  path: string;
  /** Previous path, present only when the file was renamed (old path differs from path). */
  oldPath?: string;
  status: ParsedDiffFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  lines: ParsedDiffLine[];
}

/**
 * Parse unified git diff text into per-file entries (ENC-1014). Handles
 * `diff --git a/X b/Y` headers, new/deleted file modes, ---/+++ lines
 * (including /dev/null), rename/copy from-to lines, and binary files
 * (flagged with no hunks). Addition/deletion counts cover hunk body lines
 * only, never the +++/--- header lines. Lines before the first @@ of a
 * file are headers, not counts. Empty input returns []. CRLF input is
 * tolerated. Pure and self-contained (no module-scope state).
 */
export function parseUnifiedDiff(diffText: string | null | undefined): ParsedDiffFile[] {
  if (typeof diffText !== "string" || !diffText.trim()) return [];

  function unquote(p: string): string {
    const t = p.trim();
    if (t.length >= 2 && t.charAt(0) === '"' && t.charAt(t.length - 1) === '"') {
      try {
        const parsed = JSON.parse(t);
        if (typeof parsed === "string") return parsed;
      } catch {
        return t.slice(1, -1);
      }
    }
    return t;
  }

  function stripPrefix(p: string, prefix: string): string {
    let t = unquote(p.split("\t")[0]);
    if (t.startsWith(prefix)) t = t.slice(prefix.length);
    return t;
  }

  function parseGitHeader(line: string): { oldPath: string; newPath: string } | null {
    const rest = line.slice("diff --git ".length).trim();
    if (!rest) return null;
    if (rest.charAt(0) === '"') {
      const firstEnd = rest.indexOf('" ', 1);
      if (firstEnd === -1) return null;
      return {
        oldPath: stripPrefix(rest.slice(0, firstEnd + 1), "a/"),
        newPath: stripPrefix(rest.slice(firstEnd + 2), "b/"),
      };
    }
    const sep = rest.indexOf(" b/");
    if (sep === -1) {
      const sep2 = rest.indexOf(" ");
      if (sep2 === -1) return null;
      return { oldPath: stripPrefix(rest.slice(0, sep2), "a/"), newPath: stripPrefix(rest.slice(sep2 + 1), "b/") };
    }
    return { oldPath: stripPrefix(rest.slice(0, sep), "a/"), newPath: stripPrefix(rest.slice(sep + 1), "b/") };
  }

  interface DraftFile {
    oldPath: string;
    newPath: string;
    added: boolean;
    deleted: boolean;
    oldIsDevNull: boolean;
    newIsDevNull: boolean;
    binary: boolean;
    additions: number;
    deletions: number;
    lines: ParsedDiffLine[];
    inHunks: boolean;
  }

  const drafts: DraftFile[] = [];
  let current: DraftFile | null = null;

  function startFile(): DraftFile {
    current = {
      oldPath: "",
      newPath: "",
      added: false,
      deleted: false,
      oldIsDevNull: false,
      newIsDevNull: false,
      binary: false,
      additions: 0,
      deletions: 0,
      lines: [],
      inHunks: false,
    };
    drafts.push(current);
    return current;
  }

  const rawLines = diffText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      const file = startFile();
      const parsed = parseGitHeader(line);
      if (parsed) {
        file.oldPath = parsed.oldPath;
        file.newPath = parsed.newPath;
      }
      continue;
    }
    if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      const file = current || startFile();
      file.binary = true;
      const body = line.slice("Binary files ".length, line.length - " differ".length);
      const sep = body.indexOf(" and ");
      if (sep !== -1) {
        const left = stripPrefix(body.slice(0, sep), "a/");
        const right = stripPrefix(body.slice(sep + 5), "b/");
        if (left !== "/dev/null") file.oldPath = left;
        else file.oldIsDevNull = true;
        if (right !== "/dev/null") file.newPath = right;
        else file.newIsDevNull = true;
      }
      continue;
    }
    if (!current) {
      if (line.startsWith("--- ")) startFile();
      else continue;
    }
    const file: DraftFile = current ?? startFile();
    if (!file.inHunks) {
      if (line.startsWith("new file mode")) {
        file.added = true;
      } else if (line.startsWith("deleted file mode")) {
        file.deleted = true;
      } else if (line.startsWith("GIT binary patch")) {
        file.binary = true;
      } else if (line.startsWith("rename from ")) {
        file.oldPath = stripPrefix(line.slice("rename from ".length), "a/");
      } else if (line.startsWith("rename to ")) {
        file.newPath = stripPrefix(line.slice("rename to ".length), "b/");
      } else if (line.startsWith("copy from ")) {
        file.oldPath = stripPrefix(line.slice("copy from ".length), "a/");
      } else if (line.startsWith("copy to ")) {
        file.newPath = stripPrefix(line.slice("copy to ".length), "b/");
      } else if (line.startsWith("--- ")) {
        const p = stripPrefix(line.slice(4), "a/");
        if (p === "/dev/null") file.oldIsDevNull = true;
        else if (p) file.oldPath = p;
      } else if (line.startsWith("+++ ")) {
        const p = stripPrefix(line.slice(4), "b/");
        if (p === "/dev/null") file.newIsDevNull = true;
        else if (p) file.newPath = p;
      } else if (line.startsWith("@@")) {
        file.inHunks = true;
        file.lines.push({ kind: "hunk", text: line });
      }
      continue;
    }
    if (line.startsWith("@@")) {
      file.lines.push({ kind: "hunk", text: line });
    } else if (line.startsWith("+")) {
      file.additions += 1;
      file.lines.push({ kind: "add", text: line });
    } else if (line.startsWith("-")) {
      file.deletions += 1;
      file.lines.push({ kind: "del", text: line });
    } else if (line.startsWith("\\")) {
      // "\ No newline at end of file" marker: metadata, not a content line.
      continue;
    } else {
      file.lines.push({ kind: "context", text: line });
    }
  }

  const files: ParsedDiffFile[] = [];
  for (const d of drafts) {
    const added = d.added || d.oldIsDevNull;
    const deleted = d.deleted || d.newIsDevNull;
    const status: ParsedDiffFileStatus = added ? "added" : deleted ? "deleted" : "modified";
    let path = d.newPath || d.oldPath;
    if (status === "deleted" && d.oldPath) path = d.oldPath;
    const file: ParsedDiffFile = {
      path,
      status,
      additions: d.additions,
      deletions: d.deletions,
      binary: d.binary,
      lines: d.lines,
    };
    if (d.oldPath && d.oldPath !== path && !added) file.oldPath = d.oldPath;
    files.push(file);
  }
  return files;
}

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
