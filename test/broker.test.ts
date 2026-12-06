// Broker contract tests: poison events dead-letter, unacked messages
// redeliver, duplicates fold harmlessly.

import { test } from "node:test";
import assert from "node:assert/strict";
import { LocalBroker } from "../src/broker.js";
import { EventPump } from "../src/pump.js";
import { EventStore } from "../src/store.js";
import type { SessionEvent } from "../src/types.js";

const TENANT = "test-tenant";
const SID = "session-1";

function makeWorld(leaseMs = 5_000) {
  const store = new EventStore(":memory:");
  store.registerSession({
    tenant_id: TENANT,
    session_id: SID,
    environment: "default",
    project: "broker-test",
    provider: "local",
    provider_ref: "/tmp/x",
    workdir: "/tmp/x",
  });
  const broker = new LocalBroker(":memory:", { leaseMs, maxAttempts: 3 });
  const pump = new EventPump(broker, store);
  return { store, broker, pump };
}

function ev(seq: number, type: string, payload: Record<string, unknown> = {}): SessionEvent {
  return {
    tenant_id: TENANT,
    session_id: SID,
    seq,
    type: type as SessionEvent["type"],
    ts: new Date().toISOString(),
    payload,
  };
}

test("poison event lands in the DLQ after max attempts; valid events still persist", async () => {
  const { store, broker, pump } = makeWorld();
  try {
    await broker.publish(ev(1, "session.created", { environment: "default", project: "broker-test", provider: "local" }));
    await broker.publish(ev(2, "bogus.type", { junk: true })); // fails store validation every time
    await broker.publish(ev(3, "message.posted", { text: "still delivered" }));
    await pump.drain();

    assert.equal(await broker.pendingCount(), 0, "queue fully consumed");
    const types = store.getEvents(TENANT, SID).map((e) => e.type);
    assert.deepEqual(types, ["session.created", "message.posted"]);

    const dlq = await broker.listDlq(TENANT);
    assert.equal(dlq.length, 1, "exactly one dead-lettered message");
    assert.equal(dlq[0].type, "bogus.type");
    assert.equal(dlq[0].seq, 2);
    assert.equal(dlq[0].attempts, 3);
    assert.match(dlq[0].last_error, /unknown event type/);
  } finally {
    broker.close();
    store.close();
  }
});

test("unacked message is redelivered after its lease expires", async () => {
  const { store, broker, pump } = makeWorld(50); // 50 ms lease
  try {
    await broker.publish(ev(1, "session.created", { environment: "default", project: "broker-test", provider: "local" }));
    const first = await broker.receive(1);
    assert.equal(first.length, 1);
    // Simulate a consumer crash: no ack, no nack. While leased, nothing to get.
    assert.equal((await broker.receive(1)).length, 0);
    // After the lease expires the pump can pick it up, persist it, and ack.
    await new Promise((r) => setTimeout(r, 70));
    await pump.drain();
    assert.equal(store.countEvents(TENANT, SID), 1);
    assert.equal(await broker.pendingCount(), 0);
  } finally {
    broker.close();
    store.close();
  }
});

test("duplicate delivery folds harmlessly (appendEvent reports duplicate)", async () => {
  const { store, broker, pump } = makeWorld();
  try {
    const event = ev(1, "session.created", { environment: "default", project: "broker-test", provider: "local" });
    await broker.publish(event);
    await broker.publish(event); // same tenant/session/seq delivered twice
    await pump.drain();
    assert.equal(store.countEvents(TENANT, SID), 1, "stored exactly once");
    assert.equal(await broker.pendingCount(), 0, "both deliveries acked");
    assert.equal((await broker.listDlq(TENANT)).length, 0);
    assert.equal(store.appendEvent(event), "duplicate");
  } finally {
    broker.close();
    store.close();
  }
});
