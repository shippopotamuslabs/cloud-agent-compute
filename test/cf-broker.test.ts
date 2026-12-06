// CloudflareQueuesBroker tests against a local mock of the Cloudflare
// Queues HTTP API. The mock emulates the documented behavior: publish via
// POST /messages, short-poll pull with leases and attempt counts, ack /
// retry via POST /messages/ack, consumer-side dead-lettering after
// max_retries (the mock moves a retried message to the DLQ queue once its
// attempts reach 3, as the real http_pull consumer configuration does),
// backlog metrics, and non-destructive peek for the DLQ. The live
// Cloudflare API is never touched here; endpoint shapes are verified live
// in step 4d.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { CloudflareQueuesBroker } from "../src/cf-broker.js";
import { EventPump } from "../src/pump.js";
import { EventStore } from "../src/store.js";
import type { SessionEvent } from "../src/types.js";

const TENANT = "test-tenant";
const SID = "session-1";
const MAX_RETRIES = 3;

interface FakeMsg {
  id: string;
  body: unknown;
  attempts: number;
  leasedUntil: number;
  leaseId: string | null;
  timestamp_ms: number;
}

class FakeQueues {
  queues = new Map<string, FakeMsg[]>();
  private n = 0;

  constructor(mainId: string, private dlqId: string) {
    this.queues.set(mainId, []);
    this.queues.set(dlqId, []);
  }

  push(queueId: string, body: unknown): void {
    this.queues.get(queueId)!.push({
      id: `m${++this.n}`,
      body,
      attempts: 0,
      leasedUntil: 0,
      leaseId: null,
      timestamp_ms: Date.now(),
    });
  }

  pull(queueId: string, batch: number, visibilityMs: number): { messages: FakeMsg[]; backlog: number } {
    const now = Date.now();
    const q = this.queues.get(queueId)!;
    const out: FakeMsg[] = [];
    for (const m of q) {
      if (out.length >= batch) break;
      if (m.leasedUntil > now) continue;
      m.attempts += 1;
      m.leaseId = `lease-${++this.n}`;
      m.leasedUntil = now + visibilityMs;
      out.push(m);
    }
    return { messages: out, backlog: q.length };
  }

  ack(queueId: string, acks: string[], retries: string[]): void {
    const q = this.queues.get(queueId)!;
    for (const lease of acks) {
      const i = q.findIndex((m) => m.leaseId === lease);
      if (i >= 0) q.splice(i, 1);
    }
    for (const lease of retries) {
      const i = q.findIndex((m) => m.leaseId === lease);
      if (i < 0) continue;
      const m = q[i];
      if (m.attempts >= MAX_RETRIES) {
        q.splice(i, 1);
        this.queues.get(this.dlqId)!.push(m); // consumer dead-letters it
      } else {
        m.leasedUntil = 0;
        m.leaseId = null;
      }
    }
  }

  peek(queueId: string, batch: number): FakeMsg[] {
    return this.queues.get(queueId)!.slice(0, batch);
  }

  backlog(queueId: string): number {
    return this.queues.get(queueId)!.length;
  }
}

async function startFake(): Promise<{ server: Server; base: string; fake: FakeQueues }> {
  const fake = new FakeQueues("q-main", "q-dlq");
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = new URL(req.url ?? "/", "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean);
      // /client/v4/accounts/{a}/queues/{q}/...
      const queueId = parts[5];
      const tail = parts.slice(6).join("/");
      const reply = (result: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ success: true, errors: [], messages: [], result }));
      };
      if (req.method === "POST" && tail === "messages") {
        // Fidelity with the real API (verified live 2026-12-05): a string
        // body is rejected with error 10207; only object/array bodies are
        // accepted. The pre-fix mock stringified anything, which is why
        // the publish-shape regression shipped.
        if (typeof body.body !== "object" || body.body === null) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              success: false,
              errors: [
                {
                  code: 10207,
                  message: `Validation error: Expected object, received ${typeof body.body} at "body", or Expected array, received ${typeof body.body} at "body"`,
                },
              ],
              messages: [],
              result: null,
            }),
          );
          return;
        }
        fake.push(queueId, body.body);
        reply({});
      } else if (req.method === "POST" && tail === "messages/pull") {
        const { messages, backlog } = fake.pull(
          queueId,
          Number(body.batch_size ?? 10),
          Number(body.visibility_timeout_ms ?? 30_000),
        );
        reply({
          message_backlog_count: backlog,
          messages: messages.map((m) => ({
            id: m.id,
            attempts: m.attempts,
            body: m.body,
            lease_id: m.leaseId,
            timestamp_ms: m.timestamp_ms,
          })),
        });
      } else if (req.method === "POST" && tail === "messages/ack") {
        const acks = ((body.acks as { lease_id: string }[]) ?? []).map((a) => a.lease_id);
        const retries = ((body.retries as { lease_id: string }[]) ?? []).map((r) => r.lease_id);
        fake.ack(queueId, acks, retries);
        reply({ ackCount: acks.length, retryCount: retries.length });
      } else if (req.method === "POST" && tail === "messages/peek") {
        reply({
          messages: fake.peek(queueId, Number(body.batch_size ?? 10)).map((m) => ({
            id: m.id,
            attempts: m.attempts,
            body: m.body,
            timestamp_ms: m.timestamp_ms,
          })),
        });
      } else if (req.method === "GET" && tail === "metrics") {
        reply({ backlog_count: fake.backlog(queueId), backlog_bytes: 0, oldest_message_timestamp_ms: 0 });
      } else {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ success: false, errors: [{ code: 7003, message: "no route" }] }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { server, base: `http://127.0.0.1:${port}/client/v4`, fake };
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

function makeBroker(base: string): CloudflareQueuesBroker {
  return new CloudflareQueuesBroker({
    accountId: "acct",
    queueId: "q-main",
    dlqId: "q-dlq",
    token: "test-token",
    baseUrl: base,
    visibilityTimeoutMs: 1_000,
  });
}

test("cf broker: publish -> pump -> persisted, queue drains to zero", async () => {
  const { server, base } = await startFake();
  const broker = makeBroker(base);
  const store = new EventStore(":memory:");
  store.registerSession({
    tenant_id: TENANT,
    session_id: SID,
    environment: "default",
    project: "cf-test",
    provider: "local",
    provider_ref: "/tmp/x",
    workdir: "/tmp/x",
  });
  const pump = new EventPump(broker, store);
  try {
    await broker.publish(ev(1, "session.created", { environment: "default", project: "cf-test", provider: "local" }));
    await broker.publish(ev(2, "message.posted", { text: "through the real queue shape" }));
    assert.equal(await broker.pendingCount(), 2);
    await pump.drain();
    assert.deepEqual(
      store.getEvents(TENANT, SID).map((e) => e.type),
      ["session.created", "message.posted"],
    );
    assert.equal(await broker.pendingCount(), 0);
    assert.deepEqual(await broker.listDlq(TENANT), []);
  } finally {
    store.close();
    server.close();
  }
});

test("cf broker: poison event is retried, then dead-lettered and visible via peek", async () => {
  const { server, base } = await startFake();
  const broker = makeBroker(base);
  const store = new EventStore(":memory:");
  store.registerSession({
    tenant_id: TENANT,
    session_id: SID,
    environment: "default",
    project: "cf-test",
    provider: "local",
    provider_ref: "/tmp/x",
    workdir: "/tmp/x",
  });
  const pump = new EventPump(broker, store);
  try {
    await broker.publish(ev(1, "bogus.type", { junk: true }));
    await pump.drain();
    assert.equal(store.countEvents(TENANT, SID), 0, "poison never persisted");
    const dlq = await broker.listDlq(TENANT);
    assert.equal(dlq.length, 1);
    assert.equal(dlq[0].type, "bogus.type");
    assert.equal(dlq[0].seq, 1);
    assert.equal(dlq[0].attempts, MAX_RETRIES);
    // Peek is non-destructive: a second look shows the same entry.
    assert.equal((await broker.listDlq(TENANT)).length, 1);
  } finally {
    store.close();
    server.close();
  }
});

test("cf broker: oversize events fail loudly at publish", async () => {
  const { server, base } = await startFake();
  const broker = makeBroker(base);
  try {
    const big = ev(1, "message.posted", { text: "x".repeat(200_000) });
    await assert.rejects(() => broker.publish(big), /128 KB message cap/);
    assert.equal(await broker.pendingCount(), 0, "nothing was enqueued");
  } finally {
    server.close();
  }
});

test("cf broker: base64-encoded bodies are decoded on receive", async () => {
  const { server, base, fake } = await startFake();
  const broker = makeBroker(base);
  try {
    const event = ev(1, "message.posted", { text: "encoded" });
    fake.push("q-main", Buffer.from(JSON.stringify(event), "utf8").toString("base64"));
    const deliveries = await broker.receive(10);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].message.type, "message.posted");
    assert.equal(deliveries[0].message.payload.text, "encoded");
    await broker.ack(deliveries[0].delivery_id);
    assert.equal(await broker.pendingCount(), 0);
  } finally {
    server.close();
  }
});

test("cf broker: legacy JSON-string bodies still parse on receive", async () => {
  const { server, base, fake } = await startFake();
  const broker = makeBroker(base);
  try {
    const event = ev(1, "message.posted", { text: "legacy string body" });
    fake.push("q-main", JSON.stringify(event));
    const deliveries = await broker.receive(10);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].message.payload.text, "legacy string body");
    await broker.ack(deliveries[0].delivery_id);
  } finally {
    server.close();
  }
});
