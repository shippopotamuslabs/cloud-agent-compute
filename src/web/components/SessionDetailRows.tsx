import { memo, useEffect, useState, type ReactNode } from "react";
import { eventDescriptor, toolCallFinishedFailed } from "../../dashboard-event-descriptors.js";
import {
  displayProcessCommand,
  formatDuration,
  processDurationMs,
  processStatusKind,
  shortId,
} from "../../dashboard-format.js";
import type { ProcessRecord, ToolCallRecord } from "../../types.js";
import type { SessionEventRow } from "../types.js";
import { ListTimestamp, TimeDisplay } from "./TimeDisplay.js";

export function LiveDuration({
  startedAt,
  running,
  className,
}: {
  startedAt: string;
  running: boolean;
  className?: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running, startedAt]);
  const start = Date.parse(startedAt);
  const text = Number.isNaN(start) ? "" : formatDuration(now - start);
  if (!text) return null;
  return <span className={className ? `${className} tabular-nums` : "tabular-nums"}>{text}</span>;
}

function Chevron() {
  return (
    <svg className="row-chevron tc-chevron" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6 3.5L10.5 8L6 12.5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function toolBadge(tool: string): string {
  switch (tool) {
    case "session.exec": return "exec";
    case "session.write": return "write";
    case "session.edit": return "edit";
    case "session.read": return "read";
    default: return tool.startsWith("session.process") ? "proc" : tool;
  }
}

function firstLine(text: string | undefined): string {
  return (text || "").split("\n")[0];
}

export interface ToolCallRowProps {
  call: ToolCallRecord;
  rowKey: string;
  expanded: boolean;
  focusHighlight: boolean;
  diffSuffix?: string;
  onToggle: (key: string) => void;
  onJumpToProcess?: (processId: string) => void;
}

export const ToolCallRow = memo(function ToolCallRow({
  call: c,
  rowKey,
  expanded,
  focusHighlight,
  diffSuffix = "",
  onToggle,
  onJumpToProcess,
}: ToolCallRowProps) {
  const badge = toolBadge(c.tool);
  let summary: string;
  if (c.tool === "session.exec") summary = firstLine(c.target);
  else if (c.tool === "session.write") summary = `${firstLine(c.target)}${diffSuffix}`;
  else if (c.tool === "session.edit") summary = `${firstLine(c.target)} modified${diffSuffix}`;
  else if (c.tool === "session.read") summary = firstLine(c.target);
  else summary = firstLine(c.target) || c.tool;
  const failed = toolCallFinishedFailed({ error: c.error, exit_status: c.exit_status });
  let exitPill: ReactNode;
  if (!c.finished_at) exitPill = <span className="wb-exit-pill is-running">running</span>;
  else if (c.error) exitPill = <span className="wb-exit-pill is-fail">Failed</span>;
  else if (c.exit_status !== undefined) {
    exitPill = failed ? <span className="wb-exit-pill is-fail">{`exit ${c.exit_status}`}</span> : <span className="wb-exit-pill is-ok">{`✓ exit ${c.exit_status}`}</span>;
  } else exitPill = <span className="wb-exit-pill is-ok">✓ done</span>;

  const jumpProcessId =
    c.process_id ||
    ((c.tool === "session.process_log" || c.tool === "session.process_kill") && c.target ? c.target : undefined);

  return (
    <div key={rowKey} id={c.call_id ? `tc-row-${c.call_id}` : undefined} className={`tc-row${focusHighlight ? " wb-focus-target" : ""}`}>
      <div className="tc-row-main">
        <button type="button" className="tc-expand" aria-expanded={expanded} aria-label={`${expanded ? "Collapse" : "Expand"} ${badge} tool call details`} onClick={() => onToggle(rowKey)}>
          <Chevron />
        </button>
        <span className="tc-badge mono">{badge}</span>
        <span className="tc-summary mono" title={c.target || c.tool}>{summary}</span>
        <span className="tc-exit">{exitPill}</span>
        <span className="tc-time"><ListTimestamp iso={c.started_at} /></span>
        {jumpProcessId && onJumpToProcess && (
          <button type="button" className="btn-ghost btn-sm wb-jump-link" aria-label={`View process ${jumpProcessId}`} onClick={() => onJumpToProcess(jumpProcessId)}>
            View process
          </button>
        )}
      </div>
      {expanded && (
        <div className="tc-drawer mono">
          {c.target && <div className="tc-drawer-target">{c.target}</div>}
          <dl className="tc-drawer-fields">
            <div><dt>Tool</dt><dd>{c.tool}</dd></div>
            <div><dt>Started</dt><dd><TimeDisplay iso={c.started_at} includeRelative /></dd></div>
            {c.finished_at && (<div><dt>Finished</dt><dd><TimeDisplay iso={c.finished_at} includeRelative /></dd></div>)}
            {typeof c.duration_ms === "number" && (<div><dt>Duration</dt><dd>{formatDuration(c.duration_ms)}</dd></div>)}
            {c.exit_status !== undefined && (<div><dt>Exit</dt><dd>{String(c.exit_status)}</dd></div>)}
            {c.error && (<div><dt>Error</dt><dd className="err">{c.error}</dd></div>)}
          </dl>
        </div>
      )}
    </div>
  );
});

export interface ProcessRowProps {
  process: ProcessRecord;
  rowKey: string;
  expanded: boolean;
  focusHighlight: boolean;
  starterCallId?: string;
  onToggle: (key: string) => void;
  onJumpToCall?: (callId: string) => void;
}

export const ProcessRow = memo(function ProcessRow({
  process: p,
  rowKey,
  expanded,
  focusHighlight,
  starterCallId,
  onToggle,
  onJumpToCall,
}: ProcessRowProps) {
  const kind = processStatusKind(p);
  const running = kind === "running";
  const staticDuration = running ? "" : formatDuration(processDurationMs(p) ?? undefined);
  const statusPill =
    kind === "running" ? (<><span className="wb-live-dot" aria-hidden="true" />running</>)
    : kind === "ok" ? "exit 0"
    : kind === "failed" ? `exit ${p.exit_code}`
    : "exited";
  return (
    <div key={rowKey} id={p.process_id ? `proc-row-${p.process_id}` : undefined} className={`tc-row wb-proc-row${focusHighlight ? " wb-focus-target" : ""}`}>
      <div className="tc-row-main">
        <button type="button" className="tc-expand" aria-expanded={expanded} aria-label={`${expanded ? "Collapse" : "Expand"}${p.pid != null ? ` pid ${p.pid}` : ""} process details`} onClick={() => onToggle(rowKey)}>
          <Chevron />
        </button>
        <span className={`wb-proc-status wb-proc-status-${kind}`}>{statusPill}</span>
        <span className="tc-summary mono" title={p.command || undefined}>{displayProcessCommand(p.command) || "Unknown command"}</span>
        <span className="wb-proc-meta">
          {p.pid != null && <span className="wb-proc-pid mono muted">{`pid ${p.pid}`}</span>}
          {running ? (
            <LiveDuration startedAt={p.started_at} running className="wb-proc-duration" />
          ) : (
            !!staticDuration && <span className="wb-proc-duration">{staticDuration}</span>
          )}
          <span className="tc-time"><ListTimestamp iso={p.started_at} /></span>
        </span>
        {starterCallId && onJumpToCall && (
          <button type="button" className="btn-ghost btn-sm wb-jump-link" aria-label={`View tool call ${starterCallId}`} onClick={() => onJumpToCall(starterCallId)}>
            View tool call
          </button>
        )}
      </div>
      {expanded && (
        <div className="ev-payload-like wb-proc-drawer mono fade-scroll">
          <dl className="wb-proc-drawer-fields">
            <div><dt>Command</dt><dd className="wb-proc-drawer-command">{p.command || "Unknown command"}</dd></div>
            <div><dt>Start</dt><dd><TimeDisplay iso={p.started_at} includeRelative /></dd></div>
            <div><dt>End</dt><dd>{p.exited_at ? <TimeDisplay iso={p.exited_at} includeRelative /> : "Still running"}</dd></div>
            <div>
              <dt>Duration</dt>
              <dd>{running ? <LiveDuration startedAt={p.started_at} running /> : staticDuration || "Unknown"}</dd>
            </div>
            <div><dt>PID</dt><dd>{p.pid != null ? String(p.pid) : "Unknown"}</dd></div>
            <div><dt>Exit code</dt><dd>{kind === "running" ? "Still running" : p.exit_code != null ? String(p.exit_code) : "Unknown"}</dd></div>
          </dl>
        </div>
      )}
    </div>
  );
});

function eventPayloadText(payload: unknown, pretty: boolean): string {
  try {
    const text = pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
    return text ?? "";
  } catch {
    return "";
  }
}

export interface EventRowProps {
  event: SessionEventRow;
  rowKey: string;
  expanded: boolean;
  focusHighlight: boolean;
  sessionId?: string;
  onToggle: (key: string) => void;
  onJumpToCall?: (callId: string) => void;
  onJumpToProcess?: (processId: string) => void;
}

export const EventRow = memo(function EventRow({
  event: ev,
  rowKey,
  expanded,
  focusHighlight,
  sessionId,
  onToggle,
  onJumpToCall,
  onJumpToProcess,
}: EventRowProps) {
  const descriptor = eventDescriptor(ev.type);
  const summaryText = descriptor.summary(ev.payload ?? {});
  const shownSummary = firstLine(summaryText);
  const payloadCallId = typeof ev.payload?.call_id === "string" && ev.payload.call_id ? ev.payload.call_id : undefined;
  const payloadProcessId = typeof ev.payload?.process_id === "string" && ev.payload.process_id ? ev.payload.process_id : undefined;
  const jumpCallId = payloadCallId && ev.type.startsWith("tool_call.") ? payloadCallId : undefined;
  const jumpProcessId = payloadProcessId && ev.type.startsWith("process.") ? payloadProcessId : undefined;
  const shortSession = sessionId ? shortId(sessionId) : "";
  return (
    <div key={rowKey} id={`ev-row-${ev.seq}`} className={`tc-row ev-row${focusHighlight ? " wb-focus-target" : ""}`}>
      <div className="tc-row-main">
        <button type="button" className="tc-expand" aria-expanded={expanded} aria-label={`${expanded ? "Collapse" : "Expand"} ${descriptor.label} event details`} onClick={() => onToggle(rowKey)}>
          <Chevron />
        </button>
        <span className="tc-badge mono ev-badge" title={ev.type}>{descriptor.badge}</span>
        <span className="tc-summary mono ev-summary" title={summaryText || descriptor.label}>{shownSummary}</span>
        <span className="tc-time mono">
          <span className="ev-seq muted">{`#${ev.seq}`}</span>{" "}
          <ListTimestamp iso={ev.ts} withSeconds />
        </span>
        {jumpCallId && onJumpToCall && (
          <button type="button" className="btn-ghost btn-sm wb-jump-link" aria-label={`View tool call ${jumpCallId}`} onClick={() => onJumpToCall(jumpCallId)}>
            View tool call
          </button>
        )}
        {jumpProcessId && onJumpToProcess && (
          <button type="button" className="btn-ghost btn-sm wb-jump-link" aria-label={`View process ${jumpProcessId}`} onClick={() => onJumpToProcess(jumpProcessId)}>
            View process
          </button>
        )}
      </div>
      {expanded && (
        <div className="tc-drawer mono ev-drawer">
          <dl className="tc-drawer-fields">
            {descriptor.fields(ev.payload ?? {}).map((field) => (
              <div key={`${field.label}:${field.value}`}>
                <dt>{field.label}</dt>
                <dd>{field.value}</dd>
              </div>
            ))}
            <div><dt>Sequence</dt><dd>{`#${ev.seq}`}</dd></div>
            <div><dt>Type</dt><dd>{ev.type}</dd></div>
            <div><dt>Time</dt><dd><TimeDisplay iso={ev.ts} includeRelative /></dd></div>
            {sessionId && (
              <div><dt>Session</dt><dd title={sessionId}>{shortSession}</dd></div>
            )}
          </dl>
          <details className="ev-raw">
            <summary>Raw JSON</summary>
            <pre className="ev-payload mono fade-scroll">{eventPayloadText(ev.payload, true)}</pre>
          </details>
        </div>
      )}
    </div>
  );
});
