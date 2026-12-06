// EventPump: the daemon-side consumer of the broker.
//
// For each delivery: persist to the event store FIRST, ack SECOND. If the
// daemon crashes between the two, the lease expires and the message is
// redelivered; the store then reports "duplicate" and the pump acks —
// at-least-once delivery becomes effectively-once state.
// If persisting throws (e.g. a poison event that fails validation), the pump
// nacks; after the broker's maxAttempts the message lands in the DLQ.

import type { Broker } from "./broker.js";
import type { EventStore } from "./store.js";

export class EventPump {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private broker: Broker,
    private store: EventStore,
    private intervalMs = 25,
  ) {}

  /** Process one batch. Returns the number of deliveries handled. */
  async pumpOnce(max = 100): Promise<number> {
    const deliveries = await this.broker.receive(max);
    for (const d of deliveries) {
      try {
        this.store.appendEvent(d.message); // "appended" or "duplicate" — both are success
        await this.broker.ack(d.delivery_id);
      } catch (err) {
        await this.broker.nack(d.delivery_id, err instanceof Error ? err.message : String(err));
      }
    }
    return deliveries.length;
  }

  /** Pump until the queue is empty (bounded, for tests and shutdown). */
  async drain(maxRounds = 200): Promise<void> {
    for (let i = 0; i < maxRounds; i++) {
      const n = await this.pumpOnce();
      if (n === 0 && (await this.broker.pendingCount()) === 0) return;
      if (n === 0) await new Promise((r) => setTimeout(r, 5));
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      // Consumer loop must not die on a single bad batch; failures are
      // per-delivery (nack/DLQ), anything escaping here is retried next tick.
      void this.pumpOnce().catch(() => {});
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
