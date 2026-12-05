// WakeEngine (Phase 4): the wake-condition evaluator behind the hook feed.
//
// It consumes ONLY the persisted event stream — it subscribes to
// EventStore.onAppend, which fires at the moment an event is persisted
// (never on duplicate redelivery, never on raw broker/queue traffic) —
// and evaluates the wake conditions from design §3/§8, with open
// question 3 (§11) resolved as: completions, failures, waiting-state
// entries, and intent notes wake Tensor; heartbeats and ordinary tool
// calls NEVER do.
//
// Each fired condition writes exactly one durable wake record, deduped on
// (tenant_id, session_id, event_seq) by the store, so re-evaluating an
// event — a broker redelivery, or this engine's backfill on daemon
// restart — can never produce a second record for the same event.
//
// Conditions:
//  - session.completed event                       -> "session.completed"
//  - session.failed event                          -> "session.failed"
//  - session.waiting event                         -> "session.waiting"
//  - intent.note_left event                        -> "intent.note_left"
//  - process.exited with a nonzero exit code while -> "process.failed"
//    the session is still live (folded status
//    running / idle / waiting)
//
// The process trigger is deliberately simple, and its simplification is
// this: the exit is usually *discovered* by a refresh during a later
// process_list/process_log call, so the rule does not try to guess
// whether Tensor was "actively driving" at that moment — any nonzero
// background exit in a live session wakes, exactly once. Exits in
// sessions that already completed/failed/stopped do not wake: the
// terminal event already told the story. (During a restart backfill the
// check runs against the session's final folded state, with the same
// effect for sessions that reached a terminal state.)

import type { EventStore } from "./store.js";
import type { SessionEvent, WakeCondition } from "./types.js";

export class WakeEngine {
  private unsubscribe: (() => void) | null = null;

  constructor(
    private store: EventStore,
    private tenantId: string,
  ) {}

  /**
   * Backfill from the persisted log (catches up events persisted before
   * this process started), then subscribe to newly persisted events.
   * Backfill is safe to repeat: wake records dedupe on the event key.
   */
  start(): void {
    for (const sessionId of this.store.listSessions(this.tenantId)) {
      for (const ev of this.store.getEvents(this.tenantId, sessionId)) {
        this.evaluate(ev);
      }
    }
    if (!this.unsubscribe) {
      this.unsubscribe = this.store.onAppend((ev) => this.evaluate(ev));
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Evaluate one persisted event against the wake conditions. */
  evaluate(ev: SessionEvent): void {
    if (ev.tenant_id !== this.tenantId) return;
    let condition: WakeCondition | null = null;
    let detail: Record<string, unknown> = {};
    const p = ev.payload;
    switch (ev.type) {
      case "session.completed":
        condition = "session.completed";
        if (typeof p.summary === "string") detail = { summary: p.summary };
        break;
      case "session.failed":
        condition = "session.failed";
        if (typeof p.error === "string") detail = { error: p.error };
        break;
      case "session.waiting":
        condition = "session.waiting";
        if (typeof p.question === "string") detail = { question: p.question };
        break;
      case "intent.note_left":
        condition = "intent.note_left";
        if (typeof p.text === "string") detail = { text: p.text };
        break;
      case "process.exited": {
        const code = p.exit_code;
        if (typeof code !== "number" || code === 0) return;
        const state = this.store.foldSessionState(ev.tenant_id, ev.session_id);
        if (!state) return;
        if (state.status !== "running" && state.status !== "idle" && state.status !== "waiting") return;
        condition = "process.failed";
        const proc = state.processes.find((r) => r.process_id === p.process_id);
        detail = {
          process_id: typeof p.process_id === "string" ? p.process_id : null,
          exit_code: code,
          ...(proc ? { command: proc.command } : {}),
        };
        break;
      }
      default:
        return; // heartbeats, tool calls, todos, messages, env.* — never wake
    }
    if (!condition) return;
    this.store.insertWakeRecord({
      tenant_id: ev.tenant_id,
      session_id: ev.session_id,
      condition,
      event_seq: ev.seq,
      detail,
      created_at: ev.ts,
    });
  }
}
