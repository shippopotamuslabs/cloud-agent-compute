import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  SESSION_STATUS_CATEGORIES,
  deriveSessionFacets,
  formatRelativeTime,
  formatTimestamp,
  filterSessions,
  groupSessionsForTree,
  isArchivableSession,
  isFinishedStatus,
  isZombieSession,
  sessionDisplayName,
  sessionStatusCategory,
  sortSessions,
  sortSessionsByActivity,
  type SessionTreeGroupBy,
} from "../../dashboard-format.js";
import { api, copyToClipboard } from "../api.js";
import { Chevron } from "../components/Chevron.js";
import { InlineConfirm } from "../components/InlineConfirm.js";
import { useDashboardActions } from "../context.js";
import type { SessionFacets, SessionSummary, SessionsFilterState } from "../types.js";

const ALL_STATUS_CATEGORIES = SESSION_STATUS_CATEGORIES.map((c) => c.id as string);

function splitParam(raw: string | null): string[] | null {
  if (raw === null) return null;
  return raw.split(",").map((x) => x.trim()).filter(Boolean);
}

/**
 * URL encoding (ENC-1002): q is the search text; status is a comma list
 * of category ids (absent = all five, "status=" = none); archived=include
 * or archived=only (only = archived with no status categories, the legacy
 * only-archived view); env is a comma list (absent = all environments,
 * "env=" = none); kind is run/setup; sort is activity-desc, project-asc,
 * and similar key-direction pairs. Legacy single-value status/env/sort
 * params still parse.
 */
export function parseSessionsFilterFromSearch(search: string): SessionsFilterState {
  const p = new URLSearchParams(search || "");
  const arch = p.get("archived");
  let statusCategories: string[];
  let includeArchived = false;
  const statusRaw = p.get("status");
  if (statusRaw === "all" || statusRaw === null) {
    statusCategories = [...ALL_STATUS_CATEGORIES];
  } else if (statusRaw === "") {
    statusCategories = [];
  } else if (statusRaw === "active" || statusRaw === "waiting" || statusRaw === "done" || statusRaw === "failed" || statusRaw === "stopped") {
    statusCategories = [statusRaw];
  } else {
    statusCategories = splitParam(statusRaw)!.filter((id) => ALL_STATUS_CATEGORIES.includes(id));
  }
  if (arch === "include") {
    includeArchived = true;
  } else if (arch === "only") {
    includeArchived = true;
    if (statusRaw === null || statusRaw === "all") statusCategories = [];
  }
  const envRaw = p.get("env");
  const environments =
    envRaw === null || envRaw === "all" ? null : splitParam(envRaw) ?? [];
  const sortRaw = p.get("sort") || "activity";
  let sortBy = "activity";
  let sortDir: "asc" | "desc" = "desc";
  const dashIdx = sortRaw.lastIndexOf("-");
  if (dashIdx > 0 && (sortRaw.endsWith("-asc") || sortRaw.endsWith("-desc"))) {
    sortBy = sortRaw.slice(0, dashIdx);
    sortDir = sortRaw.endsWith("-asc") ? "asc" : "desc";
  } else if (sortRaw === "project") {
    sortBy = "project";
    sortDir = "asc";
  } else if (sortRaw) {
    sortBy = sortRaw;
    sortDir = "desc";
  }
  return {
    query: p.get("q") || "",
    statusCategories,
    includeArchived,
    environments,
    kind: p.get("kind") || "all",
    sortBy,
    sortDir,
  };
}

export function buildSearchFromSessionsFilter(f: SessionsFilterState): string {
  const p = new URLSearchParams();
  if (f.query) p.set("q", f.query);
  const cats = ALL_STATUS_CATEGORIES.filter((id) => f.statusCategories.includes(id));
  if (cats.length !== ALL_STATUS_CATEGORIES.length) p.set("status", cats.join(","));
  if (f.includeArchived) p.set("archived", cats.length === 0 ? "only" : "include");
  if (f.environments !== null) p.set("env", f.environments.join(","));
  if (f.kind !== "all") p.set("kind", f.kind);
  if (!(f.sortBy === "activity" && f.sortDir === "desc")) p.set("sort", `${f.sortBy}-${f.sortDir}`);
  const qs = p.toString();
  return qs ? `/?${qs}` : "/";
}

function isSessionsFiltered(f: SessionsFilterState): boolean {
  return (
    Boolean(f.query) ||
    f.statusCategories.length !== ALL_STATUS_CATEGORIES.length ||
    f.includeArchived ||
    f.environments !== null ||
    f.kind !== "all" ||
    f.sortBy !== "activity" ||
    f.sortDir !== "desc"
  );
}

function sessionsFiltersEqual(a: SessionsFilterState, b: SessionsFilterState): boolean {
  const aEnvs = a.environments;
  const bEnvs = b.environments;
  return (
    a.query === b.query &&
    a.includeArchived === b.includeArchived &&
    a.kind === b.kind &&
    a.sortBy === b.sortBy &&
    a.sortDir === b.sortDir &&
    a.statusCategories.length === b.statusCategories.length &&
    a.statusCategories.every((c, i) => c === b.statusCategories[i]) &&
    ((aEnvs === null && bEnvs === null) ||
      (aEnvs !== null &&
        bEnvs !== null &&
        aEnvs.length === bEnvs.length &&
        aEnvs.every((e, i) => e === bEnvs[i])))
  );
}

const DEFAULT_FILTER: SessionsFilterState = {
  query: "",
  statusCategories: [...ALL_STATUS_CATEGORIES],
  includeArchived: false,
  environments: null,
  kind: "all",
  sortBy: "activity",
  sortDir: "desc",
};

const SESSIONS_PAGE_SIZE = 50;

/**
 * ENC-1010 paged fetch builder: filter state becomes query params so
 * filtering, sorting, and slicing happen server-side. All five status
 * categories omit the status param; a null environment selection omits
 * the environment param; kind all omits kind. The server sorts only
 * activity and project, so other URL sort keys omit sort and keep
 * their within-group client post-sort.
 */
function buildSessionsPagedPath(f: SessionsFilterState, offset: number, limit: number): string {
  const p = new URLSearchParams();
  p.set("limit", String(limit));
  p.set("offset", String(offset));
  const cats = ALL_STATUS_CATEGORIES.filter((id) => f.statusCategories.includes(id));
  if (cats.length !== ALL_STATUS_CATEGORIES.length) p.set("status", cats.join(","));
  if (f.environments !== null) p.set("environment", f.environments.join(","));
  if (f.kind === "run" || f.kind === "setup") p.set("kind", f.kind);
  p.set("archived", f.includeArchived ? "include" : "exclude");
  if (f.query) p.set("q", f.query);
  if (f.sortBy === "activity" || f.sortBy === "project") p.set("sort", `${f.sortBy}-${f.sortDir}`);
  return `/api/sessions?${p.toString()}`;
}

interface SessionsPageData {
  sessions: SessionSummary[];
  total: number;
  sessionTotal: number;
  runningTotal: number;
  archivableTotal: number;
  facets: SessionFacets;
  legacy: boolean;
}

/**
 * Legacy-only client filter (ENC-1010 pre-deploy tolerance): a daemon
 * that predates paging ignores the params and answers every session,
 * so the old client-side filter applies to that bare array alone.
 * Paged envelopes arrive pre-filtered and never take this path.
 */
function filterLegacySessions(
  sessions: readonly SessionSummary[],
  f: SessionsFilterState,
): SessionSummary[] {
  return filterSessions(sessions, {
    query: f.query,
    categories: [...f.statusCategories, ...(f.includeArchived ? ["archived"] : [])],
    includeArchived: f.includeArchived,
    environments: f.environments,
    kind: f.kind,
  });
}

/**
 * Normalize a paged envelope, tolerating a legacy bare array from a
 * daemon that predates ENC-1010 (it ignores the paging params): the
 * array reads as one fully loaded page, with totals and facets
 * derived from it, so the page keeps working before the deploy.
 */
function normalizeSessionsResponse(data: unknown): SessionsPageData {
  if (Array.isArray(data)) {
    const sessions = data as SessionSummary[];
    return {
      sessions,
      total: sessions.length,
      sessionTotal: sessions.length,
      runningTotal: sessions.filter((s) => s.status === "running").length,
      archivableTotal: sessions.filter(isArchivableSession).length,
      facets: deriveSessionFacets(sessions),
      legacy: true,
    };
  }
  const body = (data ?? {}) as Record<string, unknown>;
  const sessions = Array.isArray(body.sessions) ? (body.sessions as SessionSummary[]) : [];
  const facetsRaw = (body.facets ?? {}) as Record<string, unknown>;
  const facets: SessionFacets = {
    status: (facetsRaw.status as Record<string, number> | undefined) ?? {},
    environments: (facetsRaw.environments as Record<string, number> | undefined) ?? {},
    archived: typeof facetsRaw.archived === "number" ? facetsRaw.archived : 0,
  };
  const hasFacets = facetsRaw.status !== undefined || facetsRaw.environments !== undefined;
  return {
    sessions,
    total: typeof body.total === "number" ? body.total : sessions.length,
    sessionTotal: typeof body.session_total === "number" ? body.session_total : sessions.length,
    runningTotal:
      typeof body.running_total === "number"
        ? body.running_total
        : sessions.filter((s) => s.status === "running").length,
    archivableTotal:
      typeof body.archivable_total === "number" ? body.archivable_total : sessions.filter(isArchivableSession).length,
    facets: hasFacets ? facets : deriveSessionFacets(sessions),
    legacy: false,
  };
}

// ENC-1009: the Sessions page mirrors the sidebar tree grouping choice
// (cac_sidebar_groupby, read with the same validation as SessionTree)
// without a second picker. Collapsed page groups persist separately
// under cac_sessions_page_collapsed so sidebar collapse state never
// hides page rows.
function readSessionsGroupBy(): SessionTreeGroupBy {
  try {
    if (typeof localStorage !== "undefined") {
      const v = localStorage.getItem("cac_sidebar_groupby");
      if (v === "project" || v === "environment" || v === "status" || v === "none") return v;
    }
  } catch {
    // ignore storage errors
  }
  return "project";
}

function readSessionsCollapsedKeys(): string[] {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem("cac_sessions_page_collapsed");
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string");
      }
    }
  } catch {
    // ignore storage errors
  }
  return [];
}

function writeSessionsStorage(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    // ignore storage errors
  }
}

function FunnelIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M3 5h18l-7 8v5l-4 2v-7L3 5z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </svg>
  );
}

type PendingConfirm =
  | { kind: "stop"; sessionId: string }
  | { kind: "reap"; sessionId: string }
  | { kind: "bulk_archive"; count: number };

type HeaderMenuId = "status" | "environment";

export interface SessionsPageProps {
  urlSearch: string;
  refreshTick: number;
  onWaitingCountChange: (count: number) => void;
  zombieStaleMs?: number;
}

export function SessionsPage({ urlSearch, refreshTick, onWaitingCountChange, zombieStaleMs }: SessionsPageProps) {
  const { showToast, triggerRefresh } = useDashboardActions();
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  // ENC-1010 envelope state: filtered total plus unfiltered totals and
  // facets from the latest page response (derived when a pre-deploy
  // daemon answers a legacy bare array; see normalizeSessionsResponse).
  const [total, setTotal] = useState<number | null>(null);
  const [sessionTotal, setSessionTotal] = useState(0);
  const [runningTotal, setRunningTotal] = useState(0);
  const [archivableTotal, setArchivableTotal] = useState(0);
  const [facets, setFacets] = useState<SessionFacets | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<SessionsFilterState>(() => parseSessionsFilterFromSearch(urlSearch));
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [openMenuSessionId, setOpenMenuSessionId] = useState<string | null>(null);
  const [menuOpenUp, setMenuOpenUp] = useState(false);
  const [openHeaderMenu, setOpenHeaderMenu] = useState<HeaderMenuId | null>(null);
  const [groupBy, setGroupBy] = useState<SessionTreeGroupBy>(() => readSessionsGroupBy());
  const [collapsedGroupKeys, setCollapsedGroupKeys] = useState<string[]>(() =>
    readSessionsCollapsedKeys(),
  );
  const reqSeqRef = useRef(0);
  // Mount guard for the refresh effect below: React runs every
  // effect on mount, and the mount fetch belongs to the filter
  // effect, so the refresh effect stands down until refreshTick
  // actually changes. This captures the mount-time prop once; it
  // does not mirror changing state.
  const initialRefreshTickRef = useRef(refreshTick);

  const toggleGroup = useCallback((groupKey: string) => {
    setCollapsedGroupKeys((prev) => {
      const next = prev.includes(groupKey)
        ? prev.filter((k) => k !== groupKey)
        : [...prev, groupKey];
      writeSessionsStorage("cac_sessions_page_collapsed", JSON.stringify(next));
      return next;
    });
  }, []);

  const toggleExpanded = useCallback((sessionId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  }, []);

  useEffect(() => {
    if (openMenuSessionId === null) return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const menuId = target?.closest("[data-row-menu-id]")?.getAttribute("data-row-menu-id");
      if (menuId !== openMenuSessionId) {
        setOpenMenuSessionId(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenMenuSessionId(null);
      }
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenuSessionId]);

  const handleCopyId = useCallback(
    async (sessionId: string) => {
      setOpenMenuSessionId(null);
      try {
        const ok = await copyToClipboard(sessionId);
        if (ok) showToast("Copied to clipboard.", "ok");
        else showToast("Copy unavailable in this browser context.", "err");
      } catch {
        showToast("Copy unavailable in this browser context.", "err");
      }
    },
    [showToast],
  );

  const handleCopySessionIdPill = useCallback(
    async (sessionId: string) => {
      try {
        const ok = await copyToClipboard(sessionId);
        if (ok) showToast("Session ID copied.", "ok");
        else showToast("Copy failed. Try again.", "err");
      } catch {
        showToast("Copy failed. Try again.", "err");
      }
    },
    [showToast],
  );

  const handleOpenMenuToggle = useCallback(
    (sessionId: string, triggerEl: HTMLElement) => {
      if (openMenuSessionId === sessionId) {
        setOpenMenuSessionId(null);
        return;
      }
      const rect = triggerEl.getBoundingClientRect();
      setMenuOpenUp(
        typeof window !== "undefined" &&
          window.innerHeight > 0 &&
          rect.bottom > 0 &&
          rect.bottom + 120 > window.innerHeight,
      );
      setOpenMenuSessionId(sessionId);
    },
    [openMenuSessionId],
  );

  useEffect(() => {
    if (openHeaderMenu === null) return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest("[data-filter-menu]")) {
        setOpenHeaderMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenHeaderMenu(null);
      }
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openHeaderMenu]);

  useEffect(() => {
    const next = parseSessionsFilterFromSearch(urlSearch);
    // A shallow-equal parse keeps the current filter object, so a
    // urlSearch echo of our own replaceState sync (updateFilter
    // below) does not trigger a redundant refetch.
    setFilter((prev) => (sessionsFiltersEqual(prev, next) ? prev : next));
  }, [urlSearch]);

  // ENC-1010: fetch one server-filtered page at the given limit.
  // The sequence number plus the cleanup flag discard stale
  // responses when a newer fetch supersedes this one.
  const fetchSessionsPage = (limit: number) => {
    document.title = "CAC: Sessions";
    // ENC-1009: re-read the sidebar grouping choice on each fetch cycle so
    // changing the sidebar picker while on this page regroups here on the
    // next refresh, with no second picker on the page itself.
    setGroupBy(readSessionsGroupBy());
    const seq = ++reqSeqRef.current;
    let active = true;
    void api<unknown>(buildSessionsPagedPath(filter, 0, limit))
      .then((res) => {
        if (!active || seq !== reqSeqRef.current) return;
        const data = normalizeSessionsResponse(res);
        const pageSessions = data.legacy ? filterLegacySessions(data.sessions, filter) : data.sessions;
        setSessions(data.legacy ? sortSessionsByActivity(pageSessions) : pageSessions);
        setTotal(data.legacy ? pageSessions.length : data.total);
        setSessionTotal(data.sessionTotal);
        setRunningTotal(data.runningTotal);
        setArchivableTotal(data.archivableTotal);
        setFacets(data.facets);
        setLoadError(null);
        onWaitingCountChange(
          typeof data.facets.status.waiting === "number"
            ? data.facets.status.waiting
            : data.sessions.filter((x) => !x.archived && x.status === "waiting").length,
        );
      })
      .catch((e) => {
        if (!active || seq !== reqSeqRef.current) return;
        setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  };

  // A filter, sort, search, kind, or archived change refetches
  // from offset 0 at page size.
  useEffect(() => fetchSessionsPage(SESSIONS_PAGE_SIZE), [filter, onWaitingCountChange]);

  // A refreshTick bump refetches everything loaded so far (at
  // least one page) from offset 0 and replaces, so appends never
  // go stale. Declared after the filter effect so a simultaneous
  // filter+tick change settles on this wider fetch (the sequence
  // guard discards the page-size one). sessions is deliberately
  // not a dependency: a tick change re-renders with the latest
  // loaded rows before this effect runs, so the closure value is
  // the current loaded count; depending on sessions would
  // refetch after every applied page.
  useEffect(() => {
    if (refreshTick === initialRefreshTickRef.current) return;
    return fetchSessionsPage(Math.max(SESSIONS_PAGE_SIZE, sessions?.length ?? 0));
  }, [refreshTick]);

  const handleLoadMore = async () => {
    if (loadingMore || sessions === null || total === null || sessions.length >= total) return;
    setLoadingMore(true);
    try {
      const res = await api<unknown>(buildSessionsPagedPath(filter, sessions.length, SESSIONS_PAGE_SIZE));
      const data = normalizeSessionsResponse(res);
      // Activity shifts between paged fetches can duplicate or skip
      // rows; dedupe by session_id keeping the first occurrence.
      setSessions((prev) => {
        const seen = new Set<string>();
        const merged: SessionSummary[] = [];
        for (const row of [...(prev ?? []), ...data.sessions]) {
          if (row.session_id) {
            if (seen.has(row.session_id)) continue;
            seen.add(row.session_id);
          }
          merged.push(row);
        }
        return merged;
      });
      setTotal(data.total);
      setSessionTotal(data.sessionTotal);
      setRunningTotal(data.runningTotal);
      setArchivableTotal(data.archivableTotal);
      setFacets(data.facets);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      showToast(`Load more failed (${msg}). Try again.`, "err");
    } finally {
      setLoadingMore(false);
    }
  };

  const updateFilter = useCallback((updater: (prev: SessionsFilterState) => SessionsFilterState) => {
    setFilter((prev) => {
      const next = updater(prev);
      if (typeof history !== "undefined" && typeof history.replaceState === "function" && location.pathname === "/") {
        const nextUrl = buildSearchFromSessionsFilter(next);
        const curUrl = location.pathname + (typeof location.search === "string" ? location.search : "");
        if (nextUrl !== curUrl) history.replaceState(null, "", nextUrl);
      }
      return next;
    });
  }, []);

  const resetFilters = useCallback(() => {
    updateFilter(() => ({ ...DEFAULT_FILTER }));
  }, [updateFilter]);

  const waitingSessions = useMemo(
    () => (sessions || []).filter((x) => !x.archived && x.status === "waiting"),
    [sessions],
  );
  const nowMs = useMemo(() => Date.now(), [sessions]);
  // ENC-1010: loaded rows arrive server-filtered, sorted, and sliced,
  // so the display list is the loaded page itself (the legacy
  // bare-array path pre-filters in the fetch effect). Grouping and
  // the within-group sortSessions post-sort remain (ENC-1009), and
  // server sort and client post-sort agree.
  const loadedSessions = sessions || [];
  const filtered = useMemo(
    () => sortSessions(loadedSessions, filter.sortBy, { direction: filter.sortDir }),
    [loadedSessions, filter.sortBy, filter.sortDir],
  );
  // ENC-1009: group the loaded list with showArchived true: archived
  // rows are governed solely by the server filter (archived=exclude
  // unless the page Archived toggle is on) and are neither dropped
  // twice nor leaked in. Column sorts apply within each group via
  // sortSessions; folder order stays groupSessionsForTree
  // newest-activity order.
  const groups = useMemo(
    () =>
      groupSessionsForTree(loadedSessions, groupBy, { showArchived: true }).map((g) => ({
        ...g,
        sessions: sortSessions(g.sessions, filter.sortBy, { direction: filter.sortDir }),
      })),
    [loadedSessions, groupBy, filter.sortBy, filter.sortDir],
  );
  const collapsedGroupSet = useMemo(() => new Set(collapsedGroupKeys), [collapsedGroupKeys]);

  // Funnel menu counts come from the envelope facets over the full
  // unfiltered set (derived from the loaded rows only when a legacy
  // bare array left no facets state, which normalize prevents in
  // practice; the fallback keeps the menus resilient).
  const statusCounts = useMemo(() => {
    const source = facets ?? deriveSessionFacets(loadedSessions);
    const counts: Record<string, number> = {};
    for (const c of SESSION_STATUS_CATEGORIES) counts[c.id] = source.status[c.id] || 0;
    return { byCategory: counts, archived: source.archived || 0 };
  }, [facets, loadedSessions]);

  const envMenuOptions = useMemo(() => {
    const counts = new Map<string, number>();
    const source = facets ?? deriveSessionFacets(loadedSessions);
    for (const [name, count] of Object.entries(source.environments)) {
      if (name && typeof count === "number") counts.set(name, count);
    }
    if (filter.environments) {
      for (const env of filter.environments) {
        if (!counts.has(env)) counts.set(env, 0);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([name, count]) => ({ name, count }));
  }, [facets, loadedSessions, filter.environments]);

  const allStatusChecked = filter.statusCategories.length === ALL_STATUS_CATEGORIES.length;
  const statusFilterActive = !allStatusChecked || filter.includeArchived;
  const envFilterActive = filter.environments !== null;
  const allEnvsChecked =
    filter.environments === null ||
    envMenuOptions.every((o) => filter.environments!.includes(o.name));

  const toggleStatusCategory = useCallback(
    (id: string) => {
      updateFilter((prev) => {
        const statusCategories = prev.statusCategories.includes(id)
          ? prev.statusCategories.filter((c) => c !== id)
          : [...prev.statusCategories, id];
        return {
          ...prev,
          statusCategories: ALL_STATUS_CATEGORIES.filter((c) => statusCategories.includes(c)),
        };
      });
    },
    [updateFilter],
  );

  const toggleEnvironment = useCallback(
    (name: string) => {
      updateFilter((prev) => {
        const current = prev.environments ?? envMenuOptions.map((o) => o.name);
        const next = current.includes(name)
          ? current.filter((e) => e !== name)
          : [...current, name];
        return { ...prev, environments: envMenuOptions.every((o) => next.includes(o.name)) && next.length >= envMenuOptions.length ? null : next };
      });
    },
    [updateFilter, envMenuOptions],
  );

  const toggleSort = useCallback(
    (sortBy: string) => {
      updateFilter((prev) => {
        if (prev.sortBy !== sortBy) {
          return { ...prev, sortBy, sortDir: sortBy === "project" ? "asc" : "desc" };
        }
        return { ...prev, sortDir: prev.sortDir === "asc" ? "desc" : "asc" };
      });
    },
    [updateFilter],
  );

  const handleArchiveToggle = async (sessionId: string, archive: boolean) => {
    setBusySessionId(sessionId);
    try {
      await api(`/api/sessions/${encodeURIComponent(sessionId)}/${archive ? "archive" : "unarchive"}`, {
        method: "POST",
      });
      showToast(archive ? "Session archived." : "Session restored.", "ok");
      triggerRefresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      showToast(`${archive ? "Archive" : "Restore"} failed (${msg}). Try again.`, "err");
    } finally {
      setBusySessionId(null);
    }
  };

  if (loadError && sessions === null) {
    return <p className="err">{`Load failed (${loadError}). Reload to try again.`}</p>;
  }
  if (sessions === null) {
    return <p className="muted">Loading...</p>;
  }

  const filteredFlag = isSessionsFiltered(filter);
  // Heading totals come from the envelope (or the legacy derivation),
  // never from the loaded page alone.
  const totalSessions = sessionTotal;
  const runningSessions = runningTotal;

  const renderSessionRow = (sess: SessionSummary, groupLabel: string) => {
    const subText = sess.waiting_question
      ? `Waiting: ${sess.waiting_question}`
      : sess.last_error
        ? `Error: ${sess.last_error}`
        : "";
    const showTodos =
      !subText && Boolean(sess.todo_progress) && (sess.todo_progress?.total ?? 0) > 0;
    const isBusy = busySessionId === sess.session_id;
    const isExpanded = expandedIds.has(sess.session_id);
    const isMenuOpen = openMenuSessionId === sess.session_id;
    const shortId = sess.session_id.slice(0, 8);
    const kindLabel =
      sess.kind === "setup" ? "Setup" : sess.kind === "run" ? "Run" : sess.kind || "Run";
    const titleText =
      sess.title && sess.title.trim() ? sess.title.trim() : sess.project || sessionDisplayName(sess);
    const rowClass = [
      "session-row",
      isExpanded ? "is-expanded" : "",
      isMenuOpen ? "menu-open" : "",
    ]
      .filter(Boolean)
      .join(" ");
    const exactTime = sess.last_activity_at || "";
    const relativeTime = exactTime ? formatRelativeTime(exactTime, nowMs) : null;
    const timeText = exactTime
      ? relativeTime ?? formatTimestamp(exactTime).absolute ?? exactTime
      : "-";
    // Suppress the row environment only when the group title already says it
    // (environment grouping); a project/status label that happens to match
    // the environment name must not hide the tag.
    const showEnv =
      Boolean(sess.environment) && !(groupBy === "environment" && sess.environment === groupLabel);
    return (
      <div key={sess.session_id} className={`session-row-wrap${isExpanded ? " is-expanded" : ""}`}>
        <div
          className={rowClass}
          onClick={(e) => {
            if (
              (e.target as HTMLElement | null)?.closest(
                "a, button, [role='menu'], [role='menuitem'], input, select",
              )
            ) {
              return;
            }
            toggleExpanded(sess.session_id);
          }}
        >
          <button
            type="button"
            className="btn-ghost row-expand-btn"
            aria-expanded={isExpanded}
            aria-label={`${isExpanded ? "Collapse" : "Expand"} details for session ${shortId}`}
            onClick={(e) => {
              e.stopPropagation();
              toggleExpanded(sess.session_id);
            }}
          >
            <Chevron className="row-chevron" />
          </button>
          <span
            className={`session-status-dot st-${sess.status || "unknown"}${sess.status === "running" ? " is-pulsing" : ""}`}
            title={sess.status || "unknown"}
            role="img"
            aria-label={sess.status || "unknown"}
          />
          <div className="session-row-primary">
            <div className="session-row-title-line">
              <a
                className="session-row-title"
                href={`/sessions/${encodeURIComponent(sess.session_id)}`}
                title={sess.session_id}
              >
                {titleText}
              </a>
              {(sess.live ||
                (!sess.live && isZombieSession(sess, nowMs, zombieStaleMs)) ||
                sess.kind === "setup" ||
                sess.archived ||
                showTodos) && (
                <span className="session-row-chips">
                  {sess.live && <span className="tag tag-live session-chip">Live VM</span>}
                  {!sess.live && isZombieSession(sess, nowMs, zombieStaleMs) && (
                    <span className="tag tag-zombie session-chip">No live VM</span>
                  )}
                  {sess.kind === "setup" && <span className="tag tag-setup session-chip">Setup</span>}
                  {sess.archived && <span className="tag tag-archived session-chip">Archived</span>}
                  {showTodos && (
                    <span className="tag tag-archived session-chip session-chip-todos">{`Todos: ${sess.todo_progress!.done}/${sess.todo_progress!.total}`}</span>
                  )}
                </span>
              )}
            </div>
            {subText && (
              <div className="subline session-row-subline" title={subText}>
                {subText}
              </div>
            )}
          </div>
          <div className="session-row-meta">
            {showEnv ? (
              sess.environment !== "default" ? (
                <a
                  className="session-row-env"
                  href={`/environments/${encodeURIComponent(sess.environment || "")}`}
                  title={sess.environment || ""}
                >
                  {sess.environment}
                </a>
              ) : (
                <span className="session-row-env" title={sess.environment || ""}>
                  {sess.environment}
                </span>
              )
            ) : !sess.environment ? (
              <span className="muted session-row-env">-</span>
            ) : null}
            <button
              type="button"
              className="session-id-copy mono"
              title={sess.session_id}
              aria-label={`Copy session ID ${sess.session_id}`}
              onClick={(e) => {
                e.stopPropagation();
                void handleCopySessionIdPill(sess.session_id);
              }}
            >
              {shortId}
            </button>
            {exactTime ? (
              <time className="session-row-time ts" dateTime={exactTime} title={exactTime}>
                {timeText}
              </time>
            ) : (
              <span className="muted session-row-time">-</span>
            )}
            <div className="row-menu" data-row-menu-id={sess.session_id}>
              <button
                type="button"
                className="btn-ghost row-menu-trigger"
                aria-label={`Actions for session ${shortId}`}
                aria-haspopup="menu"
                aria-expanded={isMenuOpen}
                onClick={(e) => {
                  e.stopPropagation();
                  handleOpenMenuToggle(sess.session_id, e.currentTarget);
                }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="5" r="2" fill="currentColor" />
                  <circle cx="12" cy="12" r="2" fill="currentColor" />
                  <circle cx="12" cy="19" r="2" fill="currentColor" />
                </svg>
              </button>
              {isMenuOpen && (
                <div
                  className={`row-menu-popup${menuOpenUp ? " open-up" : ""}`}
                  role="menu"
                  aria-label={`Actions for session ${shortId}`}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="row-menu-item"
                    onClick={() => {
                      void handleCopyId(sess.session_id);
                    }}
                  >
                    Copy ID
                  </button>
                  {(sess.live || !isFinishedStatus(sess.status)) && (
                    <button
                      type="button"
                      role="menuitem"
                      className="row-menu-item row-menu-item-danger"
                      onClick={() => {
                        setOpenMenuSessionId(null);
                        setPendingConfirm({ kind: "stop", sessionId: sess.session_id });
                      }}
                    >
                      Stop
                    </button>
                  )}
                  {!sess.live && isZombieSession(sess, nowMs, zombieStaleMs) && (
                    <button
                      type="button"
                      role="menuitem"
                      className="row-menu-item row-menu-item-danger"
                      onClick={() => {
                        setOpenMenuSessionId(null);
                        setPendingConfirm({ kind: "reap", sessionId: sess.session_id });
                      }}
                    >
                      Reap
                    </button>
                  )}
                  {!sess.live && !isZombieSession(sess, nowMs, zombieStaleMs) && isFinishedStatus(sess.status) && !sess.archived && (
                    <button
                      type="button"
                      role="menuitem"
                      className="row-menu-item"
                      disabled={isBusy}
                      onClick={() => {
                        setOpenMenuSessionId(null);
                        void handleArchiveToggle(sess.session_id, true);
                      }}
                    >
                      Archive
                    </button>
                  )}
                  {!sess.live && sess.archived && (
                    <button
                      type="button"
                      role="menuitem"
                      className="row-menu-item"
                      disabled={isBusy}
                      onClick={() => {
                        setOpenMenuSessionId(null);
                        void handleArchiveToggle(sess.session_id, false);
                      }}
                    >
                      Restore
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
        {isExpanded && (
          <div className="session-detail-row">
            <dl className="session-detail-panel">
                <div className="session-detail-item">
                  <dt>Provider</dt>
                  <dd>{sess.provider || "-"}</dd>
                </div>
                <div className="session-detail-item">
                  <dt>Events</dt>
                  <dd className="mono">{String(sess.event_count)}</dd>
                </div>
                <div className="session-detail-item">
                  <dt>Kind</dt>
                  <dd>{kindLabel}</dd>
                </div>
                <div className="session-detail-item session-detail-wide">
                  <dt>Session ID</dt>
                  <dd className="mono">{sess.session_id}</dd>
                </div>
                {sess.last_error && (
                  <div className="session-detail-item session-detail-wide">
                    <dt>Error</dt>
                    <dd className="err">{sess.last_error}</dd>
                  </div>
                )}
              </dl>
          </div>
        )}
      </div>
    );
  };

  return (
    <section className="sessions-section">
      <div className="sessions-page-inner">
        <div className="sessions-heading">
          <h2>Sessions</h2>
          <span className="sessions-heading-summary">
            {`${totalSessions} ${totalSessions === 1 ? "session" : "sessions"}`}
            {runningSessions > 0 ? ` · ${runningSessions} running` : ""}
          </span>
        </div>
        <div className="body">
          {waitingSessions.length > 0 && (
            <div className="confirm-bar">
              <span className="badge st-waiting">{`${waitingSessions.length} waiting`}</span>
              <a href={`/sessions/${encodeURIComponent(waitingSessions[0].session_id)}`}>
                {`${waitingSessions[0].project || waitingSessions[0].session_id.slice(0, 8)}: ${
                  waitingSessions[0].waiting_question || "Needs your answer"
                }`}
              </a>
              {waitingSessions.length > 1 && (
                <span className="muted small">{`+${waitingSessions.length - 1} more`}</span>
              )}
            </div>
          )}

          <div className="toolbar sessions-toolbar">
            <input
              id="sess-search"
              type="search"
              className="search-input"
              placeholder="Search project, env, provider, ID"
              value={filter.query}
              onChange={(e) => updateFilter((prev) => ({ ...prev, query: e.target.value }))}
            />
            <select
              id="sess-kind-filter"
              className="filter-select"
              aria-label="Session kind"
              value={filter.kind}
              onChange={(e) => updateFilter((prev) => ({ ...prev, kind: e.target.value }))}
            >
              <option value="all">All kinds</option>
              <option value="run">Run</option>
              <option value="setup">Setup</option>
            </select>
            <div className="sessions-status-pills" role="group" aria-label="Status categories">
              <button
                type="button"
                className={`sessions-status-pill${allStatusChecked ? " is-active" : ""}`}
                aria-pressed={allStatusChecked}
                onClick={() =>
                  updateFilter((prev) => ({ ...prev, statusCategories: [...ALL_STATUS_CATEGORIES] }))
                }
              >
                All
              </button>
              {SESSION_STATUS_CATEGORIES.map((c) => {
                const pillActive =
                  filter.statusCategories.length === 1 && filter.statusCategories[0] === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    className={`sessions-status-pill${pillActive ? " is-active" : ""}`}
                    aria-pressed={pillActive}
                    onClick={() =>
                      updateFilter((prev) => ({ ...prev, statusCategories: [c.id] }))
                    }
                  >
                    {c.label}
                  </button>
                );
              })}
            </div>
            <span className="filter-menu-wrap sessions-filter-wrap" data-filter-menu>
              <button
                type="button"
                className={`toolbar-filter-btn${statusFilterActive ? " is-active" : ""}`}
                aria-label="Filter by status"
                aria-haspopup="menu"
                aria-expanded={openHeaderMenu === "status"}
                onClick={(e) => {
                  e.stopPropagation();
                  setOpenHeaderMenu(openHeaderMenu === "status" ? null : "status");
                }}
              >
                <FunnelIcon />
                <span>Status</span>
                {statusFilterActive && <span className="toolbar-filter-dot" aria-hidden="true" />}
              </button>
              {openHeaderMenu === "status" && (
                <span className="filter-menu-pop" role="menu" aria-label="Filter by status">
                  <label className="filter-menu-item">
                    <input
                      type="checkbox"
                      checked={allStatusChecked}
                      onChange={(e) =>
                        updateFilter((prev) => ({
                          ...prev,
                          statusCategories: e.target.checked ? [...ALL_STATUS_CATEGORIES] : [],
                        }))
                      }
                    />
                    <span>All</span>
                  </label>
                  {SESSION_STATUS_CATEGORIES.map((c) => (
                    <label key={c.id} className="filter-menu-item">
                      <input
                        type="checkbox"
                        checked={filter.statusCategories.includes(c.id)}
                        onChange={() => toggleStatusCategory(c.id)}
                      />
                      <span>{`${c.label} (${statusCounts.byCategory[c.id] || 0})`}</span>
                    </label>
                  ))}
                  <label className="filter-menu-item">
                    <input
                      type="checkbox"
                      checked={filter.includeArchived}
                      onChange={(e) =>
                        updateFilter((prev) => ({ ...prev, includeArchived: e.target.checked }))
                      }
                    />
                    <span>{`Archived (${statusCounts.archived})`}</span>
                  </label>
                </span>
              )}
            </span>
            <span className="filter-menu-wrap sessions-filter-wrap" data-filter-menu>
              <button
                type="button"
                className={`toolbar-filter-btn${envFilterActive ? " is-active" : ""}`}
                aria-label="Filter by environment"
                aria-haspopup="menu"
                aria-expanded={openHeaderMenu === "environment"}
                onClick={(e) => {
                  e.stopPropagation();
                  setOpenHeaderMenu(openHeaderMenu === "environment" ? null : "environment");
                }}
              >
                <FunnelIcon />
                <span>Environment</span>
                {envFilterActive && <span className="toolbar-filter-dot" aria-hidden="true" />}
              </button>
              {openHeaderMenu === "environment" && (
                <span className="filter-menu-pop" role="menu" aria-label="Filter by environment">
                  <label className="filter-menu-item">
                    <input
                      type="checkbox"
                      checked={allEnvsChecked}
                      onChange={(e) =>
                        updateFilter((prev) => ({
                          ...prev,
                          environments: e.target.checked ? null : [],
                        }))
                      }
                    />
                    <span>All</span>
                  </label>
                  {envMenuOptions.map((o) => (
                    <label key={o.name} className="filter-menu-item">
                      <input
                        type="checkbox"
                        checked={
                          filter.environments === null || filter.environments.includes(o.name)
                        }
                        onChange={() => toggleEnvironment(o.name)}
                      />
                      <span>{`${o.name} (${o.count})`}</span>
                    </label>
                  ))}
                </span>
              )}
            </span>
            <button
              type="button"
              className={`toolbar-sort-btn${filter.sortBy === "project" ? " is-active" : ""}`}
              aria-pressed={filter.sortBy === "project"}
              aria-label="Sort by project"
              onClick={() => toggleSort("project")}
            >
              Project
              {filter.sortBy === "project" && (
                <span className="toolbar-sort-arrow" aria-hidden="true">
                  {filter.sortDir === "asc" ? "↑" : "↓"}
                </span>
              )}
            </button>
            <button
              type="button"
              className={`toolbar-sort-btn${filter.sortBy === "activity" ? " is-active" : ""}`}
              aria-pressed={filter.sortBy === "activity"}
              aria-label="Sort by last activity"
              onClick={() => toggleSort("activity")}
            >
              Activity
              {filter.sortBy === "activity" && (
                <span className="toolbar-sort-arrow" aria-hidden="true">
                  {filter.sortDir === "asc" ? "↑" : "↓"}
                </span>
              )}
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm"
              hidden={!filteredFlag}
              onClick={resetFilters}
            >
              Clear filters
            </button>
            {!(filter.includeArchived && filter.statusCategories.length === 0) && archivableTotal > 0 && (
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() =>
                  setPendingConfirm({
                    kind: "bulk_archive",
                    count: archivableTotal,
                  })
                }
              >
                {`Archive finished (${archivableTotal})`}
              </button>
            )}
          </div>

          <div>
                      {pendingConfirm?.kind === "bulk_archive" && (
<InlineConfirm
promptText={`Archive ${pendingConfirm.count} finished ${
pendingConfirm.count === 1 ? "session" : "sessions"
}? Their event logs remain readable under Archived.`}
confirmLabel="Archive all"
confirmClassName="btn-primary"
onCancel={() => setPendingConfirm(null)}
onConfirm={async () => {
const res = await api<{ ok?: boolean; archived?: number }>("/api/sessions/archive-finished", {
  method: "POST",
});
const doneCount = typeof res?.archived === "number" ? res.archived : pendingConfirm.count;
setPendingConfirm(null);
showToast(
`Archived ${doneCount} ${doneCount === 1 ? "session" : "sessions"}.`,
"ok",
);
triggerRefresh();
}}
/>
)}
{pendingConfirm?.kind === "stop" && (
<InlineConfirm
promptText={`Stops the VM and marks session ${pendingConfirm.sessionId.slice(
0,
8,
)} stopped. Its event log stays here.`}
confirmLabel="Confirm stop"
confirmClassName="btn-danger"
onCancel={() => setPendingConfirm(null)}
onConfirm={async () => {
await api(`/api/sessions/${encodeURIComponent(pendingConfirm.sessionId)}/stop`, {
method: "POST",
});
setPendingConfirm(null);
showToast("Session stopped.", "ok");
triggerRefresh();
}}
/>
)}
{pendingConfirm?.kind === "reap" && (
<InlineConfirm
promptText={`Reaps session ${pendingConfirm.sessionId.slice(
0,
8,
)}. The stale VM is destroyed and the session is marked stopped. Its event log stays here.`}
confirmLabel="Confirm reap"
confirmClassName="btn-danger"
onCancel={() => setPendingConfirm(null)}
onConfirm={async () => {
await api(`/api/sessions/${encodeURIComponent(pendingConfirm.sessionId)}/reap`, {
method: "POST",
});
setPendingConfirm(null);
showToast("Session reaped.", "ok");
triggerRefresh();
}}
/>
)}
          </div>

          <div>
            {sessionTotal === 0 ? (
              <p className="muted">No sessions yet. Start a session through MCP and it shows up here.</p>
            ) : (total ?? sessions.length) === 0 ? (
              <div className="env-actions">
                <span className="muted">No sessions match these filters.</span>
                <button type="button" className="btn-ghost btn-sm" onClick={resetFilters}>
                  Reset filters
                </button>
              </div>
            ) : groupBy === "none" ? (
              <section className="session-group-card is-flat">
                <div className="session-group-rows">
                  {filtered.map((sess) => renderSessionRow(sess, ""))}
                </div>
              </section>
            ) : (
              <div className="sessions-group-list">
                {groups.map((g) => {
                  const groupKey = `${groupBy}:${g.key}`;
                  const collapsed = collapsedGroupSet.has(groupKey);
                  const runningCount = g.sessions.filter((x) => x.status === "running").length;
                  const waitingCount = g.sessions.filter((x) => x.status === "waiting").length;
                  return (
                    <section
                      key={groupKey}
                      className={`session-group-card${collapsed ? " is-collapsed" : ""}`}
                    >
                      <button
                        type="button"
                        className="sessions-group-toggle"
                        aria-expanded={!collapsed}
                        aria-label={`${collapsed ? "Expand" : "Collapse"} ${g.label} group`}
                        onClick={() => toggleGroup(groupKey)}
                      >
                        <span
                          className={`sidebar-tree-chevron sessions-group-chevron${!collapsed ? " is-open" : ""}`}
                          aria-hidden="true"
                        >
                          ›
                        </span>
                        <span className="sessions-group-label" title={g.label}>
                          {g.label}
                        </span>
                        <span className="sessions-group-count">{g.sessions.length}</span>
                        {collapsed && runningCount > 0 && (
                          <span className="sessions-group-summary is-running">
                            <span className="sessions-group-summary-dot" aria-hidden="true" />
                            {`${runningCount} running`}
                          </span>
                        )}
                        {collapsed && runningCount === 0 && waitingCount > 0 && (
                          <span className="sessions-group-summary is-waiting">
                            <span className="sessions-group-summary-dot" aria-hidden="true" />
                            {`${waitingCount} waiting`}
                          </span>
                        )}
                      </button>
                      {!collapsed && (
                        <div className="session-group-rows">
                          {g.sessions.map((sess) => renderSessionRow(sess, g.label))}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            )}
            {total !== null && sessions.length < total && (
              <div className="env-actions">
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={loadingMore}
                  onClick={() => void handleLoadMore()}
                >
                  {loadingMore ? "Loading..." : "Load more"}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
