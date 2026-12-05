// Shared types for Cloud Coding Compute (Phase 1).
//
// Every entity carries a tenant_id. The build is single-user today
// (DEFAULT_TENANT), but the tenant dimension is in the schema from day one
// so a multi-tenant future stays a refactor of auth/billing, not of data.

export const DEFAULT_TENANT = process.env.CAC_TENANT_ID ?? "sean";

export const EVENT_TYPES = [
  "session.created",
  "session.state_changed",
  "todos.updated",
  "message.posted",
  "tool_call.started",
  "tool_call.finished",
  "process.started",
  "process.exited",
  "checkpoint.created",
  "intent.note_left",
  "session.heartbeat",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export function isEventType(v: unknown): v is EventType {
  return typeof v === "string" && (EVENT_TYPES as readonly string[]).includes(v);
}

/** An event as published by an in-session agent and persisted by the daemon. */
export interface SessionEvent {
  tenant_id: string;
  session_id: string;
  /** Per-session sequence number, assigned by the publishing agent's outbox. */
  seq: number;
  type: EventType;
  /** ISO-8601 timestamp from the publisher. */
  ts: string;
  payload: Record<string, unknown>;
}

export type SessionStatus = "running" | "idle" | "waiting" | "done" | "failed" | "stopped";

export interface ToolCallRecord {
  call_id: string;
  tool: string;
  target?: string;
  started_at: string;
  finished_at?: string;
  duration_ms?: number;
  exit_status?: number | string;
  error?: string;
}

export interface ProcessRecord {
  process_id: string;
  command: string;
  pid?: number;
  started_at: string;
  exited_at?: string;
  exit_code?: number | null;
}

export interface SessionMessage {
  ts: string;
  text: string;
}

/** One todo item as exposed by the folded state (normalized by the fold). */
export interface TodoItem {
  text: string;
  /** Free-form status string as set by the driver ("pending", "in_progress", "done", ...). */
  status: string;
}

/** An intent note left by Sean (dashboard) for Tensor to see. Performs no action itself. */
export interface IntentNote {
  ts: string;
  text: string;
}

/** Session state derived purely by folding the append-only event log. */
export interface SessionState {
  tenant_id: string;
  session_id: string;
  status: SessionStatus;
  environment: string | null;
  project: string | null;
  provider: string | null;
  created_at: string | null;
  /** Timestamp of the most recent event in the log (null if no events yet). */
  last_activity_at: string | null;
  todos: TodoItem[];
  messages: SessionMessage[];
  tool_calls: ToolCallRecord[];
  processes: ProcessRecord[];
  intent_notes: IntentNote[];
  last_seq: number;
  event_count: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exit_code: number;
}
