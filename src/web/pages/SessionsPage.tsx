import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  computeSessionCounts,
  filterSessions,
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

export function parseSessionsFilterFromSearch(search: string): SessionsFilterState {
  const p = new URLSearchParams(search || "");
  const arch = p.get("archived");
  return {
    query: p.get("q") || "",
    status: p.get("status") || "all",
    environment: p.get("env") || "all",
    provider: p.get("provider") || "all",
    kind: p.get("kind") || "all",
    sortBy: p.get("sort") || "activity",
    archivedMode: arch === "only" ? "only" : arch === "include" ? "include" : "exclude",
  };
}

function buildSearchFromSessionsFilter(f: SessionsFilterState): string {
  const p = new URLSearchParams();
  if (f.query) p.set("q", f.query);
  if (f.status !== "all") p.set("status", f.status);
  if (f.environment !== "all") p.set("env", f.environment);
  if (f.provider !== "all") p.set("provider", f.provider);
  if (f.kind !== "all") p.set("kind", f.kind);
  if (f.sortBy !== "activity") p.set("sort", f.sortBy);
  if (f.archivedMode !== "exclude") p.set("archived", f.archivedMode);
  const qs = p.toString();
  return qs ? `/?${qs}` : "/";
}

function isSessionsFiltered(f: SessionsFilterState): boolean {
  return (
    Boolean(f.query) ||
    f.status !== "all" ||
    f.environment !== "all" ||
    f.provider !== "all" ||
    f.kind !== "all" ||
    f.sortBy !== "activity" ||
    f.archivedMode !== "exclude"
  );
}

const DEFAULT_FILTER: SessionsFilterState = {
  query: "",
  status: "all",
  environment: "all",
  provider: "all",
  kind: "all",
  sortBy: "activity",
  archivedMode: "exclude",
};

type PendingConfirm =
  | { kind: "stop"; sessionId: string }
  | { kind: "bulk_archive"; sessionIds: string[] };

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

  const counts = useMemo(() => computeSessionCounts(sessions || []), [sessions]);
  const waitingSessions = useMemo(
    () => (sessions || []).filter((x) => !x.archived && x.status === "waiting"),
    [sessions],
  );
  const filtered = useMemo(
    () => sortSessions(filterSessions(sessions || [], filter), filter.sortBy),
    [sessions, filter],
  );
  const archivable = useMemo(
    () =>
      filterSessions(sessions || [], filter).filter(
        (x) => !x.archived && !x.live && isTerminalStatus(x.status),
      ),
    [sessions, filter],
  );

  const envOptions = useMemo(() => {
    const seen = new Set<string>();
    const opts: Array<[string, string]> = [["all", "All environments"]];
    for (const x of sessions || []) {
      if (x.environment && !seen.has(x.environment)) {
        seen.add(x.environment);
        opts.push([x.environment, x.environment]);
      }
    }
    if (filter.environment !== "all" && !seen.has(filter.environment)) {
      opts.push([filter.environment, filter.environment]);
    }
    return opts;
  }, [sessions, filter.environment]);

  const provOptions = useMemo(() => {
    const seen = new Set<string>();
    const opts: Array<[string, string]> = [["all", "All providers"]];
    for (const x of sessions || []) {
      if (x.provider && !seen.has(x.provider)) {
        seen.add(x.provider);
        opts.push([x.provider, x.provider]);
      }
    }
    if (filter.provider !== "all" && !seen.has(filter.provider)) {
      opts.push([filter.provider, filter.provider]);
    }
    return opts;
  }, [sessions, filter.provider]);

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

        <div className="kpi-strip">
          <button
            type="button"
            className={`kpi-pill${
              filter.archivedMode === "exclude" && filter.status === "all" ? " active" : ""
            }`}
            onClick={() =>
              updateFilter((prev) => ({ ...prev, archivedMode: "exclude", status: "all" }))
            }
          >
            {`All (${counts.total})`}
          </button>
          <button
            type="button"
            className={`kpi-pill${
              filter.archivedMode === "exclude" && filter.status === "active" ? " active" : ""
            }`}
            onClick={() =>
              updateFilter((prev) => ({
                ...prev,
                archivedMode: "exclude",
                status: prev.status === "active" ? "all" : "active",
              }))
            }
          >
            {`Active (${counts.active}${counts.live > 0 ? `, ${counts.live} live` : ""})`}
          </button>
          <button
            type="button"
            className={`kpi-pill${
              filter.archivedMode === "exclude" && filter.status === "waiting" ? " active" : ""
            }${counts.waiting > 0 ? " warn" : ""}`}
            onClick={() =>
              updateFilter((prev) => ({
                ...prev,
                archivedMode: "exclude",
                status: prev.status === "waiting" ? "all" : "waiting",
              }))
            }
          >
            {`Waiting (${counts.waiting})`}
          </button>
          {(
            [
              ["done", "Done", counts.done],
              ["failed", "Failed", counts.failed],
              ["stopped", "Stopped", counts.stopped],
            ] as const
          ).map(([stKey, stLabel, stCount]) => (
            <button
              key={stKey}
              type="button"
              className={`kpi-pill${
                filter.archivedMode === "exclude" && filter.status === stKey ? " active" : ""
              }`}
              onClick={() =>
                updateFilter((prev) => ({
                  ...prev,
                  archivedMode: "exclude",
                  status: prev.status === stKey ? "all" : stKey,
                }))
              }
            >
              {`${stLabel} (${stCount})`}
            </button>
          ))}
          <button
            type="button"
            className={`kpi-pill${filter.archivedMode === "only" ? " active" : ""}`}
            onClick={() =>
              updateFilter((prev) => ({
                ...prev,
                archivedMode: prev.archivedMode === "only" ? "exclude" : "only",
                status: "all",
              }))
            }
          >
            {`Archived (${counts.archived})`}
          </button>
        </div>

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
            id="sess-env-filter"
            className="filter-select"
            aria-label="Environment"
            value={filter.environment}
            onChange={(e) => updateFilter((prev) => ({ ...prev, environment: e.target.value }))}
          >
            {envOptions.map(([val, text]) => (
              <option key={val} value={val}>
                {text}
              </option>
            ))}
          </select>
          <select
            id="sess-prov-filter"
            className="filter-select"
            aria-label="Provider"
            value={filter.provider}
            onChange={(e) => updateFilter((prev) => ({ ...prev, provider: e.target.value }))}
          >
            {provOptions.map(([val, text]) => (
              <option key={val} value={val}>
                {text}
              </option>
            ))}
          </select>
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
          <select
            id="sess-sort"
            className="filter-select"
            aria-label="Sort order"
            value={filter.sortBy}
            onChange={(e) => updateFilter((prev) => ({ ...prev, sortBy: e.target.value }))}
          >
            <option value="activity">Last activity</option>
            <option value="created">Newest</option>
            <option value="events">Most events</option>
            <option value="project">Project A-Z</option>
          </select>
          <button
            type="button"
            className="btn-ghost btn-sm"
            hidden={!filteredFlag}
            onClick={resetFilters}
          >
            Clear filters
          </button>
          {filter.archivedMode !== "only" && archivable.length > 0 && (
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
                    <th className="col-status">Status</th>
                    <th className="col-project">Project</th>
                    <th className="col-env">Environment</th>
                    <th className="col-session">Session</th>
                    <th className="col-activity">Last activity</th>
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
                              {`${shortId}…`}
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
                                  {sess.live || !isTerminalStatus(sess.status) ? (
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
                                  ) : !sess.archived ? (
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
                                  ) : (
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
