// Structured event descriptors (ENC-1139): human labels, mono badges,
// one-line summaries, and labelled drawer fields for every event type
// in types.ts. Payload shapes mirror the emit sites (agent.ts,
// daemon.ts) and the folds (fold-cache.ts, store.ts). Unknown types
// fall back to a compact-JSON descriptor. Lives beside
// dashboard-format.ts (the dashboard-diff.ts pattern) so the shared
// formatter file stays limited to self-contained pure formatters.
import { formatDuration } from "./dashboard-format.js";
import type { EventType } from "./types.js";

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

function evAllFields(p: Record<string, unknown>): EventField[] {
  const out: EventField[] = [];
  for (const key of Object.keys(p)) {
    const value = evVal(p[key]);
    if (value) out.push({ label: key, value });
  }
  return out;
}

// Shared environment/script spec repeated by the env.* descriptors.
const EV_ENV_SCRIPT_SPEC: readonly (readonly [string, string])[] = [
  ["environment", "Environment"],
  ["script_revision", "Script revision"],
  ["script_sha256", "Script SHA-256"],
];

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

export const EVENT_DESCRIPTORS: Record<EventType, EventDescriptor> = {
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
  "session.artifact_captured": {
    label: "Artifact captured",
    badge: "artifact",
    summary: (raw) => {
      const p = evObj(raw);
      const filename = evStr(p, "filename");
      const size = evNum(p, "size");
      const parts: string[] = [];
      if (filename) parts.push(filename);
      if (size !== null) parts.push(`${size} bytes`);
      return parts.length ? `Artifact captured (${parts.join(", ")})` : "Artifact captured";
    },
    fields: (raw) => {
      const p = evObj(raw);
      const out = evFields(p, [
        ["artifact_id", "Artifact ID"],
        ["filename", "Filename"],
        ["mime", "Mime type"],
        ["sha256", "SHA-256"],
      ]);
      const size = evNum(p, "size");
      if (size !== null) out.push({ label: "Size", value: `${size} bytes` });
      const partIndex = evNum(p, "part_index");
      const partCount = evNum(p, "part_count");
      if (partIndex !== null && partCount !== null) {
        out.push({ label: "Part", value: `${partIndex + 1} of ${partCount}` });
      }
      return out;
    },
  },
  "session.artifact_acked": {
    // CAC-96: the ack payload carries the artifact id only. No
    // filename, size, or bytes ever ride this event.
    label: "Artifact acknowledged",
    badge: "artifact",
    summary: (raw) => {
      const p = evObj(raw);
      const artifactId = evStr(p, "artifact_id");
      return artifactId ? `Artifact acknowledged (${artifactId})` : "Artifact acknowledged";
    },
    fields: (raw) => evFields(evObj(raw), [["artifact_id", "Artifact ID"]]),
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
        ...EV_ENV_SCRIPT_SPEC,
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
        ...EV_ENV_SCRIPT_SPEC,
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
        ...EV_ENV_SCRIPT_SPEC,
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
        ...EV_ENV_SCRIPT_SPEC,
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
        ...EV_ENV_SCRIPT_SPEC.slice(1),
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
    fields: (raw) => evAllFields(evObj(raw)),
  },
};

/**
 * Descriptor for an event: the curated entry for known types, and an
 * "Unknown event (<type>)" fallback (badge "?", compact-JSON first line
 * as the summary) for anything else. Summary and fields always compute
 * from the payload passed to them, for known and unknown types alike.
 */
export function eventDescriptor(type: string): EventDescriptor {
  const known = Object.hasOwn(EVENT_DESCRIPTORS, type)
    ? (EVENT_DESCRIPTORS as Record<string, EventDescriptor | undefined>)[type]
    : undefined;
  if (known) return known;
  return {
    label: `Unknown event (${type})`,
    badge: "?",
    summary: (raw) => {
      try {
        return evFirstLine(JSON.stringify(evObj(raw)) ?? "") || "Unknown event";
      } catch {
        return "Unknown event";
      }
    },
    fields: (raw) => evAllFields(evObj(raw)),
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
