import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  SESSION_STATUS_CATEGORIES,
  filterSessions,
  isZombieSession,
  sessionDisplayName,
  sessionStatusCategory,
  sortSessions,
  sortSessionsByActivity,
} from "../../dashboard-format.js";
import { api, copyToClipboard } from "../api.js";
import { InlineConfirm } from "../components/InlineConfirm.js";
import { StatusBadge } from "../components/StatusBadge.js";
import { TimeDisplay } from "../components/TimeDisplay.js";
import { useDashboardActions } from "../context.js";
import type { SessionSummary, SessionsFilterState } from "../types.js";

function isTerminalStatus(status: string): boolean {
  return status === "done" || status === "failed" || status === "stopped";
}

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

const DEFAULT_FILTER: SessionsFilterState = {
  query: "",
  statusCategories: [...ALL_STATUS_CATEGORIES],
  includeArchived: false,
  environments: null,
  kind: "all",
  sortBy: "activity",
  sortDir: "desc",
};

function applySessionsFilter(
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
  | { kind: "bulk_archive"; sessionIds: string[] };

type HeaderMenuId = "status" | "environment";

export interface SessionsPageProps {
  urlSearch: string;
  refreshTick: number;
  onWaitingCountChange: (count: number) => void;
}

export function SessionsPage({ urlSearch, refreshTick, onWaitingCountChange }: SessionsPageProps) {
  const { showToast, triggerRefresh } = useDashboardActions();
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<SessionsFilterState>(() => parseSessionsFilterFromSearch(urlSearch));
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [openMenuSessionId, setOpenMenuSessionId] = useState<string | null>(null);
  const [menuOpenUp, setMenuOpenUp] = useState(false);
  const [openHeaderMenu, setOpenHeaderMenu] = useState<HeaderMenuId | null>(null);
  const reqSeqRef = useRef(0);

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
    setFilter(parseSessionsFilterFromSearch(urlSearch));
  }, [urlSearch]);

  useEffect(() => {
    document.title = "CAC: Sessions";
    const seq = ++reqSeqRef.current;
    let active = true;
    void api<SessionSummary[]>("/api/sessions")
      .then((res) => {
        if (!active || seq !== reqSeqRef.current) return;
        const sorted = sortSessionsByActivity(res || []);
        setSessions(sorted);
        setLoadError(null);
        onWaitingCountChange(sorted.filter((x) => !x.archived && x.status === "waiting").length);
      })
      .catch((e) => {
        if (!active || seq !== reqSeqRef.current) return;
        setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [refreshTick, onWaitingCountChange]);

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
  const filtered = useMemo(
    () => sortSessions(applySessionsFilter(sessions || [], filter), filter.sortBy, { direction: filter.sortDir }),
    [sessions, filter],
  );
  const archivable = useMemo(
    () =>
      applySessionsFilter(sessions || [], filter).filter(
        (x) => !x.archived && !x.live && isTerminalStatus(x.status),
      ),
    [sessions, filter],
  );

  // Menu counts are computed over the loaded sessions respecting the
  // search query (and kind), before status/environment filtering applies.
  const countBase = useMemo(
    () =>
      filterSessions(sessions || [], {
        query: filter.query,
        kind: filter.kind,
        archivedMode: "include",
      }),
    [sessions, filter.query, filter.kind],
  );
  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const c of SESSION_STATUS_CATEGORIES) counts[c.id] = 0;
    let archived = 0;
    for (const x of countBase) {
      if (x.archived) archived += 1;
      else counts[sessionStatusCategory(x.status)] = (counts[sessionStatusCategory(x.status)] || 0) + 1;
    }
    return { byCategory: counts, archived };
  }, [countBase]);

  const envMenuOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const x of countBase) {
      if (x.environment) counts.set(x.environment, (counts.get(x.environment) || 0) + 1);
    }
    if (filter.environments) {
      for (const env of filter.environments) {
        if (!counts.has(env)) counts.set(env, 0);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([name, count]) => ({ name, count }));
  }, [countBase, filter.environments]);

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

  return (
    <section className="sessions-section">
      <h2>Sessions</h2>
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

        <div className="toolbar">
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
          <button
            type="button"
            className="btn-ghost btn-sm"
            hidden={!filteredFlag}
            onClick={resetFilters}
          >
            Clear filters
          </button>
          {!(filter.includeArchived && filter.statusCategories.length === 0) && archivable.length > 0 && (
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() =>
                setPendingConfirm({
                  kind: "bulk_archive",
                  sessionIds: archivable.map((x) => x.session_id),
                })
              }
            >
              {`Archive finished (${archivable.length})`}
            </button>
          )}
        </div>

        <div>
          {pendingConfirm?.kind === "bulk_archive" && (
            <InlineConfirm
              promptText={`Archive ${pendingConfirm.sessionIds.length} finished ${
                pendingConfirm.sessionIds.length === 1 ? "session" : "sessions"
              }? Their event logs remain readable under Archived.`}
              confirmLabel="Archive all"
              confirmClassName="btn-primary"
              onCancel={() => setPendingConfirm(null)}
              onConfirm={async () => {
                let doneCount = 0;
                for (const targetId of pendingConfirm.sessionIds) {
                  await api(`/api/sessions/${encodeURIComponent(targetId)}/archive`, {
                    method: "POST",
                  });
                  doneCount += 1;
                }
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
          {!sessions.length ? (
            <p className="muted">No sessions yet. Start a session through MCP and it shows up here.</p>
          ) : !filtered.length ? (
            <div className="env-actions">
              <span className="muted">No sessions match these filters.</span>
              <button type="button" className="btn-ghost btn-sm" onClick={resetFilters}>
                Reset filters
              </button>
            </div>
          ) : (
            <div className="table-wrap sessions-table-wrap">
              <table className="sessions-table">
                <colgroup>
                  <col className="col-status" />
                  <col className="col-project" />
                  <col className="col-env" />
                  <col className="col-session" />
                  <col className="col-activity" />
                  <col className="col-actions" />
                </colgroup>
                <thead>
                  <tr>
                    <th className="col-status col-with-menu">
                      <span className="col-head">
                        Status
                        <span className="filter-menu-wrap" data-filter-menu>
                          <button
                            type="button"
                            className={`col-filter-btn${statusFilterActive ? " is-active" : ""}`}
                            aria-label="Filter by status"
                            aria-haspopup="menu"
                            aria-expanded={openHeaderMenu === "status"}
                            onClick={(e) => {
                              e.stopPropagation();
                              setOpenHeaderMenu(openHeaderMenu === "status" ? null : "status");
                            }}
                          >
                            <FunnelIcon />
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
                      </span>
                    </th>
                    <th
                      className="col-project"
                      aria-sort={
                        filter.sortBy === "project"
                          ? filter.sortDir === "asc"
                            ? "ascending"
                            : "descending"
                          : undefined
                      }
                    >
                      <button
                        type="button"
                        className={`col-sort-btn${filter.sortBy === "project" ? " is-active" : ""}`}
                        aria-label="Sort by project"
                        onClick={() => toggleSort("project")}
                      >
                        Project
                        {filter.sortBy === "project" && (
                          <span className="col-sort-arrow" aria-hidden="true">{filter.sortDir === "asc" ? "↑" : "↓"}</span>
                        )}
                      </button>
                    </th>
                    <th className="col-env col-with-menu">
                      <span className="col-head">
                        Environment
                        <span className="filter-menu-wrap" data-filter-menu>
                          <button
                            type="button"
                            className={`col-filter-btn${envFilterActive ? " is-active" : ""}`}
                            aria-label="Filter by environment"
                            aria-haspopup="menu"
                            aria-expanded={openHeaderMenu === "environment"}
                            onClick={(e) => {
                              e.stopPropagation();
                              setOpenHeaderMenu(
                                openHeaderMenu === "environment" ? null : "environment",
                              );
                            }}
                          >
                            <FunnelIcon />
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
                      </span>
                    </th>
                    <th className="col-session">Session</th>
                    <th
                      className="col-activity"
                      aria-sort={
                        filter.sortBy === "activity"
                          ? filter.sortDir === "asc"
                            ? "ascending"
                            : "descending"
                          : undefined
                      }
                    >
                      <button
                        type="button"
                        className={`col-sort-btn${filter.sortBy === "activity" ? " is-active" : ""}`}
                        aria-label="Sort by last activity"
                        onClick={() => toggleSort("activity")}
                      >
                        Last activity
                        {filter.sortBy === "activity" && (
                          <span className="col-sort-arrow" aria-hidden="true">{filter.sortDir === "asc" ? "↑" : "↓"}</span>
                        )}
                      </button>
                    </th>
                    <th className="col-actions">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((sess) => {
                    const subText = sess.waiting_question
                      ? `Waiting: ${sess.waiting_question}`
                      : sess.last_error
                        ? `Error: ${sess.last_error}`
                        : sess.todo_progress && sess.todo_progress.total > 0
                          ? `Todos: ${sess.todo_progress.done}/${sess.todo_progress.total}`
                          : "";
                    const isBusy = busySessionId === sess.session_id;
                    const isExpanded = expandedIds.has(sess.session_id);
                    const isMenuOpen = openMenuSessionId === sess.session_id;
                    const shortId = sess.session_id.slice(0, 8);
                    const kindLabel =
                      sess.kind === "setup" ? "Setup" : sess.kind === "run" ? "Run" : sess.kind || "Run";
                    const rowClass = [
                      "session-row",
                      isExpanded ? "is-expanded" : "",
                      isMenuOpen ? "menu-open" : "",
                    ]
                      .filter(Boolean)
                      .join(" ");
                    return (
                      <Fragment key={sess.session_id}>
                        <tr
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
                          <td data-label="Status" className="col-status">
                            <div className="status-cell">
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
                                <svg
                                  className="row-chevron"
                                  width="14"
                                  height="14"
                                  viewBox="0 0 16 16"
                                  aria-hidden="true"
                                >
                                  <path
                                    d="M6 3.5L10.5 8L6 12.5"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="1.75"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                  />
                                </svg>
                              </button>
                              <div className="status-stack">
                                <StatusBadge status={sess.status} />
                                {sess.live && <span className="tag tag-live">Live VM</span>}
                                {!sess.live && isZombieSession(sess, nowMs) && (
                                  <span className="tag tag-zombie">No live VM</span>
                                )}
                                {sess.kind === "setup" && <span className="tag tag-setup">Setup</span>}
                                {sess.archived && <span className="tag tag-archived">Archived</span>}
                              </div>
                            </div>
                          </td>
                          <td data-label="Project" className="col-project">
                            {sess.project ? (
                              <span className="cell-trunc" title={sess.project}>
                                {sess.project}
                              </span>
                            ) : (
                              <span className="muted">-</span>
                            )}
                            {subText && (
                              <div className="subline" title={subText}>
                                {subText}
                              </div>
                            )}
                          </td>
                          <td data-label="Environment" className="col-env">
                            {!sess.environment ? (
                              <span className="muted">-</span>
                            ) : sess.environment !== "default" ? (
                              <a
                                className="cell-trunc"
                                href={`/environments/${encodeURIComponent(sess.environment)}`}
                                title={sess.environment}
                              >
                                {sess.environment}
                              </a>
                            ) : (
                              <span className="cell-trunc" title={sess.environment}>
                                {sess.environment}
                              </span>
                            )}
                          </td>
                          <td data-label="Session" className="col-session">
                            <a
                              className="mono"
                              href={`/sessions/${encodeURIComponent(sess.session_id)}`}
                              title={sess.session_id}
                            >
                              {sessionDisplayName(sess)}
                            </a>
                          </td>
                          <td data-label="Last activity" className="muted small col-activity">
                            <TimeDisplay iso={sess.last_activity_at} includeRelative className="ts" />
                          </td>
                          <td data-label="Actions" className="col-actions">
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
                                  {(sess.live || !isTerminalStatus(sess.status)) && (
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
                                  {!sess.live && isZombieSession(sess, nowMs) && (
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
                                  {!sess.live && !isZombieSession(sess, nowMs) && isTerminalStatus(sess.status) && !sess.archived && (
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
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr className="session-detail-row">
                            <td colSpan={6} className="session-detail-cell">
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
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
