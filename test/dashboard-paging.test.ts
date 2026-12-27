// ENC-1010: opt-in server-side paging for GET /api/sessions and
// GET /api/wake, plus POST /api/sessions/archive-finished. The
// unpaged forms stay byte-identical legacy bare arrays (creation
// order for sessions, oldest-first pending for wakes); any paging
// param switches to the documented envelope with exact totals and
// facets over the full unfiltered set.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";

const TOKEN = "paging-test-token";
const TENANT = "test-tenant";

function ts(seconds: number): string {
  return new Date(Date.parse("2026-01-01T00:00:00.000Z") + seconds * 1000).toISOString();
}

function seedSession(
  daemon: Daemon,
  opts: {
    id: string;
    environment: string;
    project: string;
    kind: "run" | "setup";
    createdAt: number;
    terminal?: "completed" | "failed" | "stopped" | "waiting" | "archivedDone";
  },
): void {
  daemon.store.registerSession({
    tenant_id: TENANT,
    session_id: opts.id,
    environment: opts.environment,
    project: opts.project,
    provider: "local",
    provider_ref: null,
    workdir: `/tmp/${opts.id}`,
    kind: opts.kind,
  });
  const ev = (
    seq: number,
    type: "session.created" | "session.completed" | "session.failed" | "session.state_changed" | "session.waiting" | "session.archived",
    at: number,
    payload: Record<string, unknown>,
  ) =>
    daemon.store.appendEvent({ tenant_id: TENANT, session_id: opts.id, seq, type, ts: ts(at), payload });
  ev(1, "session.created", opts.createdAt, {
    environment: opts.environment,
    project: opts.project,
    provider: "local",
    kind: opts.kind,
  });
  if (opts.terminal === "completed" || opts.terminal === "archivedDone") {
    ev(2, "session.completed", opts.createdAt + 5, { summary: `shipped ${opts.project} thing` });
  } else if (opts.terminal === "failed") {
    ev(2, "session.failed", opts.createdAt + 5, { error: "boom gamma" });
  } else if (opts.terminal === "stopped") {
    ev(2, "session.state_changed", opts.createdAt + 5, { status: "stopped" });
  } else if (opts.terminal === "waiting") {
    ev(2, "session.waiting", opts.createdAt + 5, { question: "which file?" });
  }
  if (opts.terminal === "archivedDone") {
    ev(3, "session.archived", opts.createdAt + 10, { source: "dashboard" });
  }
}

test("dashboard paging (ENC-1010): sessions envelope, filters, sorts, facets, validation, bulk archive", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-paging-"));
  const daemon = new Daemon({ dataDir, tenantId: TENANT });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    seedSession(daemon, { id: "s-running", environment: "env-a", project: "beta", kind: "run", createdAt: 10 });
    seedSession(daemon, { id: "s-waiting", environment: "env-a", project: "alpha", kind: "run", createdAt: 20, terminal: "waiting" });
    seedSession(daemon, { id: "s-done", environment: "env-b", project: "alpha", kind: "run", createdAt: 30, terminal: "completed" });
    seedSession(daemon, { id: "s-failed", environment: "env-b", project: "gamma", kind: "setup", createdAt: 40, terminal: "failed" });
    seedSession(daemon, { id: "s-stopped", environment: "env-a", project: "beta", kind: "setup", createdAt: 50, terminal: "stopped" });
    seedSession(daemon, { id: "s-done-archived", environment: "env-b", project: "alpha", kind: "run", createdAt: 60, terminal: "archivedDone" });
    seedSession(daemon, { id: "s-done2", environment: "env-a", project: "delta", kind: "run", createdAt: 80, terminal: "completed" });

    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const authed = { authorization: `Bearer ${TOKEN}` };
    const get = async (path: string) => {
      const res = await fetch(base + path, { headers: authed });
      return { status: res.status, body: (await res.json()) };
    };
    const ids = (rows: any[]): string[] => rows.map((r) => r.session_id);

    // Legacy: no params, bare array in creation order, unchanged.
    const legacy = await get("/api/sessions");
    assert.equal(legacy.status, 200);
    assert.ok(Array.isArray(legacy.body), "unpaged sessions answer a bare array");
    assert.deepEqual(ids(legacy.body), [
      "s-running",
      "s-waiting",
      "s-done",
      "s-failed",
      "s-stopped",
      "s-done-archived",
      "s-done2",
    ]);

    // Paged slicing over the default activity-desc order (archived
    // excluded by default): done2(85), stopped(55), failed(45),
    // done(35), waiting(25), running(10).
    const page1 = await get("/api/sessions?limit=2&offset=0");
    assert.equal(page1.status, 200);
    assert.deepEqual(Object.keys(page1.body).sort(), [
      "archivable_total",
      "duplicate_title_counts",
      "facets",
      "limit",
      "offset",
      "running_total",
      "session_total",
      "sessions",
      "total",
    ]);
    assert.deepEqual(ids(page1.body.sessions), ["s-done2", "s-stopped"]);
    assert.equal(page1.body.total, 6);
    assert.equal(page1.body.limit, 2);
    assert.equal(page1.body.offset, 0);
    assert.equal(page1.body.session_total, 7);
    assert.equal(page1.body.running_total, 1);
    assert.equal(page1.body.archivable_total, 4);
    assert.deepEqual(page1.body.facets.status, { active: 1, waiting: 1, completing: 0, done: 2, failed: 1, stopped: 1 });
    assert.deepEqual(page1.body.facets.environments, { "env-a": 4, "env-b": 3 });
    assert.equal(page1.body.facets.archived, 1);
    assert.deepEqual(page1.body.duplicate_title_counts, { alpha: 2, beta: 2, delta: 1, gamma: 1 }, "duplicate counts cover the full filtered set, not the loaded page");

    const page2 = await get("/api/sessions?limit=2&offset=2");
    assert.deepEqual(ids(page2.body.sessions), ["s-failed", "s-done"]);
    assert.equal(page2.body.total, 6);
    const page3 = await get("/api/sessions?limit=2&offset=4");
    assert.deepEqual(ids(page3.body.sessions), ["s-waiting", "s-running"]);
    const pagePast = await get("/api/sessions?limit=2&offset=6");
    assert.deepEqual(pagePast.body.sessions, []);
    assert.equal(pagePast.body.total, 6);

    // Offset alone keeps the default limit of 50.
    const offsetOnly = await get("/api/sessions?offset=4");
    assert.equal(offsetOnly.body.limit, 50);
    assert.deepEqual(ids(offsetOnly.body.sessions), ["s-waiting", "s-running"]);

    // Status categories (csv), archived still excluded by default.
    const doneOnly = await get("/api/sessions?status=done");
    assert.deepEqual(ids(doneOnly.body.sessions), ["s-done2", "s-done"]);
    assert.equal(doneOnly.body.total, 2);
    const doneFailed = await get("/api/sessions?status=done,failed");
    assert.deepEqual(ids(doneFailed.body.sessions), ["s-done2", "s-failed", "s-done"]);

    // Environment and kind filters.
    const envA = await get("/api/sessions?environment=env-a");
    assert.deepEqual(ids(envA.body.sessions), ["s-done2", "s-stopped", "s-waiting", "s-running"]);
    const bothEnvs = await get("/api/sessions?environment=env-a,env-b");
    assert.equal(bothEnvs.body.total, 6);
    const setups = await get("/api/sessions?kind=setup");
    assert.deepEqual(ids(setups.body.sessions), ["s-stopped", "s-failed"]);
    const runs = await get("/api/sessions?kind=run");
    assert.equal(runs.body.total, 4);

    // Archived include brings the archived done session back, in
    // activity order (archiving does not move last_activity_at).
    const withArchived = await get("/api/sessions?archived=include");
    assert.deepEqual(ids(withArchived.body.sessions), [
      "s-done2",
      "s-done-archived",
      "s-stopped",
      "s-failed",
      "s-done",
      "s-waiting",
      "s-running",
    ]);
    assert.equal(withArchived.body.total, 7);

    // Search text over project and completion summary.
    const byProject = await get("/api/sessions?q=alpha");
    assert.deepEqual(ids(byProject.body.sessions), ["s-done", "s-waiting"]);
    const bySummary = await get("/api/sessions?q=shipped");
    assert.deepEqual(ids(bySummary.body.sessions), ["s-done2", "s-done"]);
    const noMatch = await get("/api/sessions?q=zzz-no-hit");
    assert.equal(noMatch.body.total, 0);
    assert.deepEqual(noMatch.body.sessions, []);
    assert.equal(noMatch.body.session_total, 7, "session_total stays unfiltered on an empty page");

    // Sorts in both directions.
    const activityAsc = await get("/api/sessions?sort=activity-asc&limit=2");
    assert.deepEqual(ids(activityAsc.body.sessions), ["s-running", "s-waiting"]);
    const projectAsc = await get("/api/sessions?sort=project-asc");
    assert.deepEqual(ids(projectAsc.body.sessions), ["s-done", "s-waiting", "s-stopped", "s-running", "s-done2", "s-failed"]);
    const projectDesc = await get("/api/sessions?sort=project-desc");
    assert.deepEqual(ids(projectDesc.body.sessions), ["s-failed", "s-done2", "s-stopped", "s-running", "s-done", "s-waiting"]);

    // Validation: plain 400 errors with the documented wordings.
    for (const [path, message] of [
      ["/api/sessions?limit=0", "limit must be an integer between 1 and 200"],
      ["/api/sessions?limit=201", "limit must be an integer between 1 and 200"],
      ["/api/sessions?limit=abc", "limit must be an integer between 1 and 200"],
      ["/api/sessions?limit=2.5", "limit must be an integer between 1 and 200"],
      ["/api/sessions?offset=-1", "offset must be a non-negative integer"],
      ["/api/sessions?offset=abc", "offset must be a non-negative integer"],
      ["/api/sessions?status=bogus", "unknown status category bogus"],
      ["/api/sessions?status=done,bogus", "unknown status category bogus"],
      ["/api/sessions?kind=bogus", "kind must be run, setup, or all"],
      ["/api/sessions?archived=only", "archived must be include or exclude"],
      ["/api/sessions?sort=bogus", "sort must be activity-desc, activity-asc, project-asc, or project-desc"],
      ["/api/sessions?sort=created-desc", "sort must be activity-desc, activity-asc, project-asc, or project-desc"],
    ] as const) {
      const res = await get(path);
      assert.equal(res.status, 400, `${path} -> 400`);
      assert.deepEqual(res.body, { error: message }, `${path} wording`);
    }

    // Bulk archive: eligible finished sessions only (done, failed,
    // stopped, not archived, not live), then idempotent zero.
    const bulk = await fetch(`${base}/api/sessions/archive-finished`, { method: "POST", headers: authed });
    assert.equal(bulk.status, 201);
    assert.deepEqual(await bulk.json(), { ok: true, archived: 4 });
    const afterBulk = await get("/api/sessions");
    const archivedById = new Map<string, boolean>(afterBulk.body.map((s: any) => [s.session_id, s.archived]));
    assert.deepEqual(Object.fromEntries(archivedById), {
      "s-running": false,
      "s-waiting": false,
      "s-done": true,
      "s-failed": true,
      "s-stopped": true,
      "s-done-archived": true,
      "s-done2": true,
    });
    const bulkAgain = await fetch(`${base}/api/sessions/archive-finished`, { method: "POST", headers: authed });
    assert.equal(bulkAgain.status, 201);
    assert.deepEqual(await bulkAgain.json(), { ok: true, archived: 0 });
    const pagedAfter = await get("/api/sessions?archived=include");
    assert.equal(pagedAfter.body.archivable_total, 0);
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard paging (ENC-1010): wake legacy pending array and scoped envelopes", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-paging-wake-"));
  const daemon = new Daemon({ dataDir, tenantId: TENANT });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const wakeToken = "paging-wake-token";
    dash = await startDashboard(daemon, { token: TOKEN, wakeToken, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const authed = { authorization: `Bearer ${TOKEN}` };
    const wakeAuthed = { authorization: `Bearer ${wakeToken}` };

    const conditions = ["session.waiting", "session.completed", "session.failed", "session.completed", "env.published"] as const;
    const wakeIds: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const ok = daemon.store.insertWakeRecord({
        tenant_id: TENANT,
        session_id: `s-wake-${i + 1}`,
        condition: conditions[i],
        event_seq: i + 1,
        detail: {},
        created_at: ts(100 + i),
      });
      assert.equal(ok, true);
      const rec = daemon.store.getWakeRecordByEvent(TENANT, `s-wake-${i + 1}`, i + 1);
      assert.ok(rec);
      wakeIds.push(rec.id);
    }
    // Records 3 and 5 arrive delivered.
    assert.equal(daemon.store.markWakeDelivered(TENANT, wakeIds[2]), true);
    assert.equal(daemon.store.markWakeDelivered(TENANT, wakeIds[4]), true);

    const getWake = async (path: string, headers = wakeAuthed) => {
      const res = await fetch(base + path, { headers });
      return { status: res.status, body: (await res.json()) };
    };
    const recordIds = (rows: any[]): number[] => rows.map((r) => r.id);

    // Legacy hook form: bare pending array, oldest first.
    const legacy = await getWake("/api/wake");
    assert.equal(legacy.status, 200);
    assert.ok(Array.isArray(legacy.body), "unpaged wake answers a bare array");
    assert.deepEqual(recordIds(legacy.body), [wakeIds[0], wakeIds[1], wakeIds[3]]);
    assert.ok(legacy.body.every((r: any) => r.delivered === false));

    // Pending scope keeps the legacy order and pages by offset.
    const pending1 = await getWake("/api/wake?scope=pending&limit=2&offset=0");
    assert.deepEqual(Object.keys(pending1.body).sort(), [
      "delivered_total",
      "limit",
      "offset",
      "pending_total",
      "records",
      "scope",
      "total",
    ]);
    assert.deepEqual(recordIds(pending1.body.records), [wakeIds[0], wakeIds[1]]);
    assert.equal(pending1.body.total, 3);
    assert.equal(pending1.body.pending_total, 3);
    assert.equal(pending1.body.delivered_total, 2);
    assert.equal(pending1.body.scope, "pending");
    const pending2 = await getWake("/api/wake?scope=pending&limit=2&offset=2");
    assert.deepEqual(recordIds(pending2.body.records), [wakeIds[3]]);

    // Limit without scope defaults to pending.
    const limitOnly = await getWake("/api/wake?limit=1");
    assert.equal(limitOnly.body.scope, "pending");
    assert.deepEqual(recordIds(limitOnly.body.records), [wakeIds[0]]);

    // Delivered scope is newest first.
    const delivered = await getWake("/api/wake?scope=delivered&limit=50");
    assert.deepEqual(recordIds(delivered.body.records), [wakeIds[4], wakeIds[2]]);
    assert.equal(delivered.body.total, 2);

    // All scope: pending group (id desc) first, then delivered (id desc).
    const all = await getWake("/api/wake?scope=all&limit=50");
    assert.deepEqual(recordIds(all.body.records), [wakeIds[3], wakeIds[1], wakeIds[0], wakeIds[4], wakeIds[2]]);
    assert.equal(all.body.total, 5);
    const allPage2 = await getWake("/api/wake?scope=all&limit=2&offset=2");
    assert.deepEqual(recordIds(allPage2.body.records), [wakeIds[0], wakeIds[4]], "page crossing the group boundary fills from delivered head");
    const allPage3 = await getWake("/api/wake?scope=all&limit=2&offset=4");
    assert.deepEqual(recordIds(allPage3.body.records), [wakeIds[2]]);

    // The dashboard credential still reads the feed (operator path).
    const viaDashboard = await getWake("/api/wake?scope=all&limit=1", authed);
    assert.equal(viaDashboard.status, 200);

    for (const [path, message] of [
      ["/api/wake?scope=bogus", "scope must be pending, delivered, or all"],
      ["/api/wake?limit=0", "limit must be an integer between 1 and 200"],
      ["/api/wake?limit=201", "limit must be an integer between 1 and 200"],
      ["/api/wake?limit=nope", "limit must be an integer between 1 and 200"],
      ["/api/wake?offset=-1", "offset must be a non-negative integer"],
      ["/api/wake?offset=1.5", "offset must be a non-negative integer"],
    ] as const) {
      const res = await getWake(path);
      assert.equal(res.status, 400, `${path} -> 400`);
      assert.deepEqual(res.body, { error: message }, `${path} wording`);
    }
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
