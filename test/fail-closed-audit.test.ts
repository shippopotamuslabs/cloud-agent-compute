// ENC-813: fail-closed proof for every tenant spend path.
// Create, setup, publish-verify, and exec each deny when the ledger is
// absent or down, the pool is empty, or entitlement is unavailable.
// Owner break-glass stays open. A lost heartbeat hold stops the VM.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { EntitlementGate, type EntitlementResult } from "../src/entitlement.js";
import { ownerBreakglassPrincipal, tenantPrincipal, type Principal } from "../src/principal.js";
import { UsageLedgerError, UsageLedgerGate } from "../src/usage-ledger.js";
import { McpServer } from "../src/mcp.js";
import {
  cleanupTestHarness,
  makeTestHarness,
} from "./helpers/dashboard-harness.js";
import { ControllableLedger } from "./helpers/usage-ledger.js";

const TENANT: Principal = tenantPrincipal("tenant-a");
const SCRIPT = "#!/bin/bash\necho ready\n";

function entitledGate(answer: EntitlementResult | (() => EntitlementResult) = "entitled"): EntitlementGate {
  return new EntitlementGate({
    client: { check: () => Promise.resolve(typeof answer === "function" ? answer() : answer) },
    cacheTtlMs: 1,
  });
}

async function withDaemon(
  opts: {
    ledger?: UsageLedgerGate;
    entitlement?: EntitlementGate;
  },
  fn: (daemon: Daemon) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "cac-813-"));
  const daemon = new Daemon({
    dataDir: dir,
    tenantId: "owner-t",
    entitlementGate: opts.entitlement ?? entitledGate(),
    ...(opts.ledger ? { usageLedgerGate: opts.ledger } : {}),
    bootstrapTimeoutMs: 10_000,
    bootstrapPollIntervalMs: 25,
  });
  daemon.start();
  try {
    await fn(daemon);
  } finally {
    await daemon.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function approveAndReadyPublish(daemon: Daemon, principal: Principal, name: string): Promise<string> {
  const setup = await daemon.startSetupSession({ environment: name, principal });
  const scripted = await daemon.setEnvScript(setup.session_id, SCRIPT, principal);
  await daemon.requestEnvApproval(setup.session_id, principal);
  await daemon.appendEnvDecision(
    name,
    "approved",
    { script_revision: scripted.script_revision, script_sha256: scripted.script_sha256 },
    principal,
  );
  return setup.session_id;
}

async function waitForPublishFailure(daemon: Daemon, principal: Principal, name: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const state = daemon.store.foldEnvironmentState(principal.tenantId, name);
    if (state && state.status !== "publishing") {
      return state.last_publish_error?.message ?? state.status;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`publish of ${name} stayed in publishing`);
}

void test("unconfigured ledger denies tenant create and setup; break-glass still creates", { timeout: 60_000 }, async () => {
  await withDaemon({}, async (daemon) => {
    await assert.rejects(daemon.createSession({ principal: TENANT }), /usage ledger is unreachable/);
    await assert.rejects(daemon.startSetupSession({ environment: "audit-env", principal: TENANT }), /usage ledger is unreachable/);
    const owner = ownerBreakglassPrincipal(daemon.tenantId);
    const created = await daemon.createSession({ principal: owner, project: "bg" });
    assert.ok(created.session_id);
    await daemon.stopSession(created.session_id, owner);
  });
});

void test("ledger down denies tenant create, setup, and publish before provider spend", { timeout: 60_000 }, async () => {
  const ledgerClient = new ControllableLedger();
  ledgerClient.failWith = new UsageLedgerError("unavailable", null);
  const gate = new UsageLedgerGate({ client: ledgerClient });
  await withDaemon({ ledger: gate }, async (daemon) => {
    await assert.rejects(daemon.createSession({ principal: TENANT }), /usage ledger is unreachable/);
    await assert.rejects(daemon.startSetupSession({ environment: "down-env", principal: TENANT }), /usage ledger is unreachable/);
    assert.equal(daemon.listSessions(TENANT).length, 0);

    ledgerClient.failWith = null;
    const setupId = await approveAndReadyPublish(daemon, TENANT, "down-pub");
    ledgerClient.failWith = new UsageLedgerError("unavailable", null);
    await daemon.publishEnvironment(setupId, TENANT);
    assert.match(await waitForPublishFailure(daemon, TENANT, "down-pub"), /usage ledger is unreachable/);
    await daemon.stopSession(setupId, TENANT);
  });
});

void test("empty pool denies tenant create, setup, and publish", { timeout: 60_000 }, async () => {
  const ledgerClient = new ControllableLedger();
  const gate = new UsageLedgerGate({ client: ledgerClient });
  await withDaemon({ ledger: gate }, async (daemon) => {
    const setupId = await approveAndReadyPublish(daemon, TENANT, "empty-pub");
    ledgerClient.failWith = new UsageLedgerError("allowance_exhausted", 402);
    await assert.rejects(daemon.createSession({ principal: TENANT }), /shared usage pool is empty/);
    await assert.rejects(daemon.startSetupSession({ environment: "empty-env", principal: TENANT }), /shared usage pool is empty/);
    await daemon.publishEnvironment(setupId, TENANT);
    assert.match(await waitForPublishFailure(daemon, TENANT, "empty-pub"), /shared usage pool is empty/);
    await daemon.stopSession(setupId, TENANT);
  });
});

void test("entitlement down denies tenant create, setup, publish, and exec", { timeout: 60_000 }, async () => {
  let answer: EntitlementResult = "entitled";
  const ledgerClient = new ControllableLedger();
  const gate = new UsageLedgerGate({ client: ledgerClient });
  await withDaemon({ ledger: gate, entitlement: entitledGate(() => answer) }, async (daemon) => {
    const created = await daemon.createSession({ principal: TENANT, project: "live" });
    answer = "unavailable";
    await new Promise((r) => setTimeout(r, 5));
    await assert.rejects(daemon.createSession({ principal: TENANT }), /entitlement check unavailable/);
    await assert.rejects(daemon.startSetupSession({ environment: "ent-env", principal: TENANT }), /entitlement check unavailable/);
    await assert.rejects(daemon.withLiveAgent(created.session_id, TENANT), /entitlement check unavailable/);
    answer = "entitled";
    await new Promise((r) => setTimeout(r, 5));
    const setupId = await approveAndReadyPublish(daemon, TENANT, "ent-pub");
    answer = "unavailable";
    await new Promise((r) => setTimeout(r, 5));
    await assert.rejects(daemon.publishEnvironment(setupId, TENANT), /entitlement check unavailable/);
    answer = "entitled";
    await daemon.stopSession(created.session_id, TENANT);
    await daemon.stopSession(setupId, TENANT);
  });
});

void test("lost heartbeat hold stops the tenant session and denies further exec", { timeout: 60_000 }, async () => {
  const ledgerClient = new ControllableLedger();
  ledgerClient.shortExpiry = true;
  ledgerClient.failReserveAfter = 1;
  const gate = new UsageLedgerGate({ client: ledgerClient, holdTtlMs: 40 });
  await withDaemon({ ledger: gate }, async (daemon) => {
    const created = await daemon.createSession({ principal: TENANT, project: "hb" });
    await new Promise((r) => setTimeout(r, 35));
    await assert.rejects(daemon.withLiveAgent(created.session_id, TENANT), /shared usage pool is empty/);
    assert.equal(daemon.getState(created.session_id, TENANT)?.status, "stopped");
  });
});

void test("lifetime-cap sweep stops the live tenant session", { timeout: 60_000 }, async () => {
  const ledgerClient = new ControllableLedger();
  const gate = new UsageLedgerGate({ client: ledgerClient, maxLifetimeMs: 30 });
  await withDaemon({ ledger: gate }, async (daemon) => {
    const created = await daemon.createSession({ principal: TENANT, project: "life" });
    await new Promise((r) => setTimeout(r, 40));
    const swept = await daemon.sweepUsageLedger();
    assert.deepEqual(swept.settled, [created.session_id]);
    const state = daemon.getState(created.session_id, TENANT);
    assert.equal(state?.status, "stopped");
  });
});

void test("lifetime-cap sweep stops the VM even when settle fails", { timeout: 60_000 }, async () => {
  const ledgerClient = new ControllableLedger();
  const gate = new UsageLedgerGate({ client: ledgerClient, maxLifetimeMs: 30 });
  await withDaemon({ ledger: gate }, async (daemon) => {
    const created = await daemon.createSession({ principal: TENANT, project: "life-down" });
    await new Promise((r) => setTimeout(r, 40));
    ledgerClient.failWith = new UsageLedgerError("unavailable", null);
    await daemon.sweepUsageLedger();
    assert.equal(daemon.getState(created.session_id, TENANT)?.status, "stopped");
    assert.ok(gate.getHold(created.session_id), "failed settle keeps the hold for retry");
  });
});

void test("expired hold with ledger down stops the session instead of exec", { timeout: 60_000 }, async () => {
  const ledgerClient = new ControllableLedger();
  ledgerClient.shortExpiry = true;
  const gate = new UsageLedgerGate({ client: ledgerClient, holdTtlMs: 40 });
  await withDaemon({ ledger: gate }, async (daemon) => {
    const created = await daemon.createSession({ principal: TENANT, project: "exp" });
    await new Promise((r) => setTimeout(r, 50));
    ledgerClient.failWith = new UsageLedgerError("unavailable", null);
    await assert.rejects(daemon.withLiveAgent(created.session_id, TENANT), /shared usage pool is empty/);
    assert.equal(daemon.getState(created.session_id, TENANT)?.status, "stopped");
  });
});

void test("complete and waiting deny after the hold is lost", { timeout: 60_000 }, async () => {
  const ledgerClient = new ControllableLedger();
  ledgerClient.shortExpiry = true;
  ledgerClient.failReserveAfter = 1;
  const gate = new UsageLedgerGate({ client: ledgerClient, holdTtlMs: 40 });
  await withDaemon({ ledger: gate }, async (daemon) => {
    const created = await daemon.createSession({ principal: TENANT, project: "done" });
    await new Promise((r) => setTimeout(r, 35));
    await assert.rejects(daemon.completeSession(created.session_id, TENANT, "done"), /shared usage pool is empty/);
    assert.equal(daemon.getState(created.session_id, TENANT)?.status, "stopped");
  });
});

void test("revoked MCP token cannot exec a live tenant session", { timeout: 60_000 }, async () => {
  const h = await makeTestHarness({ dataDirPrefix: "cac-813-tok-", mcpToken: "legacy-mcp" });
  try {
    const minted = h.daemon.createMcpToken(TENANT, "audit");
    const mcp = new McpServer(h.daemon);
    const created = await mcp.callTool("session.create", { project: "tok" }, TENANT);
    const parsed = JSON.parse(String((created.content as { text: string }[])[0].text)) as { session_id: string };
    const sid = parsed.session_id;
    const tokenId = minted.id;
    assert.equal(h.daemon.revokeMcpToken(TENANT, tokenId), true);
    assert.equal(h.daemon.resolveMcpTokenPrincipal(minted.token), null);

    const res = await fetch(h.base + "/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${minted.token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "session.exec", arguments: { session_id: sid, command: "true" } },
      }),
    });
    assert.equal(res.status, 401);
    await h.daemon.stopSession(sid, TENANT);
  } finally {
    await cleanupTestHarness(h);
  }
});
