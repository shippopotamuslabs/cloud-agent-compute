import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { filterToolCalls, formatDuration } from "../../dashboard-format.js";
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
  const [archBusy, setArchBusy] = useState(false);

  const [tcFilter, setTcFilter] = useState<ToolCallFilterState>(
    () => toolFilterMap.get(sessionId) || { query: "", status: "all", newestFirst: false },
  );
  const [eventsOpen, setEventsOpen] = useState<boolean>(() => Boolean(eventLogOpenMap.get(sessionId)));
  const [events, setEvents] = useState<SessionEventRow[] | null>(null);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);

  const [noteDraft, setNoteDraft] = useState<string>(() => draftNotesMap.get(sessionId) || "");
  const [noteStatus, setNoteStatus] = useState("");
  const [noteBusy, setNoteBusy] = useState(false);

  const reqSeqRef = useRef(0);
  const evSeqRef = useRef(0);

  useEffect(() => {
    setSt(null);
    setLoadError(null);
    setConfirmStop(false);
    setTcFilter(toolFilterMap.get(sessionId) || { query: "", status: "all", newestFirst: false });
    setEventsOpen(Boolean(eventLogOpenMap.get(sessionId)));
    setEvents(null);
    setEventsError(null);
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

  return (
    <>
      <div className="session-header">
        <nav className="breadcrumb" aria-label="Breadcrumb">
          <a href="/">Sessions</a>
          <span className="breadcrumb-sep" aria-hidden="true">/</span>
          {st.project && (
            <>
              <a
                className="breadcrumb-item"
                href={`/?q=${encodeURIComponent(st.project)}`}
                title={`Filter sessions by project ${st.project}`}
              >
                {st.project}
              </a>
              <span className="breadcrumb-sep" aria-hidden="true">/</span>
            </>
          )}
          <span className="breadcrumb-current mono" aria-current="page" title={sessionId}>
            {sessionId.slice(0, 8)}
          </span>
        </nav>

        <div className="session-pills">
          <StatusBadge status={st.status} />
          <span className={st.live ? "tag tag-live" : "tag"}>
            {st.live ? "Live VM" : "Historical"}
          </span>
          {st.kind === "setup" && <span className="tag tag-setup">Setup</span>}
          {st.kind && st.kind !== "run" && st.kind !== "setup" && (
            <span className="tag">{st.kind}</span>
          )}
          {st.archived && <span className="tag tag-archived">Archived</span>}
        </div>

        {(st.environment || st.provider) && (
          <div className="session-meta-row">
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
                Created <TimeDisplay iso={st.created_at} />
              </span>
              <span className="session-meta-sep" aria-hidden="true">·</span>
            </>
          )}
          <span>
            Last activity <TimeDisplay iso={st.last_activity_at} includeRelative />
          </span>
          <span className="session-meta-sep" aria-hidden="true">·</span>
          <span>{`${st.event_count} events`}</span>
        </div>
      </div>

      <div>
        <div className="env-actions mgmt-row">
          <span className="mono small muted">{sessionId}</span>
          <CopyButton text={sessionId} label="Copy ID" />
          {st.live || !isTerminalStatus(st.status) ? (
            <button
              type="button"
              className="btn-danger btn-sm"
              onClick={() => setConfirmStop(true)}
            >
              Stop session
            </button>
          ) : !st.archived ? (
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
          ) : (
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
      </div>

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

      <section>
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
        <h2>Intent notes for Tensor</h2>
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
    </>
  );
}
