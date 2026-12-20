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
//  - env.published event                           -> "env.published"
//  - env.publish_failed event                      -> "env.publish_failed"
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

import { createHmac, timingSafeEqual } from "node:crypto";
import type { EventStore } from "./store.js";
import type { SessionEvent, WakeCondition, WakeRecord } from "./types.js";

export interface WakeWebhookOptions {
  url: string;
  secret?: string;
  timeoutMs?: number;
  onError?: (msg: string) => void;
}

/** Sign a raw JSON wake payload with HMAC-SHA256 (`sha256=<hex>`). */
export function signWakePayload(rawBody: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

/**
 * Verify a `sha256=<hex>` HMAC-SHA256 header against a raw body in
 * constant time. The one verifier behind the wake signature and the
 * GitHub webhook signature (each caller keeps its own header-shape
 * strictness at its boundary).
 */
export function verifyHmacSha256Hex(secret: string, rawBody: Buffer | string, header: unknown): boolean {
  if (typeof header !== "string" || !secret) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`, "utf8");
  const presented = Buffer.from(header, "utf8");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/** Verify an `X-CAC-Signature` header against a raw request body in constant time. */
export function verifyWakeSignature(rawBody: string, signatureHeader: string | undefined, secret: string): boolean {
  return verifyHmacSha256Hex(secret, rawBody, signatureHeader);
}

export class WakeEngine {
  private unsubscribe: (() => void) | null = null;

  constructor(
    private store: EventStore,
    private tenantId: string,
    private webhook?: WakeWebhookOptions,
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
      case "env.published":
        condition = "env.published";
        detail = {
          ...(typeof p.environment === "string" ? { environment: p.environment } : {}),
          ...(typeof p.version === "number" ? { version: p.version } : {}),
          ...(typeof p.provider === "string" ? { provider: p.provider } : {}),
          ...(typeof p.script_revision === "number" ? { script_revision: p.script_revision } : {}),
          ...(typeof p.script_sha256 === "string" ? { script_sha256: p.script_sha256 } : {}),
          ...(typeof p.verification_duration_ms === "number"
            ? { verification_duration_ms: p.verification_duration_ms }
            : {}),
        };
        break;
      case "env.publish_failed":
        condition = "env.publish_failed";
        detail = {
          ...(typeof p.environment === "string" ? { environment: p.environment } : {}),
          ...(typeof p.provider === "string" ? { provider: p.provider } : {}),
          ...(typeof p.script_revision === "number" ? { script_revision: p.script_revision } : {}),
          ...(typeof p.script_sha256 === "string" ? { script_sha256: p.script_sha256 } : {}),
          ...(typeof p.error === "string" ? { error: p.error } : {}),
          ...(typeof p.exit_code === "number" || p.exit_code === null ? { exit_code: p.exit_code } : {}),
          ...(typeof p.timed_out === "boolean" ? { timed_out: p.timed_out } : {}),
        };
        break;
      default:
        return; // heartbeats, tool calls, todos, messages, env.setup_started/script_updated/approval_requested/approved/rejected/publish_started — never wake
    }
    if (!condition) return;
    const inserted = this.store.insertWakeRecord({
      tenant_id: ev.tenant_id,
      session_id: ev.session_id,
      condition,
      event_seq: ev.seq,
      detail,
      created_at: ev.ts,
    });
    if (inserted && this.webhook?.url) {
      const record = this.store.getWakeRecordByEvent(ev.tenant_id, ev.session_id, ev.seq);
      if (record) void this.dispatchWebhook(record);
    }
  }

  private async dispatchWebhook(record: WakeRecord): Promise<void> {
    if (!this.webhook?.url) return;
    const logErr = this.webhook.onError ?? ((msg: string) => process.stderr.write(`${msg}\n`));
    const rawBody = JSON.stringify(record);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.webhook.secret) {
      headers["x-cac-signature"] = signWakePayload(rawBody, this.webhook.secret);
    }
    try {
      const res = await fetch(this.webhook.url, {
        method: "POST",
        headers,
        body: rawBody,
        signal: AbortSignal.timeout(this.webhook.timeoutMs ?? 5_000),
      });
      await res.text().catch(() => undefined);
      if (!res.ok) {
        logErr(`[cac] wake webhook delivery failed (wake ${record.id}, HTTP ${res.status})`);
      }
    } catch (err) {
      logErr(
        `[cac] wake webhook delivery error (wake ${record.id}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
