import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  filterToolCalls,
  formatDuration,
  isZombieSession,
  parseUnifiedDiff,
  type ParsedDiffFile,
} from "../../dashboard-format.js";
import { api } from "../api.js";
import { CopyButton } from "../components/CopyButton.js";
import { InlineConfirm } from "../components/InlineConfirm.js";
import { StatusBadge } from "../components/StatusBadge.js";
import { TimeDisplay } from "../components/TimeDisplay.js";
import { useDashboardActions } from "../context.js";
import type { SessionDetail, SessionEventRow, ToolCallFilterState } from "../types.js";

function isTerminalStatus(status: string): boolean {
  return status === "done" || status === "failed" || status === "stopped";
}

const DIFF_STATUS_WORD: Record<ParsedDiffFile["status"], string> = {
  added: "Added",
  deleted: "Deleted",
  modified: "Modified",
};

/** Compact wall-clock runtime from two timestamps already carried by state. */
function formatRuntime(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const units: Array<[number, string]> = [
    [86400, "d"],
    [3600, "h"],
    [60, "m"],
    [1, "s"],
  ];
  const parts: string[] = [];
  let rest = totalSec;
  for (const [size, suffix] of units) {
    const value = Math.floor(rest / size);
    if (value > 0) {
      parts.push(`${value}${suffix}`);
      rest -= value * size;
      if (parts.length === 2) break;
    }
  }
  return parts.length ? parts.join(" ") : "0s";
}

export interface SessionDetailPageProps {
  sessionId: string;
  refreshTick: number;
  draftNotesMap: Map<string, string>;
  toolFilterMap: Map<string, ToolCallFilterState>;
  eventLogOpenMap: Map<string, boolean>;
}

export function SessionDetailPage({
  sessionId,
  refreshTick,
  draftNotesMap,
  toolFilterMap,
  eventLogOpenMap,
}: SessionDetailPageProps) {
  const { showToast, triggerRefresh } = useDashboardActions();
  const [st, setSt] = useState<SessionDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmReap, setConfirmReap] = useState(false);
  const [archBusy, setArchBusy] = useState(false);

  const [tcFilter, setTcFilter] = useState<ToolCallFilterState>(
    () => toolFilterMap.get(sessionId) || { query: "", status: "all", newestFirst: false },
  );
  const [eventsOpen, setEventsOpen] = useState<boolean>(() => Boolean(eventLogOpenMap.get(sessionId)));
  const [events, setEvents] = useState<SessionEventRow[] | null>(null);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);

  const [expandedDiffFiles, setExpandedDiffFiles] = useState<ReadonlySet<string>>(new Set());

  const [noteDraft, setNoteDraft] = useState<string>(() => draftNotesMap.get(sessionId) || "");
  const [noteStatus, setNoteStatus] = useState("");
  const [noteBusy, setNoteBusy] = useState(false);

  const reqSeqRef = useRef(0);
  const evSeqRef = useRef(0);

  useEffect(() => {
    setSt(null);
    setLoadError(null);
    setConfirmStop(false);
    setConfirmReap(false);
    setTcFilter(toolFilterMap.get(sessionId) || { query: "", status: "all", newestFirst: false });
    setEventsOpen(Boolean(eventLogOpenMap.get(sessionId)));
    setEvents(null);
    setEventsError(null);
    setExpandedDiffFiles(new Set());
    setNoteDraft(draftNotesMap.get(sessionId) || "");
    setNoteStatus("");
  }, [sessionId, draftNotesMap, toolFilterMap, eventLogOpenMap]);

  useEffect(() => {
    const seq = ++reqSeqRef.current;
    let active = true;
    void api<SessionDetail>(`/api/sessions/${encodeURIComponent(sessionId)}`)
      .then((res) => {
        if (!active || seq !== reqSeqRef.current) return;
        document.title = `CAC: ${res.project || sessionId.slice(0, 8)}`;
        setSt(res);
        setLoadError(null);
      })
      .catch((e) => {
        if (!active || seq !== reqSeqRef.current) return;
        setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [sessionId, refreshTick]);

  const fetchEventLog = useCallback(async () => {
    const seq = ++evSeqRef.current;
    setEventsLoading(true);
    setEventsError(null);
    try {
      const res = await api<{ events?: SessionEventRow[] }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      if (seq !== evSeqRef.current) return;
      setEvents(res.events || []);
    } catch (e) {
      if (seq !== evSeqRef.current) return;
      setEventsError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === evSeqRef.current) setEventsLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    if (eventsOpen) {
      void fetchEventLog();
    }
  }, [eventsOpen, refreshTick, fetchEventLog]);

  // Preload the log once per session so the rail recent-events tail can
  // render from the same fetch. Opening the full log reuses this state.
  useEffect(() => {
    void fetchEventLog();
  }, [fetchEventLog]);

  const updateTcFilter = useCallback(
    (updater: (prev: ToolCallFilterState) => ToolCallFilterState) => {
      setTcFilter((prev) => {
        const next = updater(prev);
        toolFilterMap.set(sessionId, next);
        return next;
      });
    },
    [sessionId, toolFilterMap],
  );

  const handleToggleEventLog = () => {
    const next = !eventsOpen;
    eventLogOpenMap.set(sessionId, next);
    setEventsOpen(next);
  };

  const toggleDiffFile = useCallback((key: string) => {
    setExpandedDiffFiles((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const handleOpenFullEventLog = (e: { preventDefault: () => void }) => {
    e.preventDefault();
    eventLogOpenMap.set(sessionId, true);
    setEventsOpen(true);
    document.getElementById("session-event-log")?.scrollIntoView?.({ behavior: "smooth" });
  };

  const handleArchiveToggle = async (archive: boolean) => {
    setArchBusy(true);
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
      setArchBusy(false);
    }
  };

  const handleAppendNote = async () => {
    const text = noteDraft.trim();
    if (!text) return;
    setNoteBusy(true);
    try {
      await api(`/api/sessions/${encodeURIComponent(sessionId)}/notes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      setNoteDraft("");
      draftNotesMap.delete(sessionId);
      setNoteStatus("Note appended.");
      showToast("Note appended.", "ok");
      triggerRefresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setNoteStatus(`Save failed (${msg}). Your text stays in the box. Try again.`);
    } finally {
      setNoteBusy(false);
    }
  };

  const failedTotal = useMemo(
    () => (st ? filterToolCalls(st.tool_calls, { status: "failed" }).length : 0),
    [st],
  );
  const shownToolCalls = useMemo(
    () => (st ? filterToolCalls(st.tool_calls, tcFilter) : []),
    [st, tcFilter],
  );
  const parsedDiffFiles = useMemo(
    () => (st && st.diff && st.diff.diff ? parseUnifiedDiff(st.diff.diff) : []),
    [st],
  );
  // Fallback file list (ENC-1014): structured file tools only. session.exec
  // targets are commands, never paths, so they stay out. Groups keep
  // first-seen order (the order tool_calls carry them).
  const fallbackFileGroups = useMemo(() => {
    const groups: Array<{ path: string; edits: number; mostRecent: string }> = [];
    const indexByPath = new Map<string, number>();
    for (const c of st?.tool_calls ?? []) {
      if ((c.tool !== "session.write" && c.tool !== "session.edit") || !c.target) continue;
      const existingIdx = indexByPath.get(c.target);
      if (existingIdx === undefined) {
        indexByPath.set(c.target, groups.length);
        groups.push({ path: c.target, edits: 1, mostRecent: c.started_at });
      } else {
        const group = groups[existingIdx];
        group.edits += 1;
        if (Date.parse(c.started_at) >= Date.parse(group.mostRecent)) group.mostRecent = c.started_at;
      }
    }
    return groups;
  }, [st]);

  const avgDuration = useMemo(() => {
    if (!st) return null;
    const durs = st.tool_calls
      .filter((c): c is typeof c & { duration_ms: number } => typeof c.duration_ms === "number")
      .map((c) => c.duration_ms);
    if (!durs.length) return null;
    return Math.round(durs.reduce((a, b) => a + b, 0) / durs.length);
  }, [st]);

  if (loadError && !st) {
    return <p className="err">{`Load failed (${loadError}). Reload to try again.`}</p>;
  }
  if (!st) {
    return <p className="muted">Loading...</p>;
  }

  const doneCount = st.todos.filter((t) => t.status === "done").length;
  const todoTitle = st.todos.length ? `Todos (${doneCount}/${st.todos.length} done)` : "Todos";

  const summaryParts = [`${st.tool_calls.length} calls`];
  if (failedTotal > 0) summaryParts.push(`${failedTotal} failed`);
  if (avgDuration !== null) summaryParts.push(`avg ${formatDuration(avgDuration)}`);

  const zombie = isZombieSession(st);
  const startMs = st.created_at ? Date.parse(st.created_at) : NaN;
  // No finished_at exists on SessionState: completion/failure carry the
  // terminal timestamp, and a stopped session ends at its last activity.
  const finishIso =
    st.completion?.at || st.failure?.at || (isTerminalStatus(st.status) ? st.last_activity_at : null);
  const finishMs = finishIso ? Date.parse(finishIso) : NaN;
  const runtimeEndMs = Number.isFinite(finishMs)
    ? finishMs
    : st.last_activity_at
      ? Date.parse(st.last_activity_at)
      : NaN;
  const runtimeText =
    Number.isFinite(startMs) && Number.isFinite(runtimeEndMs) && runtimeEndMs >= startMs
      ? formatRuntime(runtimeEndMs - startMs)
      : null;
  const recentEvents = events ? events.slice(-5) : null;

  return (
    <>
      <div className="session-detail-topbar">
        <a className="session-detail-back" href="/">
          ← Dashboard
        </a>
      </div>
      <div className="session-header">
        <div className="session-pills">
          <StatusBadge status={st.status} />
          {st.live ? (
            <span className="tag tag-live">Live VM</span>
          ) : zombie ? (
            <span className="tag tag-zombie">No live VM</span>
          ) : (
            <span className="tag">Historical</span>
          )}
          {st.kind === "setup" && <span className="tag tag-setup">Setup</span>}
          {st.kind && st.kind !== "run" && st.kind !== "setup" && (
            <span className="tag">{st.kind}</span>
          )}
          {st.archived && <span className="tag tag-archived">Archived</span>}
        </div>

        {(st.project || st.environment || st.provider) && (
          <div className="session-meta-row">
            {st.project && (
              <span className="session-meta-item">
                <span className="session-meta-label">Project: </span>
                <span>{st.project}</span>
              </span>
            )}
            {st.project && (st.environment || st.provider) && (
              <span className="session-meta-sep" aria-hidden="true">·</span>
            )}
            {st.environment && (
              <span className="session-meta-item">
                <span className="session-meta-label">Environment: </span>
                {st.environment !== "default" ? (
                  <a
                    href={`/environments/${encodeURIComponent(st.environment)}`}
                    title={`Open environment ${st.environment}`}
                  >
                    {st.environment}
                  </a>
                ) : (
                  <span>{st.environment}</span>
                )}
              </span>
            )}
            {st.environment && st.provider && (
              <span className="session-meta-sep" aria-hidden="true">·</span>
            )}
            {st.provider && (
              <span className="session-meta-item">
                <span className="session-meta-label">Provider: </span>
                <span>{st.provider}</span>
              </span>
            )}
          </div>
        )}

        <div className="session-meta-row muted small">
          {st.created_at && (
            <>
              <span>
                Started <TimeDisplay iso={st.created_at} />
              </span>
              <span className="session-meta-sep" aria-hidden="true">·</span>
            </>
          )}
          {finishIso ? (
            <span>
              Finished <TimeDisplay iso={finishIso} includeRelative />
            </span>
          ) : (
            <span>
              Last activity <TimeDisplay iso={st.last_activity_at} includeRelative />
            </span>
          )}
          {runtimeText && (
            <>
              <span className="session-meta-sep" aria-hidden="true">·</span>
              <span>{`Runtime ${runtimeText}`}</span>
            </>
          )}
          <span className="session-meta-sep" aria-hidden="true">·</span>
          <span>{`${st.event_count} events`}</span>
        </div>

        <div className="env-actions session-actions">
          <span className="mono small muted">{sessionId}</span>
          <CopyButton text={sessionId} label="Copy ID" />
          {(st.live || !isTerminalStatus(st.status)) && (
            <button
              type="button"
              className="btn-danger btn-sm"
              onClick={() => setConfirmStop(true)}
            >
              Stop session
            </button>
          )}
          {!st.live && zombie && (
            <button
              type="button"
              className="btn-danger btn-sm"
              onClick={() => setConfirmReap(true)}
            >
              Reap session
            </button>
          )}
          {!st.archived && isTerminalStatus(st.status) && (
            <button
              type="button"
              className="btn-ghost btn-sm"
              disabled={archBusy}
              onClick={() => {
                void handleArchiveToggle(true);
              }}
            >
              Archive session
            </button>
          )}
          {st.archived && isTerminalStatus(st.status) && (
            <button
              type="button"
              className="btn-ghost btn-sm"
              disabled={archBusy}
              onClick={() => {
                void handleArchiveToggle(false);
              }}
            >
              Restore session
            </button>
          )}
        </div>
        {confirmStop && (
          <InlineConfirm
            promptText="Stops the VM and marks this session stopped. Its event log stays here."
            confirmLabel="Confirm stop"
            confirmClassName="btn-danger"
            onCancel={() => setConfirmStop(false)}
            onConfirm={async () => {
              await api(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: "POST" });
              setConfirmStop(false);
              showToast("Session stopped.", "ok");
              triggerRefresh();
            }}
          />
        )}
        {confirmReap && (
          <InlineConfirm
            promptText={`Reaps session ${sessionId.slice(0, 8)}. The stale VM is destroyed and the session is marked stopped. Its event log stays here.`}
            confirmLabel="Confirm reap"
            confirmClassName="btn-danger"
            onCancel={() => setConfirmReap(false)}
            onConfirm={async () => {
              await api(`/api/sessions/${encodeURIComponent(sessionId)}/reap`, { method: "POST" });
              setConfirmReap(false);
              showToast("Session reaped.", "ok");
              triggerRefresh();
            }}
          />
        )}
      </div>

      <div className="session-detail-layout">
        <div className="session-detail-main">

      {st.waiting && (
        <section className="waiting">
          <h2>Waiting for Sean</h2>
          <div className="body">
            <div className="waiting-q">{st.waiting.question}</div>
            <p className="muted small">
              Waiting since <TimeDisplay iso={st.waiting.since} includeRelative />. Answer in the
              Muse or leave a note below.
            </p>
          </div>
        </section>
      )}

      {st.created_at && (
        <div className="call timeline-start">
          <TimeDisplay iso={st.created_at} className="ts" />
          <span className="tool">Session started</span>
          <span className="meta">
            {st.project ? `  · ${st.project}` : ""}
            {st.environment ? `  · ${st.environment}` : ""}
            {st.provider ? `  · ${st.provider}` : ""}
          </span>
        </div>
      )}

      <section>
        <h2>Messages</h2>
        <div className="body">
          {!st.messages.length ? (
            <p className="muted">No messages yet.</p>
          ) : (
            st.messages.map((m, idx) => (
              <div key={`${idx}:${m.ts}`} className="msg">
                <TimeDisplay iso={m.ts} className="ts" />
                <span>{m.text}</span>
              </div>
            ))
          )}
        </div>
      </section>

      <section>
        <h2>Tool calls</h2>
        <div className="body">
          {!st.tool_calls.length ? (
            <p className="muted">No tool calls yet.</p>
          ) : (
            <>
              <div className="muted small">{summaryParts.join(" · ")}</div>
              <div className="toolbar tc-toolbar">
                <input
                  id="tc-search"
                  type="search"
                  className="search-input"
                  placeholder="Filter tool calls by tool, target, or error"
                  value={tcFilter.query}
                  onChange={(e) =>
                    updateTcFilter((prev) => ({ ...prev, query: e.target.value }))
                  }
                />
                {(
                  [
                    ["All", "all"],
                    [`Failed (${failedTotal})`, "failed"],
                    ["Running", "running"],
                  ] as const
                ).map(([label, statusKey]) => (
                  <button
                    key={statusKey}
                    type="button"
                    className={`kpi-pill${tcFilter.status === statusKey ? " active" : ""}`}
                    onClick={() =>
                      updateTcFilter((prev) => ({ ...prev, status: statusKey }))
                    }
                  >
                    {label}
                  </button>
                ))}
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() =>
                    updateTcFilter((prev) => ({ ...prev, newestFirst: !prev.newestFirst }))
                  }
                >
                  {tcFilter.newestFirst ? "Newest first" : "Oldest first"}
                </button>
              </div>
              <div>
                {!shownToolCalls.length ? (
                  <p className="muted small">No tool calls match this filter.</p>
                ) : (
                  shownToolCalls.map((c, idx) => {
                    const ok =
                      c.exit_status === 0 || c.exit_status === "0" || c.exit_status === "ok";
                    const dur = c.finished_at ? formatDuration(c.duration_ms) : "";
                    return (
                      <div key={c.call_id || `${idx}:${c.started_at}`} className="call">
                        <TimeDisplay iso={c.started_at} className="ts" />
                        <span className="tool">{c.tool}</span>
                        {c.target && <span className="target">{`  ${c.target}`}</span>}
                        <span className="meta">
                          {c.finished_at ? (
                            <>
                              {dur ? `  · ${dur}` : ""}
                              {c.exit_status !== undefined && (
                                <>
                                  {"  · "}
                                  <span className={ok ? "exit-ok" : "exit-fail"}>
                                    {`exit ${c.exit_status}`}
                                  </span>
                                </>
                              )}
                            </>
                          ) : (
                            <>
                              {"  · "}
                              <span className="exit-run">running</span>
                            </>
                          )}
                        </span>
                        {c.error && <div className="err small">{c.error}</div>}
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}
        </div>
      </section>

      {(parsedDiffFiles.length > 0 || fallbackFileGroups.length > 0) && (
        <section>
          <h2>Files changed</h2>
          <div className="body">
            {parsedDiffFiles.length > 0 ? (
              <>
                {st.diff?.truncated && <p className="muted small diff-note">Diff truncated at capture.</p>}
                <div>
                  {parsedDiffFiles.map((file, idx) => {
                    const fileKey = `${idx}:${file.oldPath ?? ""}->${file.path}`;
                    const expanded = expandedDiffFiles.has(fileKey);
                    return (
                      <div key={fileKey} className="diff-file">
                        <button
                          type="button"
                          className="diff-file-toggle"
                          aria-expanded={expanded}
                          onClick={() => toggleDiffFile(fileKey)}
                        >
                          <svg
                            className="row-chevron diff-chevron"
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
                          <span className="diff-file-path mono">
                            {file.oldPath && (
                              <>
                                <span>{file.oldPath}</span>
                                <span className="muted" aria-hidden="true">{" -> "}</span>
                              </>
                            )}
                            <span>{file.path}</span>
                          </span>
                          <span className="muted small">{DIFF_STATUS_WORD[file.status]}</span>
                          {file.binary ? (
                            <span className="muted small">Binary file</span>
                          ) : (
                            <span className="diff-counts small">
                              <span className="exit-ok">{`+${file.additions}`}</span>{" "}
                              <span className="exit-fail">{`-${file.deletions}`}</span>
                            </span>
                          )}
                        </button>
                        {expanded && (
                          <div className="diff-block mono">
                            {file.binary ? (
                              <div className="diff-line diff-context">Binary file</div>
                            ) : (
                              file.lines.map((line, lineIdx) => (
                                <div key={lineIdx} className={`diff-line diff-${line.kind}`}>
                                  {line.text ? line.text : " "}
                                </div>
                              ))
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            ) : (
              <>
                <p className="muted small diff-note">No diff was recorded for this session.</p>
                <div>
                  {fallbackFileGroups.map((group) => (
                    <div key={group.path} className="call diff-fallback-row">
                      <span className="diff-file-path mono">{group.path}</span>
                      <span className="meta">
                        {`  · ${group.edits} ${group.edits === 1 ? "edit" : "edits"} · `}
                        <TimeDisplay iso={group.mostRecent} includeRelative />
                      </span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </section>
      )}

      <section>
        <h2>Processes</h2>
        <div className="body">
          {!st.processes.length ? (
            <p className="muted">No background processes.</p>
          ) : (
            st.processes.map((p, idx) => (
              <div key={p.process_id || `${idx}:${p.started_at}`} className="call">
                <span className="tool">{p.command || "Unknown command"}</span>
                <span className="meta">
                  {`  · pid ${p.pid != null ? p.pid : "?"} · `}
                  {p.exited_at ? (
                    <span
                      className={
                        p.exit_code === 0
                          ? "exit-ok"
                          : p.exit_code != null
                            ? "exit-fail"
                            : undefined
                      }
                    >
                      {`exited${p.exit_code != null ? ` (${p.exit_code})` : ""}`}
                    </span>
                  ) : (
                    <span className="exit-run">running</span>
                  )}
                  {" · started "}
                  <TimeDisplay iso={p.started_at} includeRelative />
                  {p.exited_at && (
                    <>
                      {" · exited "}
                      <TimeDisplay iso={p.exited_at} includeRelative />
                    </>
                  )}
                </span>
              </div>
            ))
          )}
        </div>
      </section>

      {(st.completion || st.failure) && (
        <section>
          <h2>{st.completion ? "Outcome: Completed" : "Outcome: Failed"}</h2>
          <div className="body">
            <div>
              {(st.completion ? st.completion.summary : st.failure?.error) ||
                "No summary recorded."}
            </div>
            <p className="muted small">
              {st.completion ? "Completed " : "Failed "}
              <TimeDisplay iso={(st.completion || st.failure)!.at} includeRelative />
            </p>
          </div>
        </section>
      )}

      <section id="session-event-log">
        <h2>{`Event log (${st.event_count})`}</h2>
        <div className="body">
          <div className="env-actions">
            <button
              type="button"
              className="btn-ghost btn-sm"
              disabled={eventsLoading}
              onClick={handleToggleEventLog}
            >
              {eventsOpen ? "Hide event log" : "Load event log"}
            </button>
          </div>
          {eventsOpen && (
            <div>
              {eventsError ? (
                <p className="err small">{`Load failed (${eventsError}). Try again.`}</p>
              ) : events === null ? (
                <p className="muted small">Loading...</p>
              ) : !events.length ? (
                <p className="muted small">No events recorded yet.</p>
              ) : (
                events.map((ev) => {
                  let summary = "";
                  try {
                    summary = JSON.stringify(ev.payload || {});
                  } catch {
                    summary = "";
                  }
                  if (summary.length > 220) summary = `${summary.slice(0, 217)}...`;
                  return (
                    <div key={ev.seq} className="call">
                      <span className="meta">{`#${ev.seq} `}</span>
                      <TimeDisplay iso={ev.ts} className="ts" />
                      <span className="tool">{ev.type}</span>
                      {summary && summary !== "{}" && <div className="meta">{summary}</div>}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      </section>

      <section>
        <h2>Intent notes for Agent</h2>
        <div className="body">
          {(st.intent_notes || []).map((n, idx) => (
            <div key={`${idx}:${n.ts}`} className="note">
              <TimeDisplay iso={n.ts} includeRelative className="ts muted small" />
              {"  "}
              <span>{n.text}</span>
            </div>
          ))}
          <p className="muted small">
            Appends a note to this session&apos;s event log for Tensor to read on its next turn.
          </p>
          <textarea
            placeholder="Write a note for Tensor"
            value={noteDraft}
            onChange={(e) => {
              const v = e.target.value;
              setNoteDraft(v);
              if (v) draftNotesMap.set(sessionId, v);
              else draftNotesMap.delete(sessionId);
            }}
          />
          <div className="note-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={noteBusy}
              onClick={() => {
                void handleAppendNote();
              }}
            >
              Append note
            </button>
            <span className="muted small">{noteStatus}</span>
          </div>
        </div>
      </section>
        </div>

        <aside className="session-detail-rail">
          <section>
            <h2>{todoTitle}</h2>
            <div className="body">
              {!st.todos.length ? (
                <p className="muted">No todos yet.</p>
              ) : (
                <>
                  <div className="todo-progress">
                    <div
                      className="todo-progress-bar"
                      style={{ width: `${Math.round((doneCount / st.todos.length) * 100)}%` }}
                    />
                  </div>
                  <ul className="todo-list">
                    {st.todos.map((t, idx) => {
                      const isDone = t.status === "done";
                      const isProg = t.status === "in_progress" || t.status === "in-progress";
                      const rowCls = isDone
                        ? "todo-item todo-done"
                        : isProg
                          ? "todo-item todo-in-progress"
                          : "todo-item todo-pending";
                      return (
                        <li key={`${idx}:${t.text}`} className={rowCls}>
                          <span className="todo-ind">{isDone ? "✓" : isProg ? "•" : "○"}</span>
                          <span
                            className={`badge st-${isDone ? "done" : isProg ? "waiting" : "idle"}`}
                          >
                            {isDone
                              ? "done"
                              : isProg
                                ? "in progress"
                                : String(t.status || "pending").replace(/_/g, " ")}
                          </span>
                          <span className="todo-text">{t.text}</span>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </div>
          </section>

          <section>
            <h2>Session details</h2>
            <div className="body">
              <dl className="rail-kv">
                <div className="rail-kv-row">
                  <dt>Session</dt>
                  <dd className="mono small">{sessionId}</dd>
                </div>
                {st.project && (
                  <div className="rail-kv-row">
                    <dt>Project</dt>
                    <dd>{st.project}</dd>
                  </div>
                )}
                {st.environment && (
                  <div className="rail-kv-row">
                    <dt>Environment</dt>
                    <dd>
                      {st.environment !== "default" ? (
                        <a
                          href={`/environments/${encodeURIComponent(st.environment)}`}
                          title={`Open environment ${st.environment}`}
                        >
                          {st.environment}
                        </a>
                      ) : (
                        <span>{st.environment}</span>
                      )}
                    </dd>
                  </div>
                )}
                {st.provider && (
                  <div className="rail-kv-row">
                    <dt>Provider</dt>
                    <dd>{st.provider}</dd>
                  </div>
                )}
                {st.kind && (
                  <div className="rail-kv-row">
                    <dt>Kind</dt>
                    <dd>{st.kind}</dd>
                  </div>
                )}
                <div className="rail-kv-row">
                  <dt>Status</dt>
                  <dd>{String(st.status || "").replace(/_/g, " ")}</dd>
                </div>
                {st.created_at && (
                  <div className="rail-kv-row">
                    <dt>Started</dt>
                    <dd>
                      <TimeDisplay iso={st.created_at} includeRelative />
                    </dd>
                  </div>
                )}
                {finishIso && (
                  <div className="rail-kv-row">
                    <dt>Finished</dt>
                    <dd>
                      <TimeDisplay iso={finishIso} includeRelative />
                    </dd>
                  </div>
                )}
                {runtimeText && (
                  <div className="rail-kv-row">
                    <dt>Runtime</dt>
                    <dd>{runtimeText}</dd>
                  </div>
                )}
                <div className="rail-kv-row">
                  <dt>Last activity</dt>
                  <dd>
                    <TimeDisplay iso={st.last_activity_at} includeRelative />
                  </dd>
                </div>
                <div className="rail-kv-row">
                  <dt>Events</dt>
                  <dd>{st.event_count}</dd>
                </div>
              </dl>
            </div>
          </section>

          <section>
            <h2>Vault secrets</h2>
            <div className="body">
              {st.environment ? (
                <p className="muted small">
                  Secret names bound to environment{" "}
                  {st.environment !== "default" ? (
                    <a
                      href={`/environments/${encodeURIComponent(st.environment)}`}
                      title={`Open environment ${st.environment}`}
                    >
                      {st.environment}
                    </a>
                  ) : (
                    <span>{st.environment}</span>
                  )}{" "}
                  reach this session through the vault pull.
                </p>
              ) : (
                <p className="muted small">No environment is bound to this session.</p>
              )}
            </div>
          </section>

          <section>
            <h2>Recent events</h2>
            <div className="body">
              {eventsError && recentEvents === null ? (
                <>
                  <p className="err small">{`Load failed (${eventsError}). Try again.`}</p>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    disabled={eventsLoading}
                    onClick={() => {
                      void fetchEventLog();
                    }}
                  >
                    Retry recent events
                  </button>
                </>
              ) : recentEvents === null ? (
                <p className="muted small">Loading recent events...</p>
              ) : !recentEvents.length ? (
                <p className="muted small">No events recorded yet.</p>
              ) : (
                <>
                  {recentEvents.map((ev) => (
                    <div key={ev.seq} className="call">
                      <span className="meta">{`#${ev.seq} `}</span>
                      <TimeDisplay iso={ev.ts} className="ts" />
                      <span className="tool">{ev.type}</span>
                    </div>
                  ))}
                </>
              )}
              <p className="small">
                <a href="#session-event-log" onClick={handleOpenFullEventLog}>
                  Open full event log
                </a>
              </p>
            </div>
          </section>
        </aside>
      </div>
    </>
  );
}
