// SQLite event store + session registry.
//
// - `events` is append-only. (tenant_id, session_id, seq) is the primary key,
//   so a redelivered event is a duplicate that folds harmlessly: appendEvent
//   reports "duplicate" instead of writing a second copy.
// - `sessions` and `environments` are registry metadata only. A session's
//   *state* is never stored as a mutable row; it is derived by folding its
//   events (see foldSessionState).
// - Every table carries tenant_id (hard requirement, design doc §10 note).

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  isEventType,
  type IntentNote,
  type ProcessRecord,
  type SessionEvent,
  type SessionState,
  type SessionStatus,
  type TodoItem,
  type ToolCallRecord,
} from "./types.js";

/** Normalize one raw todo entry (as passed to session.set_todos) into a TodoItem. */
export function normalizeTodo(raw: unknown): TodoItem {
  if (typeof raw === "string") return { text: raw, status: "pending" };
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const text =
      typeof o.text === "string" ? o.text
      : typeof o.title === "string" ? o.title
      : typeof o.label === "string" ? o.label
      : JSON.stringify(raw);
    const status =
      typeof o.status === "string" ? o.status
      : o.done === true ? "done"
      : "pending";
    return { text, status };
  }
  return { text: String(raw), status: "pending" };
}

export class EventValidationError extends Error {}

export class EventStore {
  private db: DatabaseSync;
  private appendListeners = new Set<(ev: SessionEvent) => void>();

  /**
   * Subscribe to events at the moment they are persisted (not on duplicate
   * redelivery). This is the feed the dashboard SSE stream and the future
   * Phase 4 hook read from — both observe the persisted log only, per
   * design §7. Returns an unsubscribe function.
   */
  onAppend(fn: (ev: SessionEvent) => void): () => void {
    this.appendListeners.add(fn);
    return () => this.appendListeners.delete(fn);
  }

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS environments (
        tenant_id   TEXT NOT NULL,
        name        TEXT NOT NULL,
        provider    TEXT NOT NULL,
        checkpoint_ref TEXT,
        setup_script   TEXT,
        created_at  TEXT NOT NULL,
        PRIMARY KEY (tenant_id, name)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        tenant_id   TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        environment TEXT,
        project     TEXT,
        provider    TEXT NOT NULL,
        provider_ref TEXT,
        workdir     TEXT,
        created_at  TEXT NOT NULL,
        PRIMARY KEY (tenant_id, session_id)
      );
      CREATE TABLE IF NOT EXISTS events (
        tenant_id   TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        seq         INTEGER NOT NULL,
        type        TEXT NOT NULL,
        ts          TEXT NOT NULL,
        payload     TEXT NOT NULL,
        PRIMARY KEY (tenant_id, session_id, seq)
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  // ---- registry ----

  upsertEnvironment(
    tenantId: string,
    name: string,
    provider: string,
    checkpointRef: string | null = null,
    setupScript: string | null = null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO environments (tenant_id, name, provider, checkpoint_ref, setup_script, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, name) DO NOTHING`,
      )
      .run(tenantId, name, provider, checkpointRef, setupScript, new Date().toISOString());
  }

  getEnvironment(tenantId: string, name: string): { name: string; provider: string; checkpoint_ref: string | null } | null {
    const row = this.db
      .prepare(`SELECT name, provider, checkpoint_ref FROM environments WHERE tenant_id = ? AND name = ?`)
      .get(tenantId, name) as { name: string; provider: string; checkpoint_ref: string | null } | undefined;
    return row ?? null;
  }

  registerSession(row: {
    tenant_id: string;
    session_id: string;
    environment: string | null;
    project: string | null;
    provider: string;
    provider_ref: string | null;
    workdir: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO sessions (tenant_id, session_id, environment, project, provider, provider_ref, workdir, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.tenant_id,
        row.session_id,
        row.environment,
        row.project,
        row.provider,
        row.provider_ref,
        row.workdir,
        new Date().toISOString(),
      );
  }

  sessionExists(tenantId: string, sessionId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS x FROM sessions WHERE tenant_id = ? AND session_id = ?`)
      .get(tenantId, sessionId) as { x: number } | undefined;
    return row !== undefined;
  }

  listSessions(tenantId: string): string[] {
    const rows = this.db
      .prepare(`SELECT session_id FROM sessions WHERE tenant_id = ? ORDER BY created_at`)
      .all(tenantId) as unknown as { session_id: string }[];
    return rows.map((r) => r.session_id);
  }

  // ---- events ----

  /**
   * Validate and persist one event.
   * Returns "appended" or "duplicate" (same tenant/session/seq already stored).
   * Throws EventValidationError for anything malformed — the broker consumer
   * treats that as a processing failure, which is what eventually routes a
   * poison event to the DLQ.
   */
  appendEvent(ev: SessionEvent): "appended" | "duplicate" {
    if (!ev || typeof ev !== "object") throw new EventValidationError("event is not an object");
    if (typeof ev.tenant_id !== "string" || ev.tenant_id.length === 0)
      throw new EventValidationError("event.tenant_id missing");
    if (typeof ev.session_id !== "string" || ev.session_id.length === 0)
      throw new EventValidationError("event.session_id missing");
    if (!Number.isInteger(ev.seq) || ev.seq < 1) throw new EventValidationError("event.seq must be a positive integer");
    if (!isEventType(ev.type)) throw new EventValidationError(`unknown event type: ${String(ev.type)}`);
    if (typeof ev.ts !== "string" || Number.isNaN(Date.parse(ev.ts)))
      throw new EventValidationError("event.ts must be an ISO timestamp");
    if (ev.payload === null || typeof ev.payload !== "object" || Array.isArray(ev.payload))
      throw new EventValidationError("event.payload must be an object");
    if (!this.sessionExists(ev.tenant_id, ev.session_id))
      throw new EventValidationError(`unknown session ${ev.session_id} for tenant ${ev.tenant_id}`);

    const res = this.db
      .prepare(
        `INSERT INTO events (tenant_id, session_id, seq, type, ts, payload) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, session_id, seq) DO NOTHING`,
      )
      .run(ev.tenant_id, ev.session_id, ev.seq, ev.type, ev.ts, JSON.stringify(ev.payload));
    if (Number(res.changes) !== 1) return "duplicate";
    for (const fn of this.appendListeners) {
      try {
        fn(ev);
      } catch {
        // A listener (dashboard SSE client bookkeeping) must never break persistence.
      }
    }
    return "appended";
  }

  /** Highest persisted seq for a session (0 when the log is empty). */
  lastSeq(tenantId: string, sessionId: string): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE tenant_id = ? AND session_id = ?`)
      .get(tenantId, sessionId) as { n: number };
    return Number(row.n);
  }

  getEvents(tenantId: string, sessionId: string): SessionEvent[] {
    const rows = this.db
      .prepare(
        `SELECT seq, type, ts, payload FROM events WHERE tenant_id = ? AND session_id = ? ORDER BY seq ASC`,
      )
      .all(tenantId, sessionId) as unknown as { seq: number; type: string; ts: string; payload: string }[];
    return rows.map((r) => ({
      tenant_id: tenantId,
      session_id: sessionId,
      seq: r.seq,
      type: r.type as SessionEvent["type"],
      ts: r.ts,
      payload: JSON.parse(r.payload) as Record<string, unknown>,
    }));
  }

  countEvents(tenantId: string, sessionId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM events WHERE tenant_id = ? AND session_id = ?`)
      .get(tenantId, sessionId) as { n: number };
    return Number(row.n);
  }

  /** Derive current session state by folding the append-only log in seq order. */
  foldSessionState(tenantId: string, sessionId: string): SessionState | null {
    if (!this.sessionExists(tenantId, sessionId)) return null;
    const reg = this.db
      .prepare(`SELECT environment, project, provider, created_at FROM sessions WHERE tenant_id = ? AND session_id = ?`)
      .get(tenantId, sessionId) as { environment: string | null; project: string | null; provider: string; created_at: string };

    const state: SessionState = {
      tenant_id: tenantId,
      session_id: sessionId,
      status: "running",
      environment: reg.environment,
      project: reg.project,
      provider: reg.provider,
      created_at: reg.created_at,
      last_activity_at: null,
      todos: [],
      messages: [],
      tool_calls: [],
      processes: [],
      intent_notes: [] as IntentNote[],
      last_seq: 0,
      event_count: 0,
    };

    const toolCalls = new Map<string, ToolCallRecord>();
    const processes = new Map<string, ProcessRecord>();

    for (const ev of this.getEvents(tenantId, sessionId)) {
      state.last_seq = ev.seq;
      state.event_count += 1;
      state.last_activity_at = ev.ts;
      const p = ev.payload;
      switch (ev.type) {
        case "session.created":
          state.status = "running";
          if (typeof p.environment === "string") state.environment = p.environment;
          if (typeof p.project === "string") state.project = p.project;
          if (typeof p.provider === "string") state.provider = p.provider;
          break;
        case "session.state_changed":
          if (typeof p.status === "string") state.status = p.status as SessionStatus;
          break;
        case "todos.updated":
          if (Array.isArray(p.todos)) state.todos = p.todos.map(normalizeTodo);
          break;
        case "message.posted":
          if (typeof p.text === "string") state.messages.push({ ts: ev.ts, text: p.text });
          break;
        case "tool_call.started":
          if (typeof p.call_id === "string") {
            toolCalls.set(p.call_id, {
              call_id: p.call_id,
              tool: String(p.tool ?? "unknown"),
              target: typeof p.target === "string" ? p.target : undefined,
              started_at: ev.ts,
            });
          }
          break;
        case "tool_call.finished": {
          if (typeof p.call_id === "string") {
            const rec = toolCalls.get(p.call_id) ?? {
              call_id: p.call_id,
              tool: String(p.tool ?? "unknown"),
              started_at: ev.ts,
            };
            rec.finished_at = ev.ts;
            if (typeof p.duration_ms === "number") rec.duration_ms = p.duration_ms;
            if (typeof p.exit_status === "number" || typeof p.exit_status === "string") rec.exit_status = p.exit_status;
            if (typeof p.error === "string") rec.error = p.error;
            toolCalls.set(p.call_id, rec);
          }
          break;
        }
        case "process.started":
          if (typeof p.process_id === "string") {
            processes.set(p.process_id, {
              process_id: p.process_id,
              command: String(p.command ?? ""),
              pid: typeof p.pid === "number" ? p.pid : undefined,
              started_at: ev.ts,
            });
          }
          break;
        case "process.exited": {
          if (typeof p.process_id === "string") {
            const rec = processes.get(p.process_id);
            if (rec) {
              rec.exited_at = ev.ts;
              rec.exit_code = typeof p.exit_code === "number" ? p.exit_code : null;
            }
          }
          break;
        }
        case "intent.note_left":
          if (typeof p.text === "string") state.intent_notes.push({ ts: ev.ts, text: p.text });
          break;
        default:
          break; // checkpoint.created, session.heartbeat: recorded, no state change
      }
    }
    state.tool_calls = [...toolCalls.values()];
    state.processes = [...processes.values()];
    return state;
  }

  /** Folded state for every registered session of the tenant, in creation order. */
  listSessionStates(tenantId: string): SessionState[] {
    const out: SessionState[] = [];
    for (const id of this.listSessions(tenantId)) {
      const s = this.foldSessionState(tenantId, id);
      if (s) out.push(s);
    }
    return out;
  }
}
