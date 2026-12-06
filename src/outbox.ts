// Outbox: the in-session agent's event publisher.
//
// Every event is stamped with the session's next sequence number and handed
// to the broker. Publishing is durable on the broker side (the local broker
// writes to SQLite before resolving; Cloudflare Queues is durable once its
// publish call resolves). If publish itself rejects (broker briefly
// unavailable), the event is kept in an in-memory pending buffer and
// retried on the next emit or flush — store-and-forward, per design doc
// §7. A production in-Sprite agent would spill this buffer to disk; for the
// POC the buffer is in memory and flush() is awaited at every tool-call
// boundary, so the window for loss is a hard process kill mid-call.
//
// Step 4: publishing is async (Cloudflare is HTTP). emit() stays
// synchronous — it stamps, buffers, and kicks an ordered publish chain.
// The chain publishes strictly in sequence order; flush() awaits it and
// retries once before throwing, mirroring the old synchronous semantics.

import type { Broker } from "./broker.js";
import type { EventType, SessionEvent } from "./types.js";

export class Outbox {
  private seq = 0;
  private pending: SessionEvent[] = [];
  private chain: Promise<void> = Promise.resolve();
  private failure: Error | null = null;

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
    this.schedule();
    return ev;
  }

  /** Append one ordered publish pass to the chain. Stops at the first failure. */
  private schedule(): void {
    this.chain = this.chain.then(async () => {
      while (this.pending.length > 0 && !this.failure) {
        try {
          await this.broker.publish(this.pending[0]);
          this.pending.shift();
        } catch (err) {
          this.failure = err instanceof Error ? err : new Error(String(err));
        }
      }
    });
  }

  async flush(): Promise<void> {
    await this.chain;
    if (this.failure || this.pending.length > 0) {
      // One retry pass, like the old flush() re-running tryFlush.
      this.failure = null;
      this.schedule();
      await this.chain;
    }
    if (this.pending.length > 0) {
      const failure = this.failure as Error | null;
      const why = failure ? `: ${failure.message}` : "";
      throw new Error(`outbox: ${this.pending.length} event(s) could not be published${why}`);
    }
  }

  get pendingCount(): number {
    return this.pending.length;
  }
}
