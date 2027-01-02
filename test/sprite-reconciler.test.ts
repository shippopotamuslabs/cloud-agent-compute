// ENC-809 sprite orphan reconciler tests: simulated crash orphans, pure
// orphans, live protection (by provider-ref identity only), grace
// semantics, never-ours names, legacy sprites, cross-tenant negatives,
// settlement hook behavior, list failures, interval wiring, and the
// disabled path. Mock Sprites server only; the live API is never touched.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, type DeadSessionSettlement } from "../src/daemon.js";
import { ownerBreakglassPrincipal } from "../src/principal.js";
import { spriteNameFor } from "../src/providers/sprites.js";
import { ndjsonExec } from "./helpers/mock-sprites.js";

function execExit0(): string {
  return ndjsonExec({}, 0);
}

interface MockSprites {
  server: Server;
  baseUrl: string;
  live: Set<string>;
  listCalls: number;
  deletes: string[];
  listFail: boolean;
  deleteFail: boolean;
  delete404: boolean;
}

async function startMockSprites(): Promise<MockSprites> {
  const mock: MockSprites = {
    server: null as unknown as Server,
    baseUrl: "",
    live: new Set<string>(),
    listCalls: 0,
    deletes: [],
    listFail: false,
    deleteFail: false,
    delete404: false,
  };
  mock.server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url!, "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v1/sprites") {
        const name = (JSON.parse(body) as { name: string }).name;
        mock.live.add(name);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: "spr_test", name, status: "running", backend: "sprites_2" }));
      } else if (req.method === "GET" && url.pathname === "/v1/sprites") {
        mock.listCalls += 1;
        if (mock.listFail) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: "list boom" }));
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            sprites: [...mock.live].map((name) => ({ id: "spr_test", name, status: "running" })),
            org: { name: "test-org" },
          }),
        );
      } else if (req.method === "POST" && url.pathname.endsWith("/exec")) {
        res.setHeader("Content-Type", "application/x-ndjson");
        res.end(execExit0());
      } else if (req.method === "DELETE" && url.pathname.startsWith("/v1/sprites/")) {
        const name = decodeURIComponent(url.pathname.slice("/v1/sprites/".length));
        mock.deletes.push(name);
        if (mock.delete404) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "sprite not found" }));
          return;
        }
        if (mock.deleteFail) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: "delete boom" }));
          return;
        }
        mock.live.delete(name);
        res.statusCode = 204;
        res.end();
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
      }
    });
  });
  await new Promise<void>((r) => mock.server.listen(0, "127.0.0.1", r));
  const port = (mock.server.address() as { port: number }).port;
  mock.baseUrl = `http://127.0.0.1:${port}`;
  return mock;
}

function makeDaemon(
  dataDir: string,
  mock: MockSprites,
  opts: {
    graceMs?: number;
    intervalMs?: number;
    enabled?: boolean;
    zombieStaleMs?: number;
    now?: () => number;
    onDeadSessionSettled?: (s: DeadSessionSettlement) => void | Promise<void>;
    tenantId?: string;
  } = {},
): Daemon {
  return new Daemon({
    dataDir,
    tenantId: opts.tenantId ?? "sean",
    localProviderEnabled: false,
    sprites: { token: "test-token", baseUrl: mock.baseUrl },
    spriteReaper: {
      intervalMs: opts.intervalMs ?? 60_000,
      graceMs: opts.graceMs ?? 600_000,
      enabled: opts.enabled,
      zombieStaleMs: opts.zombieStaleMs,
      now: opts.now,
    },
    onDeadSessionSettled: opts.onDeadSessionSettled,
  });
}

function nameFor(tenantId: string, sessionId: string, purpose?: "verify"): string {
  return spriteNameFor({
    tenant_id: tenantId,
    session_id: sessionId,
    environment: "default",
    project: "x",
    ...(purpose ? { purpose } : {}),
  });
}

/** Insert a minimal live entry carrying `ref` (simulates a session becoming live). */
function insertFakeLive(daemon: Daemon, tenantId: string, sessionId: string, ref: string): void {
  (daemon as any).live.set(tenantId, sessionId, {
    tenantId,
    provider: { name: "sprites" },
    providerSession: { provider_ref: ref, channel: {} },
    agent: {},
    kind: "run",
    environment: "default",
  });
}

function removeFakeLive(daemon: Daemon, tenantId: string, sessionId: string): void {
  (daemon as any).live.delete(tenantId, sessionId);
}

async function withMockAndDir<T>(
  fn: (ctx: { mock: MockSprites; dataDir: string }) => Promise<T>,
): Promise<T> {
  const mock = await startMockSprites();
  const dataDir = mkdtempSync(join(tmpdir(), "cac-sprite-reaper-"));
  try {
    return await fn({ mock, dataDir });
  } finally {
    mock.server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test("simulated crash orphan is reaped after grace by a second daemon on the same dataDir", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    let nowMs = 1_700_000_000_000;
    const settlements: DeadSessionSettlement[] = [];
    const d1 = makeDaemon(dataDir, mock, { graceMs: 1_000, now: () => nowMs });
    let d2: Daemon | null = null;
    try {
      const created = await d1.createSession({
        provider: "sprites",
        principal: ownerBreakglassPrincipal("sean"),
      });
      const orphanName = d1.store.listSessionProviderRefs("sprites")[0].provider_ref;
      assert.match(orphanName, /^cac-sean-[a-f0-9]{16}-[a-f0-9]{16}$/);
      assert.ok(mock.live.has(orphanName));
      // Crash: shutdown without stop destroys nothing on Sprites.
      await d1.shutdown();

      d2 = makeDaemon(dataDir, mock, {
        graceMs: 1_000,
        now: () => nowMs,
        onDeadSessionSettled: (s) => {
          settlements.push(s);
        },
      });
      // Fresh boot: first observation only registers the candidate.
      let r = await d2.reconcileSpritesOnce();
      assert.equal(r.reaped, 0);
      assert.equal(r.candidates, 1);
      assert.ok(mock.live.has(orphanName));

      nowMs += 999; // grace - epsilon: still no reap
      r = await d2.reconcileSpritesOnce();
      assert.equal(r.reaped, 0);
      assert.ok(mock.live.has(orphanName));

      nowMs += 1; // exactly grace
      const stderrLines: string[] = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      (process.stderr as any).write = (chunk: unknown) => {
        stderrLines.push(String(chunk));
        return true;
      };
      try {
        r = await d2.reconcileSpritesOnce();
      } finally {
        (process.stderr as any).write = origWrite;
      }
      assert.equal(r.reaped, 1);
      assert.equal(r.candidates, 0);
      assert.equal(mock.live.has(orphanName), false);
      assert.ok(
        stderrLines.some(
          (l) =>
            l ===
            `[cac] sprite reconciler: reaped orphaned sprite ${orphanName} (tenant sean, session ${created.session_id})\n`,
        ),
        `exact per-reap log line, got: ${JSON.stringify(stderrLines)}`,
      );
      assert.deepEqual(settlements, [
        {
          tenantId: "sean",
          sessionId: created.session_id,
          providerRef: orphanName,
          reason: "registered-dead-session",
          reapedAt: new Date(nowMs).toISOString(),
        },
      ]);

      // Idempotent second tick.
      r = await d2.reconcileSpritesOnce();
      assert.equal(r.reaped, 0);
      assert.equal(settlements.length, 1);
    } finally {
      if (d2) await d2.shutdown();
    }
  });
});

test("pure orphan (no registry row) is reaped after grace with a null session settlement", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    let nowMs = 1_700_000_000_000;
    const settlements: DeadSessionSettlement[] = [];
    const name = nameFor("sean", "11111111-2222-4333-8444-555566667777");
    mock.live.add(name);
    const daemon = makeDaemon(dataDir, mock, {
      graceMs: 1_000,
      now: () => nowMs,
      onDeadSessionSettled: (s) => {
        settlements.push(s);
      },
    });
    try {
      let r = await daemon.reconcileSpritesOnce();
      assert.deepEqual(r, { reaped: 0, candidates: 1, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
      nowMs += 1_000;
      r = await daemon.reconcileSpritesOnce();
      assert.deepEqual(r, { reaped: 1, candidates: 0, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
      assert.equal(mock.live.has(name), false);
      assert.deepEqual(settlements, [
        {
          tenantId: "sean",
          sessionId: null,
          providerRef: name,
          reason: "orphaned-sprite",
          reapedAt: new Date(nowMs).toISOString(),
        },
      ]);
    } finally {
      await daemon.shutdown();
    }
  });
});

test("live run and setup sessions are untouched even at grace 0", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    const daemon = makeDaemon(dataDir, mock, { graceMs: 0, now: () => 1_700_000_000_000 });
    try {
      const principal = ownerBreakglassPrincipal("sean");
      await daemon.createSession({ provider: "sprites", principal });
      await daemon.startSetupSession({ environment: "live-env", provider: "sprites", principal });
      const refs = daemon.store.listSessionProviderRefs("sprites").map((r) => r.provider_ref);
      assert.equal(refs.length, 2, "one run + one setup sprite registered");
      for (let i = 0; i < 3; i++) {
        const r = await daemon.reconcileSpritesOnce();
        assert.equal(r.reaped, 0);
        for (const ref of refs) assert.ok(mock.live.has(ref), `${ref} survives tick ${i}`);
      }
      assert.deepEqual(mock.deletes, []);
    } finally {
      await daemon.shutdown();
    }
  });
});

test("a sprite that becomes live during grace is protected and its candidate is cleared", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    let nowMs = 1_700_000_000_000;
    const name = nameFor("sean", "22222222-3333-4444-8555-666677778888");
    mock.live.add(name);
    const daemon = makeDaemon(dataDir, mock, { graceMs: 1_000, now: () => nowMs });
    try {
      let r = await daemon.reconcileSpritesOnce();
      assert.deepEqual(r, { reaped: 0, candidates: 1, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
      nowMs += 1_000; // grace expired, but the session is now live
      insertFakeLive(daemon, "sean", "became-live-sid", name);
      r = await daemon.reconcileSpritesOnce();
      assert.deepEqual(r, { reaped: 0, candidates: 0, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
      assert.ok(mock.live.has(name));
      // Candidate was cleared: after losing liveness it needs a full new grace.
      removeFakeLive(daemon, "sean", "became-live-sid");
      r = await daemon.reconcileSpritesOnce();
      assert.deepEqual(r, { reaped: 0, candidates: 1, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
      nowMs += 999;
      r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 0);
      nowMs += 1;
      r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 1);
      assert.equal(mock.live.has(name), false);
    } finally {
      await daemon.shutdown();
    }
  });
});

test("grace boundary with DELETE failure: candidate retained, no hook until a successful retry", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    let nowMs = 1_700_000_000_000;
    const settlements: DeadSessionSettlement[] = [];
    const name = nameFor("sean", "33333333-4444-4555-8666-777788889999");
    mock.live.add(name);
    const daemon = makeDaemon(dataDir, mock, {
      graceMs: 1_000,
      now: () => nowMs,
      onDeadSessionSettled: (s) => {
        settlements.push(s);
      },
    });
    try {
      await daemon.reconcileSpritesOnce();
      nowMs += 999;
      let r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 0, "no reap before grace");
      nowMs += 1; // boundary
      mock.deleteFail = true;
      r = await daemon.reconcileSpritesOnce();
      assert.deepEqual(r, { reaped: 0, candidates: 1, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 }, "failed DELETE retains the candidate");
      assert.ok(mock.live.has(name));
      assert.equal(settlements.length, 0, "hook not fired on failure");
      mock.deleteFail = false;
      r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 1, "next tick retries and succeeds");
      assert.equal(settlements.length, 1);
      assert.equal(settlements[0].providerRef, name);
    } finally {
      await daemon.shutdown();
    }
  });
});

test("DELETE 404 is already-gone: candidate dropped, logged, no hook", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    const settlements: DeadSessionSettlement[] = [];
    const name = nameFor("sean", "44444444-5555-4666-8777-88889999aaaa");
    mock.live.add(name);
    const daemon = makeDaemon(dataDir, mock, {
      graceMs: 0,
      now: () => 1_700_000_000_000,
      onDeadSessionSettled: (s) => {
        settlements.push(s);
      },
    });
    try {
      mock.delete404 = true;
      let r = await daemon.reconcileSpritesOnce();
      assert.deepEqual(r, { reaped: 0, candidates: 0, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
      assert.equal(settlements.length, 0, "no hook on already-gone");
      assert.ok(mock.live.has(name), "mock still lists it; a later tick re-observes it");
      mock.delete404 = false;
      r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 1);
      assert.equal(settlements.length, 1);
    } finally {
      await daemon.shutdown();
    }
  });
});

test("never-ours sprites are untouched: foreign, unknown-tenant segment, and verify-scheme names", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    const settlements: DeadSessionSettlement[] = [];
    const foreign = "other-app-x";
    const unknownTenant = nameFor("mallory-unknown-tenant", "55555555-6666-4777-8888-9999aaaabbbb");
    const verifyNew = nameFor("sean", "66666666-7777-4888-8999-aaaabbbbcccc", "verify");
    const verifyLegacy = "cac-sean-verify-1111222233334444";
    for (const n of [foreign, unknownTenant, verifyNew, verifyLegacy]) mock.live.add(n);
    const daemon = makeDaemon(dataDir, mock, {
      graceMs: 0,
      now: () => 1_700_000_000_000,
      onDeadSessionSettled: (s) => {
        settlements.push(s);
      },
    });
    try {
      for (let i = 0; i < 2; i++) {
        const r = await daemon.reconcileSpritesOnce();
        assert.deepEqual(r, { reaped: 0, candidates: 0, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
      }
      for (const n of [foreign, unknownTenant, verifyNew, verifyLegacy]) {
        assert.ok(mock.live.has(n), `${n} untouched`);
      }
      assert.deepEqual(mock.deletes, []);
      assert.equal(settlements.length, 0);
    } finally {
      await daemon.shutdown();
    }
  });
});

test("legacy Sean sprite: protected while live, reaped when the registered session is dead", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    let nowMs = 1_700_000_000_000;
    const settlements: DeadSessionSettlement[] = [];
    const legacy = "cac-sean-1111222233334444";
    mock.live.add(legacy);
    const daemon = makeDaemon(dataDir, mock, {
      graceMs: 1_000,
      now: () => nowMs,
      onDeadSessionSettled: (s) => {
        settlements.push(s);
      },
    });
    try {
      daemon.store.registerSession({
        tenant_id: "sean",
        session_id: "legacy-sid-1",
        environment: "default",
        project: "x",
        provider: "sprites",
        provider_ref: legacy,
        workdir: "$HOME/cac-workspace",
        kind: "run",
      });
      insertFakeLive(daemon, "sean", "legacy-sid-1", legacy);
      let r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 0, "legacy sprite protected while live (ref identity)");
      nowMs += 10_000;
      r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 0);
      assert.ok(mock.live.has(legacy));
      removeFakeLive(daemon, "sean", "legacy-sid-1");
      r = await daemon.reconcileSpritesOnce();
      assert.deepEqual(r, { reaped: 0, candidates: 1, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
      nowMs += 1_000;
      r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 1);
      assert.equal(mock.live.has(legacy), false);
      assert.deepEqual(settlements, [
        {
          tenantId: "sean",
          sessionId: "legacy-sid-1",
          providerRef: legacy,
          reason: "registered-dead-session",
          reapedAt: new Date(nowMs).toISOString(),
        },
      ]);
    } finally {
      await daemon.shutdown();
    }
  });
});

test("legacy pure orphan with no registry row is attributed by segment and reaped", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    const settlements: DeadSessionSettlement[] = [];
    const legacy = "cac-sean-2222333344445555";
    mock.live.add(legacy);
    const daemon = makeDaemon(dataDir, mock, {
      graceMs: 0,
      now: () => 1_700_000_000_000,
      onDeadSessionSettled: (s) => {
        settlements.push(s);
      },
    });
    try {
      const r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 1);
      assert.equal(mock.live.has(legacy), false);
      assert.equal(settlements.length, 1);
      assert.equal(settlements[0].tenantId, "sean");
      assert.equal(settlements[0].sessionId, null);
      assert.equal(settlements[0].reason, "orphaned-sprite");
    } finally {
      await daemon.shutdown();
    }
  });
});

test("cross-tenant negative: colliding-prefix pair — dead A reaped, live B intact, exactly one settlement for A", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    let nowMs = 1_700_000_000_000;
    const A = "abcdefghijklmnopA";
    const B = "abcdefghijklmnopB";
    const settlements: DeadSessionSettlement[] = [];
    const d1 = makeDaemon(dataDir, mock, { graceMs: 1_000, now: () => nowMs });
    let d2: Daemon | null = null;
    try {
      const createdA = await d1.createSession({
        provider: "sprites",
        principal: ownerBreakglassPrincipal(A),
      });
      const nameA = d1.store.listSessionProviderRefs("sprites")[0].provider_ref;
      await d1.shutdown(); // A dies with the daemon; its sprite survives.

      d2 = makeDaemon(dataDir, mock, {
        graceMs: 1_000,
        now: () => nowMs,
        onDeadSessionSettled: (s) => {
          settlements.push(s);
        },
      });
      const createdB = await d2.createSession({
        provider: "sprites",
        principal: ownerBreakglassPrincipal(B),
      });
      const nameB = d2.store
        .listSessionProviderRefs("sprites")
        .find((r) => r.session_id === createdB.session_id)!.provider_ref;
      assert.notEqual(nameA, nameB, "new segments keep the colliding-prefix pair apart");

      let r = await d2.reconcileSpritesOnce();
      assert.deepEqual(r, { reaped: 0, candidates: 1, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 }, "only dead A is a candidate; live B is protected");
      nowMs += 1_000;
      r = await d2.reconcileSpritesOnce();
      assert.equal(r.reaped, 1);
      assert.equal(mock.live.has(nameA), false, "A's sprite reaped");
      assert.ok(mock.live.has(nameB), "B's live sprite intact");
      assert.deepEqual(mock.deletes, [nameA]);
      assert.equal(settlements.length, 1, "exactly one settlement");
      assert.equal(settlements[0].tenantId, A);
      assert.equal(settlements[0].sessionId, createdA.session_id);
      assert.equal(settlements[0].reason, "registered-dead-session");
      assert.ok(
        settlements.every((s) => s.tenantId !== B && s.sessionId !== createdB.session_id),
        "no settlement ever carries B's ids",
      );
    } finally {
      if (d2) await d2.shutdown();
    }
  });
});

test("a throwing settlement hook never blocks a reap or later ticks", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    let calls = 0;
    const daemon = makeDaemon(dataDir, mock, {
      graceMs: 0,
      now: () => 1_700_000_000_000,
      onDeadSessionSettled: () => {
        calls += 1;
        throw new Error("hook boom");
      },
    });
    try {
      const n1 = nameFor("sean", "77777777-8888-4999-8aaa-bbbbccccdddd");
      const n2 = nameFor("sean", "88888888-9999-4aaa-8bbb-ccccddddeeee");
      mock.live.add(n1);
      let r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 1, "reap completes despite the throwing hook");
      assert.equal(mock.live.has(n1), false);
      mock.live.add(n2);
      r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 1, "later ticks still work");
      assert.equal(mock.live.has(n2), false);
      assert.equal(calls, 2);
    } finally {
      await daemon.shutdown();
    }
  });
});

test("list failure tick deletes nothing and the next tick recovers", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    let nowMs = 1_700_000_000_000;
    const name = nameFor("sean", "99999999-aaaa-4bbb-8ccc-ddddeeeeffff");
    mock.live.add(name);
    const daemon = makeDaemon(dataDir, mock, { graceMs: 1_000, now: () => nowMs });
    try {
      mock.listFail = true;
      let r = await daemon.reconcileSpritesOnce();
      assert.deepEqual(r, { reaped: 0, candidates: 0, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
      assert.ok(mock.live.has(name));
      assert.deepEqual(mock.deletes, []);
      mock.listFail = false;
      r = await daemon.reconcileSpritesOnce();
      assert.deepEqual(r, { reaped: 0, candidates: 1, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 }, "recovery tick registers the candidate");
      nowMs += 1_000;
      r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 1);
      assert.equal(mock.live.has(name), false);
    } finally {
      await daemon.shutdown();
    }
  });
});

test("interval wiring reaps without direct calls, and shutdown stops the timer cleanly", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    const name = nameFor("sean", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeffff1111");
    mock.live.add(name);
    const daemon = makeDaemon(dataDir, mock, { graceMs: 0, intervalMs: 10 });
    try {
      daemon.start();
      const deadline = Date.now() + 5_000;
      while (mock.live.has(name) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(mock.live.has(name), false, "interval tick reaped the orphan");
      assert.deepEqual(mock.deletes, [name]);
      await daemon.shutdown();
      const listCallsAtShutdown = mock.listCalls;
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(mock.listCalls, listCallsAtShutdown, "no ticks after shutdown");
    } finally {
      await daemon.shutdown().catch(() => undefined);
    }
  });
});

test("disabled reaper makes zero list calls and leaves sprites untouched", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    const name = nameFor("sean", "bbbbbbbb-cccc-4ddd-8eee-ffff11112222");
    mock.live.add(name);
    const daemon = makeDaemon(dataDir, mock, { graceMs: 0, intervalMs: 10, enabled: false });
    try {
      daemon.start();
      await daemon.waitForBootSweep();
      mock.listCalls = 0; // exclude the boot sweep's own listing
      const r = await daemon.reconcileSpritesOnce();
      assert.deepEqual(r, { reaped: 0, candidates: 0, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
      assert.equal(mock.listCalls, 0, "direct tick made no list call");
      await new Promise((res) => setTimeout(res, 60));
      assert.equal(mock.listCalls, 0, "no interval ticks while disabled");
      assert.ok(mock.live.has(name));
      assert.deepEqual(mock.deletes, []);
    } finally {
      await daemon.shutdown();
    }
  });
});

test("legacy session sprite for a -verify tenant is reaped when dead", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    const settlements: DeadSessionSettlement[] = [];
    const name = "cac-acme-verify-1111222233334444";
    mock.live.add(name);
    const daemon = makeDaemon(dataDir, mock, {
      graceMs: 0,
      now: () => 1_700_000_000_000,
      tenantId: "acme-verify",
      onDeadSessionSettled: (s) => {
        settlements.push(s);
      },
    });
    try {
      const r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 1, "legacy -verify-tenant sprite is listed and reaped");
      assert.equal(mock.live.has(name), false);
      assert.equal(settlements.length, 1);
      assert.equal(settlements[0].tenantId, "acme-verify");
      assert.equal(settlements[0].sessionId, null);
      assert.equal(settlements[0].reason, "orphaned-sprite");
      assert.equal(settlements[0].providerRef, name);
    } finally {
      await daemon.shutdown();
    }
  });
});

test("ambiguous legacy name with an active publish verify ref is not reaped (live-set protection)", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    const settlements: DeadSessionSettlement[] = [];
    // Ambiguous: legacy session sprite for tenant `acme-verify` AND legacy
    // verify sprite for tenant `acme`. The active publish's verify ref is
    // in the live set, so the reconciler must not reap it.
    const name = "cac-acme-verify-2222333344445555";
    mock.live.add(name);
    const daemon = makeDaemon(dataDir, mock, {
      graceMs: 0,
      now: () => 1_700_000_000_000,
      tenantId: "acme-verify",
      onDeadSessionSettled: (s) => {
        settlements.push(s);
      },
    });
    try {
      (daemon as any).publishingEnvs.set("acme-verify", "ambig-env", {
        tenantId: "acme-verify",
        environment: "ambig-env",
        setupSessionId: "setup-sid",
        verifySessionId: "verify-sid",
        verifyProviderRef: name,
        abortController: new AbortController(),
      });
      let r = await daemon.reconcileSpritesOnce();
      assert.deepEqual(r, { reaped: 0, candidates: 0, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 }, "live verify ref is protected");
      assert.ok(mock.live.has(name));
      assert.deepEqual(mock.deletes, []);
      assert.equal(settlements.length, 0);
      // Once the publish ends, the same name is an ordinary dead orphan.
      (daemon as any).publishingEnvs.delete("acme-verify", "ambig-env");
      r = await daemon.reconcileSpritesOnce();
      assert.equal(r.reaped, 1);
      assert.equal(mock.live.has(name), false);
      assert.equal(settlements.length, 1);
    } finally {
      await daemon.shutdown();
    }
  });
});

test("overlap guard: concurrent ticks share one in-flight run", { timeout: 30_000 }, async () => {
  await withMockAndDir(async ({ mock, dataDir }) => {
    const name = nameFor("sean", "cccccccc-dddd-4eee-8fff-111122223333");
    mock.live.add(name);
    const daemon = makeDaemon(dataDir, mock, { graceMs: 0, now: () => 1_700_000_000_000 });
    try {
      const [r1, r2] = await Promise.all([daemon.reconcileSpritesOnce(), daemon.reconcileSpritesOnce()]);
      assert.equal(r1.reaped, 1);
      assert.deepEqual(r2, r1);
      assert.deepEqual(mock.deletes, [name], "exactly one DELETE");
    } finally {
      await daemon.shutdown();
    }
  });
});

test("ENC-1005 status ring: a reap is recorded newest-first with last run retained", { timeout: 30_000 }, async () => {
  const { SpriteReconciler } = await import("../src/sprite-reconciler.js");
  const sessionId = "dddddddd-eeee-4fff-8000-111122223333";
  const name = nameFor("tenant-a", sessionId);
  const fixedNow = 1_700_000_000_000;
  const destroyed: string[] = [];
  const reconciler = new SpriteReconciler({
    store: {
      listSessionProviderRefs: () => [],
      listTenants: () => ["tenant-a"],
    },
    provider: () => ({
      listSessionVms: async () => [{ provider_ref: name }],
      destroyByRef: async (ref: string) => {
        destroyed.push(ref);
      },
    }),
    providerName: "sprites",
    ownerTenantId: "owner-tenant",
    liveRefs: () => new Set<string>(),
    liveTenants: () => [],
    now: () => fixedNow,
    graceMs: 0,
    enabled: true,
  });

  assert.deepEqual(reconciler.getStatus(), {
    last_run_at: null,
    last_reaped: 0,
    inflight: false,
    candidates: 0,
    recent_reaps: [],
    zombie_sessions_reaped: 0,
    recent_zombie_reaps: [],
  });

  const result = await reconciler.reconcileOnce();
  assert.equal(result.reaped, 1);
  assert.deepEqual(destroyed, [name]);

  const status = reconciler.getStatus();
  assert.equal(status.last_run_at, new Date(fixedNow).toISOString());
  assert.equal(status.last_reaped, 1);
  assert.equal(status.inflight, false);
  assert.equal(status.candidates, 0);
  assert.deepEqual(status.recent_reaps, [
    { name, tenant_id: "tenant-a", session_id: null, reaped_at: new Date(fixedNow).toISOString() },
  ]);
  assert.equal(status.zombie_sessions_reaped, 0);
  assert.deepEqual(status.recent_zombie_reaps, []);
});

test("checkpoint-scheme sprite is never a reconciler reap candidate (ENC-1080)", { timeout: 30_000 }, async () => {
  const { SpriteReconciler } = await import("../src/sprite-reconciler.js");
  const ckptName = spriteNameFor({
    tenant_id: "tenant-a",
    session_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    environment: "default",
    project: "x",
    purpose: "checkpoint",
  });
  const destroyed: string[] = [];
  const reconciler = new SpriteReconciler({
    store: {
      listSessionProviderRefs: () => [],
      listTenants: () => ["tenant-a"],
    },
    provider: () => ({
      // Even a listing that hands the reconciler a checkpoint name
      // directly (bypassing the provider-side parser filter) must
      // never make it a reap candidate: attribution parses it as a
      // non-session name and skips it.
      listSessionVms: async () => [{ provider_ref: ckptName }, { provider_ref: "cac-sean-ckpt-1111222233334444" }],
      destroyByRef: async (ref: string) => {
        destroyed.push(ref);
      },
    }),
    providerName: "sprites",
    ownerTenantId: "owner-tenant",
    liveRefs: () => new Set<string>(),
    liveTenants: () => [],
    now: () => 1_700_000_000_000,
    graceMs: 0,
    enabled: true,
  });
  const result = await reconciler.reconcileOnce();
  assert.equal(result.reaped, 0);
  assert.deepEqual(destroyed, [], "checkpoint source sprite is never reaped by the session reconciler");
});

test("checkpoint sweep aborts on referenced-set error and deletes nothing (ENC-1080)", { timeout: 30_000 }, async () => {
  const { sweepOrphanedCheckpointSources } = await import("../src/sprite-reconciler.js");
  const destroyed: string[] = [];
  let listed = 0;
  const result = await sweepOrphanedCheckpointSources({
    providerName: "sprites",
    listCheckpointVms: async () => { listed += 1; return [{ provider_ref: "cac-a-1111222233334444-ckpt" }]; },
    destroyByRef: async (ref: string) => { destroyed.push(ref); },
    referencedSourceRefs: () => { throw new Error("fold boom"); },
    publishActive: () => false,
  });
  assert.deepEqual(result, { reapedCheckpointSources: 0 });
  assert.deepEqual(destroyed, [], "incomplete reference set deletes nothing");
  assert.equal(listed, 0, "listing never starts after a reference build failure");
});

test("checkpoint sweep aborts remaining deletions when a publish becomes active (ENC-1080)", { timeout: 30_000 }, async () => {
  const { sweepOrphanedCheckpointSources } = await import("../src/sprite-reconciler.js");
  const destroyed: string[] = [];
  let publishActive = false;
  const result = await sweepOrphanedCheckpointSources({
    providerName: "sprites",
    listCheckpointVms: async () => [
      { provider_ref: "cac-a-1111222233334444-ckpt" },
      { provider_ref: "cac-a-2222333344445555-ckpt" },
      { provider_ref: "cac-a-3333444455556666-ckpt" },
    ],
    destroyByRef: async (ref: string) => { destroyed.push(ref); publishActive = true; },
    referencedSourceRefs: () => new Set<string>(),
    publishActive: () => publishActive,
  });
  assert.equal(result.reapedCheckpointSources, 1);
  assert.deepEqual(destroyed, ["cac-a-1111222233334444-ckpt"], "remaining deletions aborted after publish became active");
});

test("checkpoint sweep rechecks references before each deletion (ENC-1080)", { timeout: 30_000 }, async () => {
  const { sweepOrphanedCheckpointSources } = await import("../src/sprite-reconciler.js");
  const destroyed: string[] = [];
  let referenced = new Set<string>();
  const result = await sweepOrphanedCheckpointSources({
    providerName: "sprites",
    listCheckpointVms: async () => [
      { provider_ref: "cac-a-1111222233334444-ckpt" },
      { provider_ref: "cac-a-2222333344445555-ckpt" },
    ],
    destroyByRef: async (ref: string) => {
      destroyed.push(ref);
      referenced = new Set(["cac-a-2222333344445555-ckpt"]);
    },
    referencedSourceRefs: () => referenced,
    publishActive: () => false,
  });
  assert.equal(result.reapedCheckpointSources, 1);
  assert.deepEqual(destroyed, ["cac-a-1111222233334444-ckpt"], "newly referenced source is kept");
});

test("ENC-999 zombie sweep: reaped candidate records count, ring entry, and exact log line", { timeout: 30_000 }, async () => {
  const { SpriteReconciler } = await import("../src/sprite-reconciler.js");
  const fixedNow = 1_700_000_000_000;
  const ageMs = 49 * 60 * 60 * 1000;
  const reapCalls: Array<[string, string, number]> = [];
  const reconciler = new SpriteReconciler({
    store: {
      listSessionProviderRefs: () => [],
      listTenants: () => ["tenant-a"],
    },
    provider: () => ({
      listSessionVms: async () => [],
      destroyByRef: async () => {},
    }),
    providerName: "sprites",
    ownerTenantId: "owner-tenant",
    liveRefs: () => new Set<string>(),
    liveTenants: () => [],
    now: () => fixedNow,
    graceMs: 0,
    enabled: true,
    listZombieCandidates: (nowMs) => {
      assert.equal(nowMs, fixedNow);
      return [{ tenantId: "tenant-a", sessionId: "zombie-1", ageMs }];
    },
    reapZombie: async (tenantId, sessionId, nowMs) => {
      reapCalls.push([tenantId, sessionId, nowMs]);
      return { destroyedRef: "cac-zombie-1", ageMs };
    },
  });
  assert.equal(reconciler.zombieEnabled, true);

  const stderrLines: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as any).write = (chunk: unknown) => {
    stderrLines.push(String(chunk));
    return true;
  };
  let result;
  try {
    result = await reconciler.reconcileOnce();
  } finally {
    (process.stderr as any).write = origWrite;
  }
  assert.deepEqual(result, { reaped: 0, candidates: 0, zombieReaped: 1, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
  assert.deepEqual(reapCalls, [["tenant-a", "zombie-1", fixedNow]]);
  assert.ok(
    stderrLines.some(
      (l) =>
        l ===
        "[cac] sprite reconciler: reaped zombie session zombie-1 (tenant tenant-a, age 49h, sprite cac-zombie-1)\n",
    ),
    `exact zombie reap log line, got: ${JSON.stringify(stderrLines)}`,
  );
  const status = reconciler.getStatus();
  assert.equal(status.zombie_sessions_reaped, 1);
  assert.deepEqual(status.recent_zombie_reaps, [
    {
      tenant_id: "tenant-a",
      session_id: "zombie-1",
      sprite_name: "cac-zombie-1",
      age_ms: ageMs,
      reaped_at: new Date(fixedNow).toISOString(),
    },
  ]);
});

test("ENC-999 zombie sweep: a null core result skips the candidate uncounted", { timeout: 30_000 }, async () => {
  const { SpriteReconciler } = await import("../src/sprite-reconciler.js");
  const reconciler = new SpriteReconciler({
    store: {
      listSessionProviderRefs: () => [],
      listTenants: () => ["tenant-a"],
    },
    provider: () => null,
    providerName: "sprites",
    ownerTenantId: "owner-tenant",
    liveRefs: () => new Set<string>(),
    liveTenants: () => [],
    now: () => 1_700_000_000_000,
    graceMs: 0,
    enabled: true,
    listZombieCandidates: () => [{ tenantId: "tenant-a", sessionId: "race-skip", ageMs: 1000 }],
    reapZombie: async () => null,
  });
  const result = await reconciler.reconcileOnce();
  assert.deepEqual(result, { reaped: 0, candidates: 0, zombieReaped: 0, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
  const status = reconciler.getStatus();
  assert.equal(status.zombie_sessions_reaped, 0);
  assert.deepEqual(status.recent_zombie_reaps, []);
});

test("ENC-999 zombie sweep: one candidate failure is logged and later candidates still reap", { timeout: 30_000 }, async () => {
  const { SpriteReconciler } = await import("../src/sprite-reconciler.js");
  const reconciler = new SpriteReconciler({
    store: {
      listSessionProviderRefs: () => [],
      listTenants: () => ["tenant-a"],
    },
    provider: () => null,
    providerName: "sprites",
    ownerTenantId: "owner-tenant",
    liveRefs: () => new Set<string>(),
    liveTenants: () => [],
    now: () => 1_700_000_000_000,
    graceMs: 0,
    enabled: true,
    listZombieCandidates: () => [
      { tenantId: "tenant-a", sessionId: "bad-zombie", ageMs: 1000 },
      { tenantId: "tenant-a", sessionId: "good-zombie", ageMs: 2000 },
    ],
    reapZombie: async (tenantId, sessionId) => {
      if (sessionId === "bad-zombie") throw new Error("destroy boom");
      return { destroyedRef: null, ageMs: 2000 };
    },
  });

  const stderrLines: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as any).write = (chunk: unknown) => {
    stderrLines.push(String(chunk));
    return true;
  };
  let result;
  try {
    result = await reconciler.reconcileOnce();
  } finally {
    (process.stderr as any).write = origWrite;
  }
  assert.deepEqual(result, { reaped: 0, candidates: 0, zombieReaped: 1, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
  assert.ok(
    stderrLines.some(
      (l) =>
        l ===
        "[cac] sprite reconciler: zombie reap failed for session bad-zombie (tenant tenant-a): destroy boom\n",
    ),
    `exact zombie failure log line, got: ${JSON.stringify(stderrLines)}`,
  );
  assert.ok(
    stderrLines.some(
      (l) =>
        l ===
        "[cac] sprite reconciler: reaped zombie session good-zombie (tenant tenant-a, age 0h, sprite none)\n",
    ),
    `second candidate still reaped, got: ${JSON.stringify(stderrLines)}`,
  );
  const status = reconciler.getStatus();
  assert.equal(status.zombie_sessions_reaped, 1);
  assert.equal(status.recent_zombie_reaps[0].session_id, "good-zombie");
  assert.equal(status.recent_zombie_reaps[0].sprite_name, null);
});

test("ENC-999 zombie sweep runs when the Sprites provider is unavailable", { timeout: 30_000 }, async () => {
  const { SpriteReconciler } = await import("../src/sprite-reconciler.js");
  const reapedIds: string[] = [];
  const reconciler = new SpriteReconciler({
    store: {
      listSessionProviderRefs: () => [],
      listTenants: () => ["tenant-a"],
    },
    provider: () => null,
    providerName: "sprites",
    ownerTenantId: "owner-tenant",
    liveRefs: () => new Set<string>(),
    liveTenants: () => [],
    now: () => 1_700_000_000_000,
    graceMs: 0,
    enabled: true,
    listZombieCandidates: () => [{ tenantId: "tenant-a", sessionId: "no-provider-zombie", ageMs: 5000 }],
    reapZombie: async (tenantId, sessionId) => {
      reapedIds.push(sessionId);
      return { destroyedRef: "cac-x", ageMs: 5000 };
    },
  });
  const result = await reconciler.reconcileOnce();
  assert.deepEqual(result, { reaped: 0, candidates: 0, zombieReaped: 1, idleStopped: 0, idleDeferred: 0, checkpointsExpired: 0 });
  assert.deepEqual(reapedIds, ["no-provider-zombie"]);
  assert.equal(reconciler.getStatus().zombie_sessions_reaped, 1);
});

void test("CAC-95 orphan destroy sweeps artifacts first; a hook failure keeps the sprite for the next tick", { timeout: 30_000 }, async () => {
  const { SpriteReconciler } = await import("../src/sprite-reconciler.js");
  const order: string[] = [];
  let hookFails = true;
  const reconciler = new SpriteReconciler({
    store: {
      listSessionProviderRefs: () => [
        { tenant_id: "tenant-a", session_id: "sess-1", provider_ref: "cac-orphan-1" },
      ],
      listTenants: () => ["tenant-a"],
    },
    provider: () => ({
      listSessionVms: () => Promise.resolve([{ provider_ref: "cac-orphan-1", label: "cac-orphan-1" }]),
      destroyByRef: (ref: string) => {
        order.push(`destroy:${ref}`);
        return Promise.resolve();
      },
    }),
    providerName: "sprites",
    ownerTenantId: "owner-tenant",
    liveRefs: () => new Set<string>(),
    liveTenants: () => [],
    now: () => 1_700_000_000_000,
    graceMs: 0,
    enabled: true,
    captureArtifacts: (tenantId, sessionId, providerRef) => {
      order.push(`capture:${tenantId}/${sessionId}/${providerRef}`);
      return hookFails ? Promise.reject(new Error("guest unreachable")) : Promise.resolve();
    },
  });

  const blocked = await reconciler.reconcileOnce();
  assert.equal(blocked.reaped, 0, "hook failure reaps nothing");
  assert.deepEqual(order, ["capture:tenant-a/sess-1/cac-orphan-1"], "no destroy while the sweep fails");

  hookFails = false;
  const swept = await reconciler.reconcileOnce();
  assert.equal(swept.reaped, 1);
  assert.deepEqual(
    order,
    [
      "capture:tenant-a/sess-1/cac-orphan-1",
      "capture:tenant-a/sess-1/cac-orphan-1",
      "destroy:cac-orphan-1",
    ],
    "the retry sweeps before the destroy",
  );
});
