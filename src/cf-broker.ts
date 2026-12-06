// CloudflareQueuesBroker: the design doc §7 delivery contract implemented
// over the Cloudflare Queues HTTP API (step 4).
//
// Mapping to the Broker contract:
//  - publish: POST /accounts/{a}/queues/{q}/messages with the event as the
//    JSON body. Durable once Cloudflare accepts it.
//  - receive: POST .../messages/pull {batch_size, visibility_timeout_ms}.
//    Each message carries a lease_id (our delivery_id) and an attempts
//    count. Pull is short-polling: it returns immediately, empty when the
//    queue is empty, and reports message_backlog_count.
//  - ack / nack: POST .../messages/ack with acks[] / retries[] entries.
//    Retries make the message visible again; the queue's http_pull
//    consumer settings (max_retries, dead_letter_queue) decide when a
//    retried message is dead-lettered — Cloudflare counts attempts itself,
//    so nack's return value is advisory: it reports what the consumer
//    configuration will do with this attempt count.
//  - listDlq: the DLQ is a queue of its own; its messages are read with the
//    non-destructive peek endpoint and filtered to the tenant.
//  - pendingCount: the queue metrics endpoint's backlog_count.
//
// Known limit: Queues messages cap at 128 KB. An oversize event fails
// loudly at publish (the outbox keeps it buffered and flush() throws) —
// nothing is silently truncated or dropped.

import type { Broker, Delivery, DlqEntry } from "./broker.js";
import type { SessionEvent } from "./types.js";

export interface CloudflareBrokerOptions {
  accountId: string;
  queueId: string;
  /** Queue id of the dead-letter queue attached to the main queue's consumer. Optional; without it listDlq returns []. */
  dlqId?: string;
  token: string;
  baseUrl?: string;
  /** Lease length requested on pull. Default 30s. */
  visibilityTimeoutMs?: number;
  /** Mirror of the consumer's max_retries, used only for nack's advisory return. Default 3. */
  maxAttempts?: number;
  timeoutMs?: number;
}

interface CfMessage {
  id?: string;
  attempts?: number;
  body?: string | Record<string, unknown>;
  lease_id?: string;
  ref?: string;
  timestamp_ms?: number;
}

export const MAX_MESSAGE_BYTES = 128 * 1024;

export class CloudflareQueuesBroker implements Broker {
  private base: string;
  private queueBase: string;
  private dlqBase: string | null;
  private attemptsByLease = new Map<string, number>();
  private lastBacklog = 0;

  constructor(private opts: CloudflareBrokerOptions) {
    if (!opts.accountId) throw new Error("cloudflare broker: accountId is required");
    if (!opts.queueId) throw new Error("cloudflare broker: queueId is required");
    if (!opts.token) throw new Error("cloudflare broker: token is required");
    this.base = (opts.baseUrl ?? "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");
    this.queueBase = `${this.base}/accounts/${opts.accountId}/queues/${opts.queueId}`;
    this.dlqBase = opts.dlqId ? `${this.base}/accounts/${opts.accountId}/queues/${opts.dlqId}` : null;
  }

  private async api(url: string, body?: unknown): Promise<Record<string, unknown>> {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.opts.token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      throw new Error(`cloudflare broker: non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    if (!res.ok || parsed.success === false) {
      const errs = Array.isArray(parsed.errors)
        ? (parsed.errors as { code?: number; message?: string }[])
            .map((e) => `${e.code ?? "?"} ${e.message ?? ""}`.trim())
            .join("; ")
        : "";
      throw new Error(`cloudflare broker: HTTP ${res.status}${errs ? ` (${errs})` : ""}`);
    }
    return (parsed.result as Record<string, unknown>) ?? {};
  }

  private async apiGet(url: string): Promise<Record<string, unknown>> {
    const res = await fetch(url, {
      method: "GET",
      headers: { authorization: `Bearer ${this.opts.token}` },
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      throw new Error(`cloudflare broker: non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    if (!res.ok || parsed.success === false) {
      throw new Error(`cloudflare broker: HTTP ${res.status}`);
    }
    return (parsed.result as Record<string, unknown>) ?? {};
  }

  async publish(msg: SessionEvent): Promise<void> {
    const bytes = Buffer.byteLength(JSON.stringify(msg), "utf8");
    if (bytes > MAX_MESSAGE_BYTES) {
      throw new Error(
        `cloudflare broker: event ${msg.type} seq ${msg.seq} is ${bytes} bytes, over the Queues 128 KB message cap`,
      );
    }
    // The event goes as a JSON OBJECT in the body field. The Queues API
    // rejects a string body ("Expected object, received string at body",
    // error 10207) — verified live 2026-12-05 after the v0.6.0 deploy,
    // when every publish started failing with exactly that error.
    await this.api(`${this.queueBase}/messages`, { body: msg });
  }

  private parseBody(raw: string | Record<string, unknown> | undefined): SessionEvent {
    if (raw === undefined) throw new Error("cloudflare broker: message with no body");
    // Object-published messages may come back as objects already.
    if (typeof raw === "object") return raw as unknown as SessionEvent;
    try {
      return JSON.parse(raw) as SessionEvent;
    } catch {
      // Messages published with a non-JSON content type come back base64.
      const decoded = Buffer.from(raw, "base64").toString("utf8");
      return JSON.parse(decoded) as SessionEvent;
    }
  }

  async receive(max: number): Promise<Delivery[]> {
    const result = await this.api(`${this.queueBase}/messages/pull`, {
      batch_size: max,
      visibility_timeout_ms: this.opts.visibilityTimeoutMs ?? 30_000,
    });
    if (typeof result.message_backlog_count === "number") this.lastBacklog = result.message_backlog_count;
    const messages = (result.messages as CfMessage[] | undefined) ?? [];
    const out: Delivery[] = [];
    for (const m of messages) {
      if (!m.lease_id) continue;
      const attempts = m.attempts ?? 0;
      this.attemptsByLease.set(m.lease_id, attempts);
      out.push({ delivery_id: m.lease_id, attempts, message: this.parseBody(m.body) });
    }
    return out;
  }

  async ack(deliveryId: string): Promise<void> {
    await this.api(`${this.queueBase}/messages/ack`, { acks: [{ lease_id: deliveryId }] });
    this.attemptsByLease.delete(deliveryId);
  }

  async nack(deliveryId: string, _error: string): Promise<"redeliver" | "dead_lettered"> {
    const attempts = (this.attemptsByLease.get(deliveryId) ?? 0) + 1;
    await this.api(`${this.queueBase}/messages/ack`, {
      retries: [{ lease_id: deliveryId, delay_seconds: 0 }],
    });
    this.attemptsByLease.delete(deliveryId);
    // Cloudflare routes to the DLQ per the consumer's max_retries; report
    // the expected outcome from the mirrored count.
    return attempts >= (this.opts.maxAttempts ?? 3) ? "dead_lettered" : "redeliver";
  }

  async pendingCount(): Promise<number> {
    try {
      const metrics = await this.apiGet(`${this.queueBase}/metrics`);
      if (typeof metrics.backlog_count === "number") {
        this.lastBacklog = metrics.backlog_count;
        return metrics.backlog_count;
      }
    } catch {
      // Metrics are best-effort; fall back to the last pull's backlog.
    }
    return this.lastBacklog;
  }

  async listDlq(tenantId: string): Promise<DlqEntry[]> {
    if (!this.dlqBase) return [];
    const result = await this.api(`${this.dlqBase}/messages/peek`, { batch_size: 100 });
    const messages = (result.messages as CfMessage[] | undefined) ?? [];
    const out: DlqEntry[] = [];
    for (const m of messages) {
      let ev: SessionEvent;
      try {
        ev = this.parseBody(m.body);
      } catch {
        continue; // not one of ours; leave it out of the tenant view
      }
      if (ev.tenant_id !== tenantId) continue;
      out.push({
        tenant_id: ev.tenant_id,
        session_id: ev.session_id,
        seq: ev.seq,
        type: String(ev.type),
        payload: ev.payload ?? {},
        attempts: m.attempts ?? 0,
        last_error: "dead-lettered by the queue consumer (see Cloudflare queue)",
        dead_lettered_at: new Date(m.timestamp_ms ?? Date.now()).toISOString(),
      });
    }
    return out;
  }

  close(): void {
    // Stateless HTTP client; nothing to release.
  }
}
