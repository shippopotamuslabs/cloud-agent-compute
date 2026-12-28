import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal } from "../src/principal.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { hashPassword } from "../src/password.js";
import { spriteNameFor } from "../src/providers/sprites.js";
import { curatedDescription } from "../src/curated-envs.js";

function parseTool(result: any): any {
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}

test("dashboard management API: session stop, reconcile, archive/unarchive, events, and wake token isolation", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-mgmt-sess-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const pass = "dash-mgmt-password";
    const wakeToken = "wake-only-token";
    dash = await startDashboard(daemon, {
      passwordHash: await hashPassword(pass),
      wakeToken,
      port: 0,
      brokerLabel: "local",
      version: "0.9.9-test",
    });
    const base = `http://127.0.0.1:${dash.port}`;
    const authed = { authorization: `Bearer ${pass}`, "content-type": "application/json" };
    const wakeAuthed = { authorization: `Bearer ${wakeToken}`, "content-type": "application/json" };

    // 1. Live session -> stop via dashboard -> archive -> unarchive
    const s1 = await daemon.createSession({ principal: ownerBreakglassPrincipal(daemon.tenantId), environment: "default", project: "alpha" });
    const agent1 = daemon.agentFor(s1.session_id, ownerBreakglassPrincipal(daemon.tenantId));
    agent1.setTodos([
      { text: "step 1", status: "done" },
      { text: "step 2", status: "in_progress" },
    ]);
    await agent1.flushEvents();
    await daemon.flushEvents();

    // Enriched list + detail + events
    const list1 = (await (await fetch(`${base}/api/sessions`, { headers: authed })).json()) as any[];
    assert.equal(list1.length, 1);
    assert.equal(list1[0].live, true);
    assert.equal(list1[0].archived, false);
    assert.deepEqual(list1[0].todo_progress, { done: 1, total: 2 });

    const detail1 = (await (await fetch(`${base}/api/sessions/${s1.session_id}`, { headers: authed })).json());
    assert.equal(detail1.live, true);

    const eventsRes = await fetch(`${base}/api/sessions/${s1.session_id}/events`, { headers: authed });
    assert.equal(eventsRes.status, 200);
    const eventsBody = (await eventsRes.json());
    assert.equal(eventsBody.session_id, s1.session_id);
    assert.ok(eventsBody.events.length >= 2);

    // Wake token is rejected on management and event endpoints
    for (const [method, path] of [
      ["GET", `/api/sessions/${s1.session_id}/events`],
      ["POST", `/api/sessions/${s1.session_id}/stop`],
      ["POST", `/api/sessions/${s1.session_id}/reap`],
      ["POST", `/api/sessions/${s1.session_id}/archive`],
      ["POST", `/api/sessions/${s1.session_id}/unarchive`],
      ["POST", "/api/environments/default/archive"],
      ["POST", "/api/environments/default/publish"],
    ] as const) {
      const r = await fetch(base + path, { method, headers: wakeAuthed, body: method === "POST" ? "{}" : undefined });
      assert.equal(r.status, 401, `wake token must not unlock ${method} ${path}`);
      await r.text();
    }

    // Cannot archive a live running session
    const archiveLive = await fetch(`${base}/api/sessions/${s1.session_id}/archive`, {
      method: "POST",
      headers: authed,
    });
    assert.equal(archiveLive.status, 409);
    await archiveLive.text();

    // Stop live session via dashboard
    const stopRes = await fetch(`${base}/api/sessions/${s1.session_id}/stop`, {
      method: "POST",
      headers: authed,
    });
    assert.equal(stopRes.status, 200);
    const stopBody = (await stopRes.json());
    assert.equal(stopBody.ok, true);
    assert.equal(stopBody.was_live, true);
    assert.equal(stopBody.status, "stopped");
    assert.equal(daemon.isSessionLive(s1.session_id, ownerBreakglassPrincipal(daemon.tenantId)), false);

    // Stopping again returns 409
    const stopAgain = await fetch(`${base}/api/sessions/${s1.session_id}/stop`, {
      method: "POST",
      headers: authed,
    });
    assert.equal(stopAgain.status, 409);
    await stopAgain.text();

    // Archive preserves last_activity_at
    const beforeArchive = daemon.getState(s1.session_id, ownerBreakglassPrincipal(daemon.tenantId))!;
    const archRes = await fetch(`${base}/api/sessions/${s1.session_id}/archive`, {
      method: "POST",
      headers: authed,
    });
    assert.equal(archRes.status, 201);
    const afterArchive = daemon.getState(s1.session_id, ownerBreakglassPrincipal(daemon.tenantId))!;
    assert.equal(afterArchive.archived, true);
    assert.ok(afterArchive.archived_at);
    assert.equal(afterArchive.last_activity_at, beforeArchive.last_activity_at);

    // Double archive -> 409
    const archAgain = await fetch(`${base}/api/sessions/${s1.session_id}/archive`, {
      method: "POST",
      headers: authed,
    });
    assert.equal(archAgain.status, 409);
    await archAgain.text();

    // Unarchive restores archived=false and preserves last_activity_at
    const unarchRes = await fetch(`${base}/api/sessions/${s1.session_id}/unarchive`, {
      method: "POST",
      headers: authed,
    });
    assert.equal(unarchRes.status, 201);
    const afterUnarch = daemon.getState(s1.session_id, ownerBreakglassPrincipal(daemon.tenantId))!;
    assert.equal(afterUnarch.archived, false);
    assert.equal(afterUnarch.archived_at, null);
    assert.equal(afterUnarch.last_activity_at, beforeArchive.last_activity_at);

    // 2. Non-live active session (e.g., orphaned after daemon restart) can be reconciled via /stop
    daemon.store.registerSession({
      tenant_id: "test-tenant",
      session_id: "stale-orphaned-sess",
      environment: "default",
      project: "orphan-proj",
      provider: "local",
      provider_ref: "/tmp/nonexistent",
      workdir: "/tmp/nonexistent",
      kind: "run",
    });
    daemon.store.appendEvent({
      tenant_id: "test-tenant",
      session_id: "stale-orphaned-sess",
      seq: 1,
      type: "session.created",
      ts: new Date().toISOString(),
      payload: { environment: "default", project: "orphan-proj", provider: "local" },
    });
    const reconcileRes = await fetch(`${base}/api/sessions/stale-orphaned-sess/stop`, {
      method: "POST",
      headers: authed,
    });
    assert.equal(reconcileRes.status, 200);
    const recBody = (await reconcileRes.json());
    assert.equal(recBody.was_live, false);
    assert.equal(recBody.status, "stopped");
    assert.equal(daemon.getState("stale-orphaned-sess", ownerBreakglassPrincipal(daemon.tenantId))?.status, "stopped");

    // Unknown session -> 404
    const missingStop = await fetch(`${base}/api/sessions/does-not-exist/stop`, { method: "POST", headers: authed });
    assert.equal(missingStop.status, 404);
    await missingStop.text();

    // Enriched /api/system includes version, broker, providers, counts, wakes
    const sysRes = await fetch(`${base}/api/system`, { headers: authed });
    assert.equal(sysRes.status, 200);
    const sys = (await sysRes.json());
    assert.equal(sys.version, "0.9.9-test");
    assert.equal(sys.broker, "local");
    assert.equal(sys.dlq_count, 0);
    assert.ok(Array.isArray(sys.providers) && sys.providers.some((p: any) => p.name === "local"));
    assert.equal(sys.counts.sessions_total, 2);
    assert.equal(sys.counts.sessions_live, 0);
    assert.ok(sys.wakes && typeof sys.wakes.total === "number" && Array.isArray(sys.wakes.recent));
    // ENC-1004 enrichments: sprite quota, webhook status, storage budget.
    assert.equal(sys.sprites_quota.limit, 3);
    assert.equal(typeof sys.sprites_quota.in_use, "number");
    assert.ok(Array.isArray(sys.sprites_quota.holders));
    for (const holder of sys.sprites_quota.holders) {
      assert.equal(typeof holder.name, "string");
      assert.ok(holder.session_id === null || typeof holder.session_id === "string");
    }
    assert.deepEqual(sys.webhook, { configured: false });
    assert.equal(sys.storage.tenant_event_budget_bytes, null);
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard management API: environment publish, archive/unarchive, and createSession guard", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-mgmt-env-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: "env-mgmt-tok", port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const authed = { authorization: "Bearer env-mgmt-tok", "content-type": "application/json" };

    const setup = parseTool(await mcp.callTool("env.setup_start", { environment: "mgmt-env" }));
    const sid = setup.session_id as string;
    const script = "#!/bin/bash\necho ready\n";
    const setRes = parseTool(await mcp.callTool("env.set_script", { session_id: sid, script }));
    await mcp.callTool("env.request_approval", { session_id: sid });

    // Cannot publish before approval -> 409
    const pubBeforeApprove = await fetch(`${base}/api/environments/mgmt-env/publish`, {
      method: "POST",
      headers: authed,
      body: JSON.stringify({ script_revision: setRes.script_revision, script_sha256: setRes.script_sha256 }),
    });
    assert.equal(pubBeforeApprove.status, 409);
    await pubBeforeApprove.text();

    // Approve
    const appRes = await fetch(`${base}/api/environments/mgmt-env/approve`, {
      method: "POST",
      headers: authed,
      body: JSON.stringify({ script_revision: setRes.script_revision, script_sha256: setRes.script_sha256 }),
    });
    assert.equal(appRes.status, 201);
    await appRes.text();

    // Missing revision/sha -> 400
    const badPub = await fetch(`${base}/api/environments/mgmt-env/publish`, {
      method: "POST",
      headers: authed,
      body: JSON.stringify({}),
    });
    assert.equal(badPub.status, 400);
    await badPub.text();

    // Stale hash -> 409
    const stalePub = await fetch(`${base}/api/environments/mgmt-env/publish`, {
      method: "POST",
      headers: authed,
      body: JSON.stringify({ script_revision: setRes.script_revision, script_sha256: "f".repeat(64) }),
    });
    assert.equal(stalePub.status, 409);
    await stalePub.text();

    // Valid publish -> 202, completes asynchronously to published
    const okPub = await fetch(`${base}/api/environments/mgmt-env/publish`, {
      method: "POST",
      headers: authed,
      body: JSON.stringify({ script_revision: setRes.script_revision, script_sha256: setRes.script_sha256 }),
    });
    assert.equal(okPub.status, 202);
    const okPubBody = (await okPub.json());
    assert.equal(okPubBody.status, "publishing");

    for (let i = 0; i < 200; i++) {
      const st = daemon.getEnvironmentState("mgmt-env", ownerBreakglassPrincipal(daemon.tenantId))!;
      if (st.status === "published") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(daemon.getEnvironmentState("mgmt-env", ownerBreakglassPrincipal(daemon.tenantId))?.status, "published");

    // Cannot archive while setup session is still live -> 409
    const archLive = await fetch(`${base}/api/environments/mgmt-env/archive`, { method: "POST", headers: authed });
    assert.equal(archLive.status, 409);
    await archLive.text();

    // Stop setup session, then archive environment
    await mcp.callTool("session.stop", { session_id: sid });

    // Default environment cannot be archived -> 400
    const archDefault = await fetch(`${base}/api/environments/default/archive`, { method: "POST", headers: authed });
    assert.equal(archDefault.status, 400);
    await archDefault.text();

    const archEnv = await fetch(`${base}/api/environments/mgmt-env/archive`, { method: "POST", headers: authed });
    assert.equal(archEnv.status, 201);
    assert.equal(daemon.getEnvironmentState("mgmt-env", ownerBreakglassPrincipal(daemon.tenantId))?.archived, true);

    // Enriched /api/environments/:name includes session_count, live_session_count, setup_session_live
    const envDetail = (await (await fetch(`${base}/api/environments/mgmt-env`, { headers: authed })).json());
    assert.equal(envDetail.archived, true);
    assert.equal(envDetail.session_count, 1);
    assert.equal(envDetail.live_session_count, 0);
    assert.equal(envDetail.setup_session_live, false);

    // createSession refuses archived environment
    await assert.rejects(
      () => daemon.createSession({ principal: ownerBreakglassPrincipal(daemon.tenantId), environment: "mgmt-env", project: "blocked" }),
      /archived/,
    );

    // Unarchive restores usability
    const unarchEnv = await fetch(`${base}/api/environments/mgmt-env/unarchive`, { method: "POST", headers: authed });
    assert.equal(unarchEnv.status, 201);
    assert.equal(daemon.getEnvironmentState("mgmt-env", ownerBreakglassPrincipal(daemon.tenantId))?.archived, false);

    // Route HTML shell serves /environments/:name
    const htmlRes = await fetch(`${base}/environments/mgmt-env`, { headers: authed });
    assert.equal(htmlRes.status, 200);
    await htmlRes.text();
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard environment enrichment derives curated_default from the ENC-806 slug allowlist (ENC-1003)", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-mgmt-curated-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: "env-curated-tok", port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const authed = { authorization: "Bearer env-curated-tok", "content-type": "application/json" };

    // Operator-owned curated slug and an operator-private env, both own folds.
    parseTool(await mcp.callTool("env.setup_start", { environment: "python-documents-data" }));
    parseTool(await mcp.callTool("env.setup_start", { environment: "enclave" }));

    const list = (await (await fetch(`${base}/api/environments`, { headers: authed })).json()) as any[];
    const curated = list.find((e) => e.name === "python-documents-data");
    const own = list.find((e) => e.name === "enclave");
    assert.ok(curated, "operator-owned curated slug listed");
    assert.equal(curated.curated_default, true, "curated slug derives curated_default");
    assert.equal(curated.curated, false, "fold curated flag stays false for the owner");
    assert.equal(curated.display_name, "Python (documents & data)", "curated display name enriched");
    assert.equal(
      (curated as { description: string | null }).description,
      curatedDescription("python-documents-data"),
      "curated description enriched",
    );
    assert.ok(own, "operator-private env listed");
    assert.equal(own.curated_default, false, "operator-private env is never a curated default");
    assert.equal(own.display_name, null, "operator-private env keeps a null display name");
    assert.equal(
      (own as { description: string | null }).description,
      null,
      "operator-private env keeps a null description",
    );

    const detail = (await (await fetch(`${base}/api/environments/node-typescript`, { headers: authed })).json());
    // node-typescript was never set up here, so the detail route 404s; the
    // list assertion above is the enrichment contract.
    assert.equal(detail.error, "unknown environment");
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard reap: zombie reaped with sprite destroy, live/young/terminal/unknown rejected", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-reap-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const pass = "dash-reap-password";
    dash = await startDashboard(daemon, {
      passwordHash: await hashPassword(pass),
      port: 0,
      brokerLabel: "local",
      version: "0.9.9-test",
    });
    const base = `http://127.0.0.1:${dash.port}`;
    const authed = { authorization: `Bearer ${pass}`, "content-type": "application/json" };
    const owner = ownerBreakglassPrincipal(daemon.tenantId);

    const destroyed: string[] = [];
    let failDestroy = false;
    const local = (daemon as any).providers.get("local");
    local.destroyByRef = async (ref: string) => {
      if (failDestroy) throw new Error("destroy boom");
      destroyed.push(ref);
    };

    const registerStale = (sessionId: string, tsIso: string, providerRef: string) => {
      daemon.store.registerSession({
        tenant_id: "test-tenant",
        session_id: sessionId,
        environment: "default",
        project: "reap-proj",
        provider: "local",
        provider_ref: providerRef,
        workdir: "/tmp/nonexistent",
        kind: "run",
      });
      daemon.store.appendEvent({
        tenant_id: "test-tenant",
        session_id: sessionId,
        seq: 1,
        type: "session.created",
        ts: tsIso,
        payload: { environment: "default", project: "reap-proj", provider: "local" },
      });
    };
    const reap = (id: string) => fetch(`${base}/api/sessions/${id}/reap`, { method: "POST", headers: authed });
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

    // Live session: reap is a conflict, no destroy, no event appended.
    const live = await daemon.createSession({ principal: owner, environment: "default", project: "live-proj" });
    const liveEventsBefore = daemon.getSessionEvents(live.session_id, owner)!.length;
    const liveReap = await reap(live.session_id);
    assert.equal(liveReap.status, 409);
    await liveReap.text();
    assert.deepEqual(destroyed, [], "live session VM must not be destroyed by reap");
    assert.equal(daemon.getSessionEvents(live.session_id, owner)!.length, liveEventsBefore, "no event appended for live reap");
    assert.equal(daemon.isSessionLive(live.session_id, owner), true);

    // Young handle-less session: conflict, no event, no destroy.
    registerStale("young-orphan", new Date().toISOString(), "/tmp/young-ref");
    const youngReap = await reap("young-orphan");
    assert.equal(youngReap.status, 409);
    await youngReap.text();
    assert.equal(daemon.getSessionEvents("young-orphan", owner)!.length, 1);
    assert.deepEqual(destroyed, []);

    // Destroy failure: error propagates, nothing appended, still reappable.
    registerStale("flaky-zombie", twoDaysAgo, "/tmp/flaky-ref");
    failDestroy = true;
    const flakyReap = await reap("flaky-zombie");
    assert.equal(flakyReap.status, 400);
    const flakyBody = (await flakyReap.json());
    assert.match(flakyBody.error, /destroy boom/);
    assert.equal(daemon.getSessionEvents("flaky-zombie", owner)!.length, 1, "destroy failure appends nothing");
    assert.notEqual(daemon.getState("flaky-zombie", owner)?.status, "stopped");

    failDestroy = false;
    const flakyRetry = await reap("flaky-zombie");
    assert.equal(flakyRetry.status, 200);
    await flakyRetry.text();
    assert.deepEqual(destroyed, ["/tmp/flaky-ref"]);

    // Zombie: reaped, sprite destroyed first, terminal event appended, metering settled.
    destroyed.length = 0;
    registerStale("zombie-sess", twoDaysAgo, "/tmp/zombie-ref");
    const zombieReap = await reap("zombie-sess");
    assert.equal(zombieReap.status, 200);
    const zombieBody = (await zombieReap.json());
    assert.equal(zombieBody.ok, true);
    assert.equal(zombieBody.session_id, "zombie-sess");
    assert.equal(zombieBody.reaped, true);
    assert.equal(zombieBody.destroyed_sprite, true);
    assert.equal(zombieBody.status, "stopped");
    assert.deepEqual(destroyed, ["/tmp/zombie-ref"], "provider destroy ran for the zombie VM ref");
    const zombieEvents = daemon.getSessionEvents("zombie-sess", owner)!;
    const terminal = zombieEvents[zombieEvents.length - 1];
    assert.equal(terminal.type, "session.state_changed");
    assert.equal(terminal.payload.status, "stopped");
    assert.equal(terminal.payload.source, "reconciler");
    assert.equal(terminal.payload.reason, "reaped zombie session");
    assert.equal(daemon.getState("zombie-sess", owner)?.status, "stopped");
    const settled = daemon.store.listMeteringRecords("test-tenant").filter((r) => r.sessionId === "zombie-sess");
    assert.equal(settled.length, 1, "reap settles metering exactly once");
    assert.equal(settled[0]?.source, "reconcile");

    // Terminal session: reap again is a conflict with no further event.
    const againReap = await reap("zombie-sess");
    assert.equal(againReap.status, 409);
    await againReap.text();
    assert.equal(daemon.getSessionEvents("zombie-sess", owner)!.length, zombieEvents.length);

    // Unknown session: 404.
    const missingReap = await reap("does-not-exist");
    assert.equal(missingReap.status, 404);
    await missingReap.text();
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard reap: overlapping reaps join one capture/destroy/terminal event (ENC-999)", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-reap-conc-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  try {
    const owner = ownerBreakglassPrincipal(daemon.tenantId);
    const destroyed: string[] = [];
    const local = (daemon as any).providers.get("local");
    local.destroyByRef = async (ref: string) => {
      destroyed.push(ref);
      await new Promise((resolve) => setTimeout(resolve, 75));
    };
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    daemon.store.registerSession({
      tenant_id: "test-tenant",
      session_id: "conc-zombie",
      environment: "default",
      project: "reap-proj",
      provider: "local",
      provider_ref: "/tmp/conc-ref",
      workdir: "/tmp/nonexistent",
      kind: "run",
    });
    daemon.store.appendEvent({
      tenant_id: "test-tenant",
      session_id: "conc-zombie",
      seq: 1,
      type: "session.created",
      ts: twoDaysAgo,
      payload: { environment: "default", project: "reap-proj", provider: "local" },
    });

    const [first, second] = await Promise.all([
      daemon.reapSessionFromDashboard("conc-zombie", owner),
      daemon.reapSessionFromDashboard("conc-zombie", owner),
    ]);
    assert.equal(first.reaped, true, "first overlapping reap succeeds");
    assert.equal(second.reaped, true, "second overlapping reap joins the shared result");
    assert.deepEqual(destroyed, ["/tmp/conc-ref"], "destroy ran exactly once for two overlapping reaps");
    const events = daemon.getSessionEvents("conc-zombie", owner)!;
    const stopped = events.filter((e) => e.type === "session.state_changed" && e.payload.status === "stopped");
    assert.equal(stopped.length, 1, "exactly one terminal stopped event appended");
    assert.equal(events.filter((e) => e.type === "session.diff_captured").length, 0, "no duplicate diff capture events");
    const settled = daemon.store.listMeteringRecords("test-tenant").filter((r) => r.sessionId === "conc-zombie");
    assert.equal(settled.length, 1, "metering settled exactly once");

    // Sequential reap after settlement is a normal already-stopped conflict.
    await assert.rejects(() => daemon.reapSessionFromDashboard("conc-zombie", owner), /already stopped/);
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard reap: configured zombie threshold drives the conflict message and /api/system (ENC-999)", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-reap-threshold-"));
  const fortyEightHours = 48 * 60 * 60 * 1000;
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    spriteReaper: { zombieStaleMs: fortyEightHours },
  });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const pass = "dash-threshold-password";
    dash = await startDashboard(daemon, {
      passwordHash: await hashPassword(pass),
      port: 0,
      brokerLabel: "local",
      version: "0.9.9-test",
    });
    const authed = { authorization: `Bearer ${pass}` };
    const sysRes = await fetch(`http://127.0.0.1:${dash.port}/api/system`, { headers: authed });
    assert.equal(sysRes.status, 200);
    const sys = (await sysRes.json());
    assert.equal(sys.zombie_stale_ms, fortyEightHours, "system payload carries the configured threshold");

    const owner = ownerBreakglassPrincipal(daemon.tenantId);
    (daemon as any).providers.get("local").destroyByRef = async () => {};
    const registerStale = (sessionId: string, tsIso: string) => {
      daemon.store.registerSession({
        tenant_id: "test-tenant",
        session_id: sessionId,
        environment: "default",
        project: "reap-proj",
        provider: "local",
        provider_ref: `/tmp/${sessionId}-ref`,
        workdir: "/tmp/nonexistent",
        kind: "run",
      });
      daemon.store.appendEvent({
        tenant_id: "test-tenant",
        session_id: sessionId,
        seq: 1,
        type: "session.created",
        ts: tsIso,
        payload: { environment: "default", project: "reap-proj", provider: "local" },
      });
    };
    // 25h old: stale at the 24h default, young at the configured 48h.
    registerStale("young-at-48h", new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString());
    await assert.rejects(
      () => daemon.reapSessionFromDashboard("young-at-48h", owner),
      /not stale yet \(reapable after 2 days of inactivity\)/,
      "conflict message reflects the configured threshold, not a hardcoded day",
    );
    registerStale("old-at-48h", new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString());
    const reaped = await daemon.reapSessionFromDashboard("old-at-48h", owner);
    assert.equal(reaped.reaped, true, "session older than the configured threshold reaps");
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("ENC-999 reconciler sweep reaps a stale handle-less zombie and spares live and young sessions", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-zombie-sweep-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  try {
    // Settle the ENC-999 boot tick (empty store) so the sweep below is
    // a fresh tick, not a join of the boot run.
    await daemon.reconcileSpritesOnce();
    const owner = ownerBreakglassPrincipal(daemon.tenantId);
    const destroyed: string[] = [];
    const local = (daemon as any).providers.get("local");
    local.destroyByRef = async (ref: string) => {
      destroyed.push(ref);
    };
    const registerStale = (sessionId: string, tsIso: string, providerRef: string, kind: "run" | "setup" = "run") => {
      daemon.store.registerSession({
        tenant_id: "test-tenant",
        session_id: sessionId,
        environment: "default",
        project: "sweep-proj",
        provider: "local",
        provider_ref: providerRef,
        workdir: "/tmp/nonexistent",
        kind,
      });
      daemon.store.appendEvent({
        tenant_id: "test-tenant",
        session_id: sessionId,
        seq: 1,
        type: "session.created",
        ts: tsIso,
        payload: { environment: "default", project: "sweep-proj", provider: "local", kind },
      });
    };
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

    registerStale("sweep-zombie", twoDaysAgo, "/tmp/sweep-ref");
    registerStale("sweep-setup-zombie", twoDaysAgo, "/tmp/sweep-setup-ref", "setup");
    registerStale("sweep-live", twoDaysAgo, "/tmp/live-ref");
    (daemon as any).live.set("test-tenant", "sweep-live", {
      tenantId: "test-tenant",
      provider: { name: "local" },
      providerSession: { provider_ref: "/tmp/live-ref", channel: {} },
      agent: { close: async () => {} },
      kind: "run",
      environment: "default",
    });
    registerStale("sweep-young", new Date().toISOString(), "/tmp/young-ref");

    // The boot tick already ran at start() before seeding; this direct
    // tick is the periodic sweep under test.
    const r = await daemon.reconcileSpritesOnce();
    assert.equal(r.zombieReaped, 2, "run and setup zombies both reaped");
    assert.equal(r.reaped, 0, "no sprite-orphan reap on the local provider");
    assert.deepEqual([...destroyed].sort(), ["/tmp/sweep-ref", "/tmp/sweep-setup-ref"]);

    for (const [sessionId, ref] of [
      ["sweep-zombie", "/tmp/sweep-ref"],
      ["sweep-setup-zombie", "/tmp/sweep-setup-ref"],
    ] as const) {
      const events = daemon.getSessionEvents(sessionId, owner)!;
      const terminal = events[events.length - 1];
      assert.equal(terminal.type, "session.state_changed", `${sessionId} terminal event appended`);
      assert.equal(terminal.payload.status, "stopped");
      assert.equal(terminal.payload.source, "reconciler");
      assert.equal(terminal.payload.reason, "reaped zombie session");
      assert.equal(daemon.getState(sessionId, owner)?.status, "stopped");
      const settled = daemon.store.listMeteringRecords("test-tenant").filter((rec) => rec.sessionId === sessionId);
      assert.equal(settled.length, 1, `${sessionId} metering settled exactly once`);
      assert.equal(settled[0]?.source, "reconcile");
      assert.ok(ref, sessionId);
    }

    // (a) Stale but live: never touched however old.
    assert.equal(daemon.getSessionEvents("sweep-live", owner)!.length, 1, "live stale session gets no event");
    assert.equal(daemon.isSessionLive("sweep-live", owner), true);
    assert.equal(destroyed.includes("/tmp/live-ref"), false, "live sprite never destroyed");

    // (b) Handle-less but young: never touched however handle-less.
    assert.equal(daemon.getSessionEvents("sweep-young", owner)!.length, 1, "young session gets no event");
    assert.equal(daemon.getState("sweep-young", owner)?.status, "running");
    assert.equal(destroyed.includes("/tmp/young-ref"), false);

    const status = daemon.getReconcilerStatus();
    assert.equal(status.zombie_sessions_reaped, 2);
    assert.equal(status.recent_zombie_reaps.length, 2);
    assert.deepEqual(
      new Set(status.recent_zombie_reaps.map((e) => e.session_id)),
      new Set(["sweep-zombie", "sweep-setup-zombie"]),
    );
    const zombieEntry = status.recent_zombie_reaps.find((e) => e.session_id === "sweep-zombie")!;
    assert.equal(zombieEntry.tenant_id, "test-tenant");
    assert.equal(zombieEntry.sprite_name, "/tmp/sweep-ref");
    assert.ok(zombieEntry.age_ms > 24 * 60 * 60 * 1000, "age_ms recorded");
    assert.ok(Date.parse(zombieEntry.reaped_at) > Date.now() - 60_000, "reaped_at is the tick time");
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("ENC-999 custom zombieStaleMs reaps a session older than the custom threshold but younger than 24h", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-zombie-custom-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    spriteReaper: { zombieStaleMs: 60 * 60 * 1000 },
  });
  daemon.start();
  try {
    await daemon.reconcileSpritesOnce();
    const owner = ownerBreakglassPrincipal(daemon.tenantId);
    const destroyed: string[] = [];
    (daemon as any).providers.get("local").destroyByRef = async (ref: string) => {
      destroyed.push(ref);
    };
    daemon.store.registerSession({
      tenant_id: "test-tenant",
      session_id: "custom-zombie",
      environment: "default",
      project: "custom-proj",
      provider: "local",
      provider_ref: "/tmp/custom-ref",
      workdir: "/tmp/nonexistent",
      kind: "run",
    });
    daemon.store.appendEvent({
      tenant_id: "test-tenant",
      session_id: "custom-zombie",
      seq: 1,
      type: "session.created",
      ts: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      payload: { environment: "default", project: "custom-proj", provider: "local", kind: "run" },
    });
    const r = await daemon.reconcileSpritesOnce();
    assert.equal(r.zombieReaped, 1, "2h-old zombie reaps under a 1h custom threshold");
    assert.deepEqual(destroyed, ["/tmp/custom-ref"]);
    assert.equal(daemon.getState("custom-zombie", owner)?.status, "stopped");
    assert.equal(daemon.getReconcilerStatus().zombie_sessions_reaped, 1);
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard management API: /api/system enrichments carry sprite quota holders, webhook flag, and storage budget", { timeout: 60_000 }, async () => {
  const registeredSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const orphanSessionId = "ffffffff-1111-4222-8333-444444444444";
  const registeredName = spriteNameFor({
    tenant_id: "test-tenant",
    session_id: registeredSessionId,
    environment: "default",
    project: "quota",
  });
  const orphanName = spriteNameFor({
    tenant_id: "test-tenant",
    session_id: orphanSessionId,
    environment: "default",
    project: "quota",
  });
  const ckptName = spriteNameFor({
    tenant_id: "test-tenant",
    session_id: "99999999-8888-4777-8666-555555555555",
    environment: "default",
    project: "quota",
    purpose: "checkpoint",
  });
  let spriteListings = 0;
  const spritesServer: Server = createServer((req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/v1/sprites") {
      spriteListings += 1;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        sprites: [
          { id: "spr-a", name: registeredName },
          { id: "spr-b", name: orphanName },
          { id: "spr-c", name: "unrelated-sprite" },
          { id: "spr-d", name: ckptName },
        ],
        org: { name: "test-org" },
      }));
      return;
    }
    res.statusCode = 204;
    res.end();
  });
  await new Promise<void>((r) => spritesServer.listen(0, "127.0.0.1", r));
  const spritesPort = (spritesServer.address() as { port: number }).port;

  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-mgmt-quota-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    sprites: { token: "fake-sprites-token", baseUrl: `http://127.0.0.1:${spritesPort}` },
    wakeWebhook: { url: "https://hooks.example.invalid/wake?token=do-not-leak" },
    storage: { tenantEventBudgetBytes: 12345 },
  });
  daemon.start();
  // Let the boot sweep listings finish so the listing counter below
  // only measures quota polls.
  await daemon.waitForBootSweep();
  let dash: RunningDashboard | null = null;
  try {
    daemon.store.registerSession({
      tenant_id: "test-tenant",
      session_id: registeredSessionId,
      environment: "default",
      project: "quota",
      provider: "sprites",
      provider_ref: registeredName,
      workdir: "/tmp/quota-workdir",
    });
    dash = await startDashboard(daemon, { token: "quota-tok", port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const authed = { authorization: "Bearer quota-tok" };

    const listingsBeforePoll = spriteListings;
    const sysRes = await fetch(`${base}/api/system`, { headers: authed });
    assert.equal(sysRes.status, 200);
    assert.equal(spriteListings, listingsBeforePoll + 1, "one quota snapshot costs one Sprites listing (single-fetch partition)");
    const rawText = await sysRes.text();
    const sys = JSON.parse(rawText);
    assert.deepEqual(sys.sprites_quota, {
      limit: 3,
      in_use: 3,
      checkpoint_in_use: 1,
      holders: [
        { name: registeredName, session_id: registeredSessionId, kind: "session" },
        { name: orphanName, session_id: null, kind: "session" },
        { name: ckptName, session_id: null, kind: "checkpoint" },
      ],
    });
    assert.deepEqual(sys.webhook, { configured: true });
    assert.equal(rawText.includes("hooks.example.invalid"), false, "webhook URL never reaches the payload");
    assert.equal(rawText.includes("do-not-leak"), false, "webhook URL query never reaches the payload");
    assert.equal(sys.storage.tenant_event_budget_bytes, 12345);

    // The quota snapshot is cached: a second /api/system poll within
    // the TTL serves the same holders without relisting Sprites.
    const listingsAfterFirst = spriteListings;
    const sysRes2 = await fetch(`${base}/api/system`, { headers: authed });
    assert.equal(sysRes2.status, 200);
    const sys2 = (await sysRes2.json());
    assert.deepEqual(sys2.sprites_quota, sys.sprites_quota);
    assert.equal(spriteListings, listingsAfterFirst, "second poll does not relist Sprites");
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    spritesServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard management API: degraded checkpoint quota is not cached and retries next poll (ENC-1080)", { timeout: 60_000 }, async () => {
  const tenantId = "test-tenant";
  const registeredSessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const sessionName = spriteNameFor({
    tenant_id: tenantId,
    session_id: registeredSessionId,
    environment: "default",
    project: "quota",
  });
  const ckptName = spriteNameFor({
    tenant_id: tenantId,
    session_id: "99999999-8888-4777-8666-555555555555",
    environment: "default",
    project: "quota",
    purpose: "checkpoint",
  });
  const spritesServer: Server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      sprites: [
        { id: "spr-a", name: sessionName },
        { id: "spr-d", name: ckptName },
      ],
      org: { name: "test-org" },
    }));
  });
  await new Promise<void>((r) => spritesServer.listen(0, "127.0.0.1", r));
  const spritesPort = (spritesServer.address() as { port: number }).port;

  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-mgmt-quota-ckpt-fail-"));
  const daemon = new Daemon({
    dataDir,
    tenantId,
    sprites: { token: "fake-sprites-token", baseUrl: `http://127.0.0.1:${spritesPort}` },
  });
  daemon.start();
  await daemon.waitForBootSweep();
  let ckptListCalls = 0;
  // Fallback provider without listQuotaVms: checkpoint listing fails once.
  (daemon as unknown as { providers: Map<string, unknown> }).providers.set("sprites", {
    name: "sprites",
    available: () => true,
    listSessionVms: async () => [{ provider_ref: sessionName, label: sessionName }],
    listCheckpointVms: async () => {
      ckptListCalls += 1;
      if (ckptListCalls === 1) throw new Error("boom");
      return [{ provider_ref: ckptName, label: ckptName }];
    },
  });
  try {
    daemon.store.registerSession({
      tenant_id: tenantId,
      session_id: registeredSessionId,
      environment: "default",
      project: "quota",
      provider: "sprites",
      provider_ref: sessionName,
      workdir: "/tmp/quota-workdir",
    });
    const first = await daemon.listSpriteQuota();
    assert.deepEqual(first, {
      limit: 3,
      in_use: 1,
      checkpoint_in_use: 0,
      holders: [{ name: sessionName, session_id: registeredSessionId, kind: "session" }],
    });
    const second = await daemon.listSpriteQuota();
    assert.equal(ckptListCalls, 2, "degraded snapshot was not cached; next poll retries the checkpoint listing");
    assert.equal(second.checkpoint_in_use, 1);
    assert.equal(second.in_use, 2);
  } finally {
    await daemon.shutdown();
    spritesServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("boot sweep reaps orphaned checkpoint source sprites and keeps referenced ones (ENC-1080)", { timeout: 60_000 }, async () => {
  const tenantId = "test-tenant";
  const referencedCkpt = spriteNameFor({
    tenant_id: tenantId,
    session_id: "11111111-1111-4111-8111-111111111111",
    environment: "default",
    project: "cp",
    purpose: "checkpoint",
  });
  const orphanCkpt = spriteNameFor({
    tenant_id: tenantId,
    session_id: "22222222-2222-4222-8222-222222222222",
    environment: "default",
    project: "cp",
    purpose: "checkpoint",
  });
  const sessionName = spriteNameFor({
    tenant_id: tenantId,
    session_id: "33333333-3333-4333-8333-333333333333",
    environment: "default",
    project: "cp",
  });
  const live = new Set([referencedCkpt, orphanCkpt, sessionName]);
  const deletes: string[] = [];
  const spritesServer: Server = createServer((req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/v1/sprites") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        sprites: [...live].map((name) => ({ id: `id-${name}`, name })),
        org: { name: "test-org" },
      }));
      return;
    }
    if (req.method === "DELETE" && url.pathname.startsWith("/v1/sprites/")) {
      const name = decodeURIComponent(url.pathname.slice("/v1/sprites/".length));
      deletes.push(name);
      live.delete(name);
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((r) => spritesServer.listen(0, "127.0.0.1", r));
  const spritesPort = (spritesServer.address() as { port: number }).port;

  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-mgmt-ckpt-sweep-"));
  const daemon = new Daemon({
    dataDir,
    tenantId,
    sprites: { token: "fake-sprites-token", baseUrl: `http://127.0.0.1:${spritesPort}` },
  });
  try {
    // A published environment fold referencing referencedCkpt seeds the
    // keep set before the daemon boots.
    daemon.store.upsertEnvironment(tenantId, "cp-env", "sprites");
    daemon.store.registerSession({
      tenant_id: tenantId,
      session_id: "setup-cp-1",
      environment: "cp-env",
      project: "cp",
      provider: "sprites",
      provider_ref: "setup-ref",
      workdir: "/tmp/cp-workdir",
      kind: "setup",
    });
    daemon.store.appendEvent({
      tenant_id: tenantId,
      session_id: "setup-cp-1",
      seq: 1,
      type: "env.published",
      ts: new Date().toISOString(),
      payload: {
        environment: "cp-env",
        version: 1,
        script_revision: 1,
        checkpoint_ref: "cac-r1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        checkpoint_source_ref: referencedCkpt,
        checkpoint_sha256: "a".repeat(64),
        checkpoint_revision: 1,
        provider: "sprites",
      },
    });
    daemon.start();
    await daemon.waitForBootSweep();
    assert.deepEqual(deletes, [orphanCkpt], "only the unreferenced checkpoint source sprite is deleted");
    assert.equal(live.has(referencedCkpt), true, "referenced checkpoint source sprite kept");
    assert.equal(live.has(sessionName), true, "session sprite untouched by the checkpoint sweep");
    const again = await daemon.sweepOrphanedCheckpointSources();
    assert.equal(again.reapedCheckpointSources, 0, "second sweep is a no-op");
    assert.deepEqual(deletes, [orphanCkpt]);
  } finally {
    await daemon.shutdown();
    spritesServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("boot sweep deletes nothing when referenced-set build fails (ENC-1080)", { timeout: 60_000 }, async () => {
  const tenantId = "test-tenant";
  const orphanCkpt = spriteNameFor({
    tenant_id: tenantId,
    session_id: "22222222-2222-4222-8222-222222222222",
    environment: "default",
    project: "cp",
    purpose: "checkpoint",
  });
  const deletes: string[] = [];
  const spritesServer: Server = createServer((req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/v1/sprites") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ sprites: [{ id: "x", name: orphanCkpt }], org: { name: "test-org" } }));
      return;
    }
    if (req.method === "DELETE" && url.pathname.startsWith("/v1/sprites/")) {
      deletes.push(decodeURIComponent(url.pathname.slice("/v1/sprites/".length)));
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((r) => spritesServer.listen(0, "127.0.0.1", r));
  const spritesPort = (spritesServer.address() as { port: number }).port;
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-mgmt-ckpt-sweep-abort-"));
  const daemon = new Daemon({
    dataDir,
    tenantId,
    sprites: { token: "fake-sprites-token", baseUrl: `http://127.0.0.1:${spritesPort}` },
  });
  const original = daemon.store.listPublishedCheckpointSourceRefs.bind(daemon.store);
  (daemon.store as unknown as { listPublishedCheckpointSourceRefs: unknown }).listPublishedCheckpointSourceRefs = () => {
    throw new Error("fold boom");
  };
  try {
    const result = await daemon.sweepOrphanedCheckpointSources();
    assert.deepEqual(result, { reapedCheckpointSources: 0 });
    assert.deepEqual(deletes, [], "fold error aborts the sweep; nothing is deleted");
  } finally {
    (daemon.store as unknown as { listPublishedCheckpointSourceRefs: unknown }).listPublishedCheckpointSourceRefs = original;
    await daemon.shutdown();
    spritesServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("boot sweep logs and does not throw when checkpoint listing fails (ENC-1080)", { timeout: 60_000 }, async () => {
  const deletes: string[] = [];
  const spritesServer: Server = createServer((req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/v1/sprites") {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "boom" }));
      return;
    }
    if (req.method === "DELETE" && url.pathname.startsWith("/v1/sprites/")) {
      deletes.push(url.pathname);
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((r) => spritesServer.listen(0, "127.0.0.1", r));
  const spritesPort = (spritesServer.address() as { port: number }).port;

  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-mgmt-ckpt-sweep-fail-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    sprites: { token: "fake-sprites-token", baseUrl: `http://127.0.0.1:${spritesPort}` },
  });
  const stderrLines: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as any).write = (chunk: unknown) => {
    stderrLines.push(String(chunk));
    return true;
  };
  try {
    daemon.start();
    const sweep = await daemon.waitForBootSweep();
    assert.deepEqual(sweep, { reapedVms: 0, failedEnvs: [] }, "boot sweep resolves despite listing failures");
    assert.deepEqual(deletes, [], "nothing is deleted when listing fails");
    assert.ok(
      stderrLines.some((line) => line.includes("checkpoint source")),
      "checkpoint listing failure is logged",
    );
    const quota = await daemon.listSpriteQuota();
    assert.deepEqual(quota, { limit: 3, in_use: 0, checkpoint_in_use: 0, holders: [] });
  } finally {
    (process.stderr as any).write = origWrite;
    await daemon.shutdown();
    spritesServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
