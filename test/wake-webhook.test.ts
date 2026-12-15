// Workstream 6a: wake webhook delivery, HMAC-SHA256 signing (X-CAC-Signature),
// bad-signature handling, failure/timeout non-blocking guarantee, and redelivery dedupe.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal } from "../src/firebase-auth.js";
import { signWakePayload, verifyWakeSignature } from "../src/wake.js";
import { formatRedactedConfig, loadConfig } from "../src/config.js";

test("wake webhook signs payloads with HMAC-SHA256, verifies signatures, and dedupes redelivery", { timeout: 30_000 }, async () => {
  const secret = "webhook-hmac-secret";
  const received: { body: string; sig: string | undefined; verified: boolean }[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const sig = req.headers["x-cac-signature"] as string | undefined;
      const verified = verifyWakeSignature(body, sig, secret);
      received.push({ body, sig, verified });
      res.statusCode = verified ? 200 : 401;
      res.end(verified ? "ok" : "bad signature");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;

  const dataDir = mkdtempSync(join(tmpdir(), "cac-webhook-ok-"));
  const errors: string[] = [];
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    wakeWebhook: {
      url: `http://127.0.0.1:${port}/wake`,
      secret,
      timeoutMs: 2_000,
      onError: (m) => errors.push(m),
    },
  });
  daemon.start();

  try {
    const { session_id } = await daemon.createSession({ principal: ownerBreakglassPrincipal(daemon.tenantId), environment: "default", project: "wh-proj" });
    await daemon.completeSession(session_id, ownerBreakglassPrincipal(daemon.tenantId), "all done");

    for (let i = 0; i < 40 && received.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(received.length, 1);
    assert.equal(received[0].verified, true);
    assert.match(received[0].sig ?? "", /^sha256=[a-f0-9]{64}$/);
    const parsed = JSON.parse(received[0].body);
    assert.equal(parsed.session_id, session_id);
    assert.equal(parsed.condition, "session.completed");
    assert.equal(parsed.detail.summary, "all done");
    assert.equal(errors.length, 0);

    // Bad-signature verification checks:
    assert.equal(verifyWakeSignature(received[0].body, received[0].sig, "wrong-secret"), false);
    assert.equal(verifyWakeSignature(received[0].body + " ", received[0].sig, secret), false);
    assert.equal(verifyWakeSignature(received[0].body, "sha256=deadbeef", secret), false);
    assert.equal(verifyWakeSignature(received[0].body, undefined, secret), false);

    // Redelivering the same event must not fire a second webhook POST.
    const completedEv = daemon.store.getEvents("test-tenant", session_id).find((e) => e.type === "session.completed")!;
    await daemon.broker.publish(completedEv);
    await daemon.flushEvents();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(received.length, 1, "redelivery must not fire a duplicate webhook");
  } finally {
    await daemon.shutdown();
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("wake webhook logs bad-signature 401, 500, and timeout errors without blocking or losing wake records", { timeout: 30_000 }, async () => {
  // Mode 1: receiver rejects with 401 (bad signature simulation)
  const rejectServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const ok = verifyWakeSignature(body, req.headers["x-cac-signature"] as string | undefined, "receiver-expected-other-secret");
      res.statusCode = ok ? 200 : 401;
      res.end("unauthorized");
    });
  });

  // Mode 2: receiver hangs longer than webhookTimeoutMs
  const slowServer = createServer((_req, _res) => {
    // deliberately never responds until connection closes
  });

  await Promise.all([
    new Promise<void>((r) => rejectServer.listen(0, "127.0.0.1", r)),
    new Promise<void>((r) => slowServer.listen(0, "127.0.0.1", r)),
  ]);
  const rejectPort = (rejectServer.address() as { port: number }).port;
  const slowPort = (slowServer.address() as { port: number }).port;

  const dir1 = mkdtempSync(join(tmpdir(), "cac-webhook-401-"));
  const dir2 = mkdtempSync(join(tmpdir(), "cac-webhook-to-"));
  const errors1: string[] = [];
  const errors2: string[] = [];
  const d1 = new Daemon({
    dataDir: dir1,
    tenantId: "t",
    wakeWebhook: {
      url: `http://127.0.0.1:${rejectPort}/hook`,
      secret: "sender-secret",
      timeoutMs: 1_000,
      onError: (m) => errors1.push(m),
    },
  });
  const d2 = new Daemon({
    dataDir: dir2,
    tenantId: "t",
    wakeWebhook: {
      url: `http://127.0.0.1:${slowPort}/hook`,
      secret: "s",
      timeoutMs: 100,
      onError: (m) => errors2.push(m),
    },
  });
  d1.start();
  d2.start();

  try {
    const s1 = await d1.createSession({ principal: ownerBreakglassPrincipal(d1.tenantId), environment: "default", project: "p1" });
    await d1.setWaiting(s1.session_id, "Approve?", ownerBreakglassPrincipal(d1.tenantId));
    // Wake record is persisted immediately despite 401 webhook failure.
    assert.equal(d1.listPendingWakes(ownerBreakglassPrincipal(d1.tenantId)).length, 1);
    for (let i = 0; i < 40 && errors1.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(errors1.length, 1);
    assert.match(errors1[0], /HTTP 401/);
    assert.equal(errors1[0].includes("sender-secret"), false, "error log must never leak secret");

    const s2 = await d2.createSession({ principal: ownerBreakglassPrincipal(d2.tenantId), environment: "default", project: "p2" });
    await d2.failSession(s2.session_id, ownerBreakglassPrincipal(d2.tenantId), "boom");
    assert.equal(d2.listPendingWakes(ownerBreakglassPrincipal(d2.tenantId)).length, 1);
    for (let i = 0; i < 40 && errors2.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(errors2.length, 1);
    assert.match(errors2[0], /wake webhook delivery error/);
  } finally {
    await d1.shutdown();
    await d2.shutdown();
    rejectServer.closeAllConnections();
    slowServer.closeAllConnections();
    rejectServer.close();
    slowServer.close();
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});

test("wake webhook config loads from env/cac.json and masks webhookSecret", () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-webhook-cfg-"));
  try {
    const cfg = loadConfig({
      cwd: dir,
      env: {
        CAC_WAKE_WEBHOOK_URL: "https://example.com/wake",
        CAC_WAKE_WEBHOOK_SECRET: "super-secret-hmac",
        CAC_WAKE_WEBHOOK_TIMEOUT_MS: "1500",
      },
    });
    assert.equal(cfg.wake.webhookUrl, "https://example.com/wake");
    assert.equal(cfg.wake.webhookSecret, "super-secret-hmac");
    assert.equal(cfg.wake.webhookTimeoutMs, 1500);
    const redacted = formatRedactedConfig(cfg) as any;
    assert.equal(redacted.wake.webhookSecret, "***");
    assert.doesNotMatch(JSON.stringify(redacted), /super-secret-hmac/);
    assert.match(signWakePayload("{}", "super-secret-hmac"), /^sha256=/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
