// Phase 2 dashboard: HTTP surface over the persisted event log.
//  - every route requires the bearer token (401 without / with a wrong one)
//  - /api/sessions and /api/sessions/:id serve folds of persisted events
//  - the intent-note POST appends exactly one intent.note_left event and
//    mutates nothing else in the folded state
//  - there are no other mutating routes (405 for anything else)
//  - SSE pushes a frame when a new event is persisted

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal } from "../src/principal.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";

const TOKEN = "test-dashboard-token";

test("dashboard: token auth, folds served, intent note appends exactly one event, SSE live", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    // Script a session through the daemon, then stop it: everything the
    // dashboard shows must come from the persisted log alone.
    const created = await daemon.createSession({ principal: ownerBreakglassPrincipal(daemon.tenantId), environment: "default", project: "dash-proj" });
    const sid = created.session_id;
    const agent = daemon.agentFor(sid, ownerBreakglassPrincipal(daemon.tenantId));
    agent.setTodos([
      { text: "do it", status: "done" },
      { text: "ship it", status: "pending" },
    ]);
    agent.postMessage("dashboard test session");
    await agent.flushEvents();
    await daemon.flushEvents();
    const execRes = await agent.exec("echo from-session");
    assert.equal(execRes.exit_code, 0);
    await daemon.flushEvents();
    await daemon.stopSession(sid, ownerBreakglassPrincipal(daemon.tenantId));

    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const authed = { authorization: `Bearer ${TOKEN}` };

    // ---- auth gate ----
    for (const path of ["/", "/api/sessions", `/api/sessions/${sid}`, "/api/events"]) {
      const noTok = await fetch(base + path);
      assert.equal(noTok.status, 401, `${path} without token -> 401`);
      await noTok.text();
      const wrong = await fetch(base + path, { headers: { authorization: "Bearer nope" } });
      assert.equal(wrong.status, 401, `${path} with wrong token -> 401`);
      await wrong.text();
    }

    // ---- an explicit ?token= outranks a stale/wrong cookie (2026-12-05 lockout) ----
    const shadowed = await fetch(`${base}/?token=${TOKEN}`, {
      headers: { cookie: "cac_token=stale-wrong-value" },
      redirect: "manual",
    });
    assert.equal(shadowed.status, 302, "correct ?token= beats a wrong cac_token cookie");
    await shadowed.text();
    const cookieOnly = await fetch(`${base}/api/sessions`, {
      headers: { cookie: "cac_token=stale-wrong-value" },
    });
    assert.equal(cookieOnly.status, 401, "wrong cookie alone still -> 401");
    await cookieOnly.text();

    // ---- session list from persisted events ----
    const listRes = await fetch(`${base}/api/sessions`, { headers: authed });
    assert.equal(listRes.status, 200);
    const list = (await listRes.json()) as any[];
    assert.equal(list.length, 1);
    assert.equal(list[0].session_id, sid);
    assert.equal(list[0].status, "stopped");
    assert.equal(list[0].environment, "default");
    assert.equal(list[0].project, "dash-proj");
    assert.ok(list[0].last_activity_at, "list carries last activity time");

    // ---- HTML shell ----
    const htmlRes = await fetch(`${base}/`, { headers: authed });
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /session harness/);
    const detailRes = await fetch(`${base}/sessions/${sid}`, { headers: authed });
    assert.equal(detailRes.status, 200);
    await detailRes.text();

    // ---- session detail fold ----
    const detail = (await (await fetch(`${base}/api/sessions/${sid}`, { headers: authed })).json()) as any;
    assert.equal(detail.status, "stopped");
    assert.deepEqual(detail.todos, [
      { text: "do it", status: "done" },
      { text: "ship it", status: "pending" },
    ]);
    assert.deepEqual(
      detail.messages.map((m: any) => m.text),
      ["dashboard test session"],
    );
    const execCall = detail.tool_calls.find((c: any) => c.tool === "session.exec");
    assert.ok(execCall && typeof execCall.duration_ms === "number" && execCall.exit_status === 0);

    const missing = await fetch(`${base}/api/sessions/nope`, { headers: authed });
    assert.equal(missing.status, 404);
    await missing.text();

    // ---- intent note: exactly one event, nothing else changes ----
    const beforeState = daemon.getState(sid, ownerBreakglassPrincipal(daemon.tenantId))!;
    const beforeCount = daemon.store.countEvents("test-tenant", sid);

    const noteNoTok = await fetch(`${base}/api/sessions/${sid}/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "should not land" }),
    });
    assert.equal(noteNoTok.status, 401);
    await noteNoTok.text();
    assert.equal(daemon.store.countEvents("test-tenant", sid), beforeCount, "unauthorized note appended nothing");

    const noteRes = await fetch(`${base}/api/sessions/${sid}/notes`, {
      method: "POST",
      headers: { ...authed, "content-type": "application/json" },
      body: JSON.stringify({ text: "please also check the flaky test" }),
    });
    assert.equal(noteRes.status, 201);
    const noteBody = (await noteRes.json()) as any;
    assert.equal(noteBody.ok, true);
    assert.equal(noteBody.type, "intent.note_left");

    const events = daemon.store.getEvents("test-tenant", sid);
    assert.equal(events.length, beforeCount + 1, "exactly one event appended");
    const noteEvents = events.filter((e) => e.type === "intent.note_left");
    assert.equal(noteEvents.length, 1);
    assert.equal(noteEvents[0].payload.text, "please also check the flaky test");

    const afterState = daemon.getState(sid, ownerBreakglassPrincipal(daemon.tenantId))!;
    assert.deepEqual(afterState.intent_notes.map((n) => n.text), ["please also check the flaky test"]);
    // Everything else in the fold is untouched by the note.
    assert.equal(afterState.status, beforeState.status);
    assert.deepEqual(afterState.todos, beforeState.todos);
    assert.deepEqual(afterState.messages, beforeState.messages);
    assert.deepEqual(afterState.tool_calls, beforeState.tool_calls);
    assert.deepEqual(afterState.processes, beforeState.processes);

    // ---- no other mutating routes exist ----
    for (const [method, path] of [
      ["POST", "/api/sessions"],
      ["DELETE", `/api/sessions/${sid}`],
      ["PUT", `/api/sessions/${sid}`],
      ["DELETE", "/api/environments/default"],
    ] as const) {
      const r = await fetch(base + path, { method, headers: authed });
      assert.equal(r.status, 405, `${method} ${path} -> 405 (read-only surface)`);
      await r.text();
    }
    assert.equal(daemon.store.countEvents("test-tenant", sid), beforeCount + 1, "no stray events from rejected calls");

    // ---- SSE: a newly persisted event is pushed to subscribers ----
    const sseController = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, { headers: authed, signal: sseController.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = "";
    const readUntil = (async () => {
      while (!sseText.includes("intent.note_left")) {
        const { done, value } = await reader.read();
        if (done) break;
        sseText += decoder.decode(value, { stream: true });
      }
    })();
    await daemon.addIntentNote(sid, "second note, via SSE check", ownerBreakglassPrincipal(daemon.tenantId));
    await Promise.race([
      readUntil,
      new Promise((_, reject) => setTimeout(() => reject(new Error("SSE frame not received in time")), 5_000)),
    ]);
    assert.match(sseText, /intent\.note_left/);
    sseController.abort();
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard: /environments and /system routes serve HTML behind auth and stay read-only", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-pages-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const authed = { authorization: `Bearer ${TOKEN}` };

    for (const pagePath of ["/environments", "/system", "/system/hooks", "/system/storage"]) {
      const noTok = await fetch(base + pagePath);
      assert.equal(noTok.status, 401, `${pagePath} without token -> 401`);
      await noTok.text();

      const pageRes = await fetch(base + pagePath, { headers: authed });
      assert.equal(pageRes.status, 200, `GET ${pagePath} -> 200`);
      const pageHtml = await pageRes.text();
      assert.ok(pageHtml.includes('id="nav-sessions" href="/"'));
      assert.ok(pageHtml.includes('id="nav-envs" href="/environments"'));
      assert.equal(pageHtml.includes('id="nav-system" href="/system"'), false, "shell has no standalone System nav link (ENC-1012)");
      assert.ok(pageHtml.includes('id="nav-settings"'), "shell carries the Settings button");
      assert.ok(pageHtml.includes('id="nav-badge-system"'), "shell carries the System danger badge on Settings");
      assert.equal(pageHtml.includes("sidebar-footer"), false, "shell has no sidebar footer (ENC-1012)");
      assert.equal(pageHtml.includes("Session log"), false, "shell drops the Session log subtitle (ENC-1012)");
      assert.ok(pageHtml.includes('class="sidebar-brand"') && pageHtml.indexOf('id="live-text"') > pageHtml.indexOf('class="sidebar-brand"'), "shell live indicator sits in the brand block");
      assert.ok(pageHtml.includes(">Dashboard<"), "shell carries the Dashboard link label");
      assert.ok(pageHtml.includes('id="nav-system-overview" href="/system"'), "shell carries System overview row in the closed Settings popup");
      assert.ok(pageHtml.includes('id="nav-system-hooks" href="/system/hooks"'), "shell carries System hooks subgroup");
      assert.ok(pageHtml.includes('id="nav-system-storage" href="/system/storage"'), "shell carries System storage subgroup");

      const cleanRedir = await fetch(`${base}${pagePath}?token=${TOKEN}`, { redirect: "manual" });
      assert.equal(cleanRedir.status, 302, `${pagePath}?token= redirects cleanly`);
      assert.equal(cleanRedir.headers.get("location"), pagePath);
      await cleanRedir.text();

      for (const method of ["POST", "DELETE"] as const) {
        const r = await fetch(base + pagePath, { method, headers: authed });
        assert.equal(r.status, 405, `${method} ${pagePath} -> 405 (read-only)`);
        await r.text();
      }
    }
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
