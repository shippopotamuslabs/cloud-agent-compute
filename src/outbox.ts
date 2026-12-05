// Outbox: the in-session agent's event publisher.
//
// Every event is stamped with the session's next sequence number and handed
// to the broker. Publishing is durable on the broker side (the local broker
// writes to SQLite before returning; Cloudflare Queues will be durable on
// publish later). If publish itself throws (broker briefly unavailable), the
// event is kept in an in-memory pending buffer and retried on the next emit
// or flush — store-and-forward, per design doc §7. A production in-Sprite
// agent would spill this buffer to disk; for Phase 1 the buffer is in
// memory and flush() is awaited at every tool-call boundary, so the window
// for loss is a hard process kill mid-call.

import type { Broker } from "./broker.js";
import type { EventType, SessionEvent } from "./types.js";

export class Outbox {
  private seq = 0;
  private pending: SessionEvent[] = [];

  constructor(
    private broker: Broker,
    private tenantId: string,
    private sessionId: string,
  ) {}

  emit(type: EventType, payload: Record<string, unknown>): SessionEvent {
    const ev: SessionEvent = {
      tenant_id: this.tenantId,
      session_id: this.sessionId,
      seq: ++this.seq,
      type,
      ts: new Date().toISOString(),
      payload,
    };
    this.pending.push(ev);
    this.tryFlush();
    return ev;
  }

  private tryFlush(): void {
    while (this.pending.length > 0) {
      try {
        this.broker.publish(this.pending[0]);
        this.pending.shift();
      } catch {
        return; // keep buffered; retried on next emit/flush
      }
    }
  }

  flush(): void {
    this.tryFlush();
    if (this.pending.length > 0) {
      throw new Error(`outbox: ${this.pending.length} event(s) could not be published`);
    }
  }

  get pendingCount(): number {
    return this.pending.length;
  }
}
