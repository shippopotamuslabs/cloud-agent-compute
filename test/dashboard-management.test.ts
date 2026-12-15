import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal } from "../src/firebase-auth.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { hashPassword } from "../src/password.js";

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

    const detail1 = (await (await fetch(`${base}/api/sessions/${s1.session_id}`, { headers: authed })).json()) as any;
    assert.equal(detail1.live, true);

    const eventsRes = await fetch(`${base}/api/sessions/${s1.session_id}/events`, { headers: authed });
    assert.equal(eventsRes.status, 200);
    const eventsBody = (await eventsRes.json()) as any;
    assert.equal(eventsBody.session_id, s1.session_id);
    assert.ok(eventsBody.events.length >= 2);

    // Wake token is rejected on management and event endpoints
    for (const [method, path] of [
      ["GET", `/api/sessions/${s1.session_id}/events`],
      ["POST", `/api/sessions/${s1.session_id}/stop`],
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
    const stopBody = (await stopRes.json()) as any;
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
    const recBody = (await reconcileRes.json()) as any;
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
    const sys = (await sysRes.json()) as any;
    assert.equal(sys.version, "0.9.9-test");
    assert.equal(sys.broker, "local");
    assert.equal(sys.dlq_count, 0);
    assert.ok(Array.isArray(sys.providers) && sys.providers.some((p: any) => p.name === "local"));
    assert.equal(sys.counts.sessions_total, 2);
    assert.equal(sys.counts.sessions_live, 0);
    assert.ok(sys.wakes && typeof sys.wakes.total === "number" && Array.isArray(sys.wakes.recent));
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
    const okPubBody = (await okPub.json()) as any;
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
    const envDetail = (await (await fetch(`${base}/api/environments/mgmt-env`, { headers: authed })).json()) as any;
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
