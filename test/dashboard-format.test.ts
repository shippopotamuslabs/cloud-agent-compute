import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import React from "react";
import { Daemon } from "../src/daemon.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { TimeDisplay } from "../src/web/components/TimeDisplay.js";
import { NowContext } from "../src/web/context.js";
import { setupReactDomEnv } from "./helpers/react-dom-env.js";
import {
  computeEnvironmentCounts,
  computeSessionCounts,
  dedupeEnvironments,
  environmentDisplayName,
  filterEnvironments,
  filterSessions,
  filterToolCalls,
  formatDuration,
  formatLocalTime,
  formatRelativeTime,
  formatTimestamp,
  isZombieSession,
  resolveDashboardRoute,
  sessionFilterCategory,
  sessionStatusCategory,
  sortSessions,
  sortSessionsByActivity,
  ZOMBIE_STALE_MS,
} from "../src/dashboard-format.js";
import {
  buildSearchFromSessionsFilter,
  parseSessionsFilterFromSearch,
} from "../src/web/pages/SessionsPage.js";

test("formatLocalTime formats ISO UTC timestamps in the requested timezone and handles empty/invalid input", () => {
  const iso = "2026-12-06T01:45:23.283Z";
  assert.equal(formatLocalTime(iso, { locale: "en-US", timeZone: "UTC" }), "Dec 6, 2026, 1:45 AM");
  assert.equal(formatLocalTime(iso, { locale: "en-US", timeZone: "America/New_York" }), "Dec 5, 2026, 8:45 PM");
  assert.equal(formatLocalTime(iso, { locale: "en-US", timeZone: "Asia/Tokyo" }), "Dec 6, 2026, 10:45 AM");

  // Default viewer timezone produces a non-empty localized string without narrow NBSP.
  const local = formatLocalTime(iso);
  assert.ok(local.length > 0 && !local.includes("\u202f"));

  assert.equal(formatLocalTime(null), "");
  assert.equal(formatLocalTime(undefined), "");
  assert.equal(formatLocalTime(""), "");
  assert.equal(formatLocalTime("not-a-timestamp"), "not-a-timestamp");
});

test("formatRelativeTime returns compact relative hints for recent timestamps and null otherwise", () => {
  const now = Date.parse("2026-12-06T12:00:00.000Z");

  assert.equal(formatRelativeTime("2026-12-06T12:00:10.000Z", now), "just now");
  assert.equal(formatRelativeTime("2026-12-06T11:59:30.000Z", now), "just now");
  assert.equal(formatRelativeTime("2026-12-06T11:55:00.000Z", now), "5m ago");
  assert.equal(formatRelativeTime("2026-12-06T10:00:00.000Z", now), "2h ago");
  assert.equal(formatRelativeTime("2026-12-03T12:00:00.000Z", now), "3d ago");

  // >= 30 days or far future or invalid -> null
  assert.equal(formatRelativeTime("2026-11-01T12:00:00.000Z", now), null);
  assert.equal(formatRelativeTime("2026-12-06T12:05:00.000Z", now), null);
  assert.equal(formatRelativeTime("", now), null);
  assert.equal(formatRelativeTime("bad-date", now), null);
});

test("formatTimestamp keeps absolute time visible, preserves exact ISO in title, and toggles relative hint", () => {
  const iso = "2026-12-06T01:45:23.283Z";
  const now = Date.parse("2026-12-06T01:50:23.283Z");

  const absOnly = formatTimestamp(iso, { locale: "en-US", timeZone: "UTC", now, includeRelative: false });
  assert.equal(absOnly.absolute, "Dec 6, 2026, 1:45 AM");
  assert.equal(absOnly.relative, null);
  assert.equal(absOnly.text, "Dec 6, 2026, 1:45 AM");
  assert.equal(absOnly.title, iso);

  const withRel = formatTimestamp(iso, { locale: "en-US", timeZone: "UTC", now, includeRelative: true });
  assert.equal(withRel.absolute, "Dec 6, 2026, 1:45 AM");
  assert.equal(withRel.relative, "5m ago");
  assert.equal(withRel.text, "Dec 6, 2026, 1:45 AM (5m ago)");
  assert.equal(withRel.title, iso);

  assert.deepEqual(formatTimestamp(null), { absolute: "", relative: null, text: "", title: "" });
});

test("formatDuration formats ms, seconds, and minutes cleanly", () => {
  assert.equal(formatDuration(0), "0ms");
  assert.equal(formatDuration(42), "42ms");
  assert.equal(formatDuration(999), "999ms");
  assert.equal(formatDuration(1000), "1s");
  assert.equal(formatDuration(1234), "1.2s");
  assert.equal(formatDuration(1500), "1.5s");
  assert.equal(formatDuration(12000), "12s");
  assert.equal(formatDuration(59949), "59.9s");
  assert.equal(formatDuration(59950), "1m");
  assert.equal(formatDuration(92000), "1m 32s");
  assert.equal(formatDuration(119999), "2m");
  assert.equal(formatDuration(-1), "");
  assert.equal(formatDuration(Number.NaN), "");
  assert.equal(formatDuration(null), "");
  assert.equal(formatDuration(undefined), "");
});

test("sortSessionsByActivity sorts descending by last_activity_at with created_at fallback and non-mutation", () => {
  const input = [
    { session_id: "b", last_activity_at: null, created_at: "2026-12-06T01:00:00Z" },
    { session_id: "a", last_activity_at: "2026-12-06T03:00:00Z", created_at: "2026-12-06T00:00:00Z" },
    { session_id: "c", last_activity_at: null, created_at: null },
    { session_id: "d", last_activity_at: "2026-12-06T02:00:00Z", created_at: "2026-12-06T00:00:00Z" },
  ];
  const sorted = sortSessionsByActivity(input);
  assert.deepEqual(
    sorted.map((s) => s.session_id),
    ["a", "d", "b", "c"],
  );
  assert.deepEqual(
    input.map((s) => s.session_id),
    ["b", "a", "c", "d"],
    "must not mutate input array",
  );

  // Tie-break deterministically by session_id ascending
  const tied = sortSessionsByActivity([
    { session_id: "z", last_activity_at: "2026-12-06T03:00:00Z" },
    { session_id: "a", last_activity_at: "2026-12-06T03:00:00Z" },
  ]);
  assert.deepEqual(
    tied.map((s) => s.session_id),
    ["a", "z"],
  );
});

test("resolveDashboardRoute resolves /, /environments, /environments/:name, /system, and /sessions/:id", () => {
  assert.deepEqual(resolveDashboardRoute("/"), { page: "sessions", sessionId: null });
  assert.deepEqual(resolveDashboardRoute("/environments"), { page: "environments", sessionId: null });
  assert.deepEqual(resolveDashboardRoute("/environments/stratum-android"), {
    page: "environment_detail",
    sessionId: null,
    envName: "stratum-android",
  });
  assert.deepEqual(resolveDashboardRoute("/environments/my%20env"), {
    page: "environment_detail",
    sessionId: null,
    envName: "my env",
  });
  assert.equal(resolveDashboardRoute("/environments/"), null);
  assert.equal(resolveDashboardRoute("/environments/a/b"), null);
  assert.deepEqual(resolveDashboardRoute("/system"), { page: "system", sessionId: null });
  assert.deepEqual(resolveDashboardRoute("/tokens"), { page: "tokens", sessionId: null });
  assert.deepEqual(resolveDashboardRoute("/account"), { page: "account", sessionId: null });
  assert.deepEqual(resolveDashboardRoute("/sessions/abc-123"), { page: "session_detail", sessionId: "abc-123" });
  assert.deepEqual(resolveDashboardRoute("/sessions/id%20with%20space"), {
    page: "session_detail",
    sessionId: "id with space",
  });
  assert.equal(resolveDashboardRoute("/sessions/"), null);
  assert.equal(resolveDashboardRoute("/sessions/a/b"), null);
  assert.equal(resolveDashboardRoute("/api/sessions"), null);
  assert.equal(resolveDashboardRoute("/unknown"), null);
  assert.equal(resolveDashboardRoute(null), null);
});

test("dedupeEnvironments removes duplicates by name and prefers fresher/higher version without mutating input", () => {
  const input = [
    { name: "default", status: "published", version: 0, script_revision: 0, created_at: "2026-12-06T01:00:00Z" },
    { name: "android", status: "draft", version: 0, script_revision: 1, updated_at: "2026-12-06T01:10:00Z" },
    { name: "default", status: "published", version: 0, script_revision: 0, created_at: "2026-12-06T01:05:00Z" },
    { name: "android", status: "published", version: 2, script_revision: 1, updated_at: "2026-12-06T01:05:00Z" },
    { name: "ios", status: "draft", version: 0, script_revision: 1, updated_at: "2026-12-06T01:00:00Z" },
    { name: "ios", status: "pending_approval", version: 0, script_revision: 3, updated_at: "2026-12-06T01:01:00Z" },
    { name: "", status: "draft" },
  ];
  const snapshot = JSON.stringify(input);
  const out = dedupeEnvironments(input);
  assert.equal(JSON.stringify(input), snapshot, "must not mutate input");
  assert.deepEqual(
    out.map((e) => e.name),
    ["default", "android", "ios"],
  );
  assert.equal(out[0].created_at, "2026-12-06T01:05:00Z", "newer timestamp kept for default");
  assert.equal(out[1].version, 2, "higher published version kept for android");
  assert.equal(out[2].script_revision, 3, "higher script_revision kept for ios");
  assert.deepEqual(dedupeEnvironments([]), []);
});

test("filterSessions, sortSessions, computeSessionCounts, and filterToolCalls work purely", () => {
  const sessions = [
    {
      session_id: "s1",
      kind: "run",
      status: "running",
      live: true,
      archived: false,
      environment: "default",
      project: "beta",
      provider: "sprites",
      created_at: "2026-12-06T01:00:00Z",
      last_activity_at: "2026-12-06T04:00:00Z",
      event_count: 10,
    },
    {
      session_id: "s2",
      kind: "setup",
      status: "waiting",
      live: true,
      archived: false,
      environment: "android",
      project: "alpha",
      provider: "sprites",
      created_at: "2026-12-06T03:00:00Z",
      last_activity_at: "2026-12-06T02:00:00Z",
      event_count: 25,
      waiting_question: "Approve SDK?",
    },
    {
      session_id: "s3",
      kind: "run",
      status: "done",
      live: false,
      archived: true,
      environment: "android",
      project: "gamma",
      provider: "local",
      created_at: "2026-12-06T02:00:00Z",
      last_activity_at: "2026-12-06T03:00:00Z",
      event_count: 5,
    },
  ];

  assert.deepEqual(computeSessionCounts(sessions), {
    total: 2,
    active: 2,
    live: 2,
    waiting: 1,
    done: 0,
    failed: 0,
    stopped: 0,
    archived: 1,
  });

  assert.deepEqual(
    filterSessions(sessions).map((s) => s.session_id),
    ["s1", "s2"],
    "default excludes archived",
  );
  assert.deepEqual(
    filterSessions(sessions, { archivedMode: "only" }).map((s) => s.session_id),
    ["s3"],
  );
  assert.deepEqual(
    filterSessions(sessions, { query: "approve sdk", archivedMode: "include" }).map((s) => s.session_id),
    ["s2"],
  );
  assert.deepEqual(
    filterSessions(sessions, { kind: "setup" }).map((s) => s.session_id),
    ["s2"],
  );
  assert.deepEqual(
    sortSessions(filterSessions(sessions), "project").map((s) => s.session_id),
    ["s2", "s1"],
  );
  assert.deepEqual(
    sortSessions(filterSessions(sessions), "events").map((s) => s.session_id),
    ["s2", "s1"],
  );
  assert.deepEqual(
    sortSessions(filterSessions(sessions), "created").map((s) => s.session_id),
    ["s2", "s1"],
  );

  const calls = [
    { tool: "session.read", target: "README.md", finished_at: "2026-12-06T01:00:00Z", exit_status: 0 },
    { tool: "session.exec", target: "npm test", finished_at: "2026-12-06T01:01:00Z", exit_status: 1, error: "failed" },
    { tool: "session.exec", target: "sleep 10" },
  ];
  assert.deepEqual(
    filterToolCalls(calls, { status: "failed" }).map((c) => c.target),
    ["npm test"],
  );
  assert.deepEqual(
    filterToolCalls(calls, { status: "running" }).map((c) => c.target),
    ["sleep 10"],
  );
  assert.deepEqual(
    filterToolCalls(calls, { query: "npm", newestFirst: true }).map((c) => c.target),
    ["npm test"],
  );
  assert.deepEqual(
    filterToolCalls(calls, { newestFirst: true }).map((c) => c.target),
    ["sleep 10", "npm test", "README.md"],
  );
});

test("sessionStatusCategory and sessionFilterCategory map every SessionStatus value", () => {
  assert.equal(sessionStatusCategory("provisioning"), "active");
  assert.equal(sessionStatusCategory("running"), "active");
  assert.equal(sessionStatusCategory("idle"), "active");
  assert.equal(sessionStatusCategory("publishing"), "active");
  assert.equal(sessionStatusCategory("some-future-status"), "active");
  assert.equal(sessionStatusCategory("waiting"), "waiting");
  assert.equal(sessionStatusCategory("done"), "done");
  assert.equal(sessionStatusCategory("failed"), "failed");
  assert.equal(sessionStatusCategory("stopped"), "stopped");
  assert.equal(sessionFilterCategory({ status: "running", archived: false }), "active");
  assert.equal(sessionFilterCategory({ status: "running", archived: true }), "archived");
  assert.equal(sessionFilterCategory({ status: "done", archived: true }), "archived");
  assert.equal(sessionFilterCategory(null), "active");
});

test("isZombieSession implements the ENC-999 three-part definition", () => {
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  const stale = new Date(now - ZOMBIE_STALE_MS - 1000).toISOString();
  const young = new Date(now - ZOMBIE_STALE_MS + 1000).toISOString();
  assert.equal(ZOMBIE_STALE_MS, 24 * 60 * 60 * 1000);
  assert.equal(isZombieSession({ status: "running", live: false, last_activity_at: stale, created_at: young }, now), true);
  assert.equal(isZombieSession({ status: "provisioning", live: false, last_activity_at: null, created_at: stale }, now), true);
  assert.equal(isZombieSession({ status: "waiting", live: false, last_activity_at: stale }, new Date(now)), true);
  assert.equal(isZombieSession({ status: "running", live: true, last_activity_at: stale }, now), false, "live handle is never a zombie");
  assert.equal(isZombieSession({ status: "running", live: false, last_activity_at: young }, now), false, "young handle-less session is not a zombie");
  assert.equal(isZombieSession({ status: "done", live: false, last_activity_at: stale }, now), false);
  assert.equal(isZombieSession({ status: "failed", live: false, last_activity_at: stale }, now), false);
  assert.equal(isZombieSession({ status: "stopped", live: false, last_activity_at: stale }, now), false);
  assert.equal(isZombieSession({ status: "running", live: false, last_activity_at: null, created_at: null }, now), false);
  assert.equal(isZombieSession({ status: "running", live: false, last_activity_at: "nope", created_at: stale }, now), false, "unparseable activity cannot prove staleness");
  assert.equal(isZombieSession(null, now), false);
  assert.equal(isZombieSession(undefined, now), false);
});

test("filterSessions multi-select categories and environments, and sortSessions direction", () => {
  const sessions = [
    { session_id: "s1", status: "running", live: false, archived: false, environment: "android", project: "beta", created_at: "2026-12-06T01:00:00Z", last_activity_at: "2026-12-06T04:00:00Z" },
    { session_id: "s2", status: "waiting", live: true, archived: false, environment: "ios", project: "alpha", created_at: "2026-12-06T03:00:00Z", last_activity_at: "2026-12-06T02:00:00Z" },
    { session_id: "s3", status: "done", live: false, archived: true, environment: "android", project: "gamma", created_at: "2026-12-06T02:00:00Z", last_activity_at: "2026-12-06T03:00:00Z" },
    { session_id: "s4", status: "done", live: false, archived: false, environment: "ios", project: "delta", created_at: "2026-12-06T02:30:00Z", last_activity_at: "2026-12-06T05:00:00Z" },
  ];
  assert.deepEqual(
    filterSessions(sessions, { categories: ["active", "waiting", "done", "failed", "stopped"], includeArchived: false }).map((s) => s.session_id),
    ["s1", "s2", "s4"],
    "all five categories with archived excluded matches the default view",
  );
  assert.deepEqual(
    filterSessions(sessions, { categories: ["done"], includeArchived: false }).map((s) => s.session_id),
    ["s4"],
  );
  assert.deepEqual(
    filterSessions(sessions, { categories: ["done"], includeArchived: true }).map((s) => s.session_id),
    ["s3", "s4"],
    "archived sessions follow the selected status categories when included",
  );
  assert.deepEqual(
    filterSessions(sessions, { categories: ["archived"], includeArchived: true }).map((s) => s.session_id),
    ["s3"],
    "archived-only shows archived sessions of every status",
  );
  assert.deepEqual(
    filterSessions(sessions, { categories: [], includeArchived: true }).map((s) => s.session_id),
    ["s3"],
  );
  assert.deepEqual(
    filterSessions(sessions, { categories: ["active", "waiting", "done", "failed", "stopped"], environments: ["android"] }).map((s) => s.session_id),
    ["s1"],
  );
  assert.deepEqual(
    filterSessions(sessions, { categories: ["active", "waiting", "done", "failed", "stopped"], environments: [] }).map((s) => s.session_id),
    [],
  );
  assert.deepEqual(
    sortSessions(sessions, "activity", { direction: "asc" }).map((s) => s.session_id),
    ["s2", "s3", "s1", "s4"],
  );
  assert.deepEqual(
    sortSessions(sessions, "project").map((s) => s.session_id),
    ["s2", "s1", "s4", "s3"],
  );
  assert.deepEqual(
    sortSessions(sessions, "project", { direction: "desc" }).map((s) => s.session_id),
    ["s3", "s4", "s1", "s2"],
  );
});

test("sessions filter URL encoding round-trips and parses legacy params", () => {
  const dflt = parseSessionsFilterFromSearch("");
  assert.deepEqual(dflt.statusCategories, ["active", "waiting", "done", "failed", "stopped"]);
  assert.equal(dflt.includeArchived, false);
  assert.equal(dflt.environments, null);
  assert.equal(dflt.sortBy, "activity");
  assert.equal(dflt.sortDir, "desc");
  assert.equal(buildSearchFromSessionsFilter(dflt), "/", "default state builds the bare path");

  const custom = parseSessionsFilterFromSearch("?q=abc&status=active,done&archived=include&env=android,ios&kind=setup&sort=project-asc");
  assert.equal(custom.query, "abc");
  assert.deepEqual(custom.statusCategories, ["active", "done"]);
  assert.equal(custom.includeArchived, true);
  assert.deepEqual(custom.environments, ["android", "ios"]);
  assert.equal(custom.kind, "setup");
  assert.equal(custom.sortBy, "project");
  assert.equal(custom.sortDir, "asc");
  const roundTripped = parseSessionsFilterFromSearch(buildSearchFromSessionsFilter(custom).slice(1));
  assert.deepEqual(roundTripped, custom);

  const none = parseSessionsFilterFromSearch("?status=&archived=only&env=");
  assert.deepEqual(none.statusCategories, []);
  assert.equal(none.includeArchived, true);
  assert.deepEqual(none.environments, []);
  assert.deepEqual(parseSessionsFilterFromSearch(buildSearchFromSessionsFilter(none).slice(1)), none);

  const legacy = parseSessionsFilterFromSearch("?status=waiting&env=android&archived=only&provider=sprites&sort=project");
  assert.deepEqual(legacy.statusCategories, ["waiting"]);
  assert.equal(legacy.includeArchived, true);
  assert.deepEqual(legacy.environments, ["android"]);
  assert.equal(legacy.sortBy, "project");
  assert.equal(legacy.sortDir, "asc");
});

test("filterEnvironments and computeEnvironmentCounts filter and count purely", () => {
  const envs = [
    { name: "default", provider: "local", status: "published", archived: false },
    { name: "android", provider: "sprites", status: "pending_approval", archived: false, current_script: "apt-get install -y sdk" },
    { name: "ios", provider: "fly-machines", status: "approved", archived: false, current_script: "echo ios" },
    { name: "old-env", provider: "sprites", status: "draft", archived: true },
  ];
  assert.deepEqual(computeEnvironmentCounts(envs), {
    total: 3,
    pending_approval: 1,
    approved: 1,
    publishing: 0,
    published: 1,
    draft: 0,
    archived: 1,
  });
  assert.deepEqual(
    filterEnvironments(envs).map((e) => e.name),
    ["default", "android", "ios"],
  );
  assert.deepEqual(
    filterEnvironments(envs, { archivedMode: "only" }).map((e) => e.name),
    ["old-env"],
  );
  assert.deepEqual(
    filterEnvironments(envs, { query: "apt-get" }).map((e) => e.name),
    ["android"],
  );
  assert.deepEqual(
    filterEnvironments(envs, { status: "approved", provider: "fly-machines" }).map((e) => e.name),
    ["ios"],
  );
});

function collectWebSources(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectWebSources(full));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) files.push(full);
  }
  return files;
}

test("environmentDisplayName prefers the curated display name and falls back to the slug", () => {
  assert.equal(
    environmentDisplayName({ name: "python-documents-data", curated: true, display_name: "Python (documents & data)" }),
    "Python (documents & data)",
  );
  assert.equal(environmentDisplayName({ name: "own-env", curated: false, display_name: null }), "own-env");
  assert.equal(environmentDisplayName({ name: "node-typescript", curated: true, display_name: null }), "node-typescript");
  assert.equal(environmentDisplayName({ name: "plain-env" }), "plain-env");
  assert.equal(environmentDisplayName(null), "");
  assert.equal(environmentDisplayName(undefined), "");
});

test("dashboard serves valid React bundle JS and TimeDisplay renders formatTimestamp without innerHTML", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-fmt-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: "fmt-token", port: 0 });
    const res = await fetch(`http://127.0.0.1:${dash.port}/`, {
      headers: { authorization: "Bearer fmt-token" },
    });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.equal(html.includes("innerHTML"), false, "dashboard HTML must never use innerHTML");
    assert.match(html, /<script src="\/assets\/dashboard\.js\?v=[0-9a-f]{12}" defer><\/script>/);

    const jsRes = await fetch(`http://127.0.0.1:${dash.port}/assets/dashboard.js`, {
      headers: { authorization: "Bearer fmt-token" },
    });
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /application\/javascript/);
    const bundleCode = await jsRes.text();
    new vm.Script(bundleCode);

    const webRoot = new URL("../../src/web", import.meta.url).pathname;
    for (const file of collectWebSources(webRoot)) {
      const src = readFileSync(file, "utf8");
      assert.equal(src.includes("innerHTML"), false, `${file} must not use innerHTML`);
      assert.equal(src.includes("dangerouslySetInnerHTML"), false, `${file} must not use dangerouslySetInnerHTML`);
    }

    const dom = await setupReactDomEnv({
      fetchImpl: async () => ({ ok: true, json: async () => [] }),
    });
    try {
      const iso = "2026-12-06T01:45:23.283Z";
      const nowMs = Date.parse("2026-12-06T01:50:23.283Z");
      const expected = formatTimestamp(iso, { includeRelative: true, now: nowMs });
      const view = dom.render(
        React.createElement(
          NowContext.Provider,
          { value: nowMs },
          React.createElement(TimeDisplay, { iso, includeRelative: true, className: "ts" }),
        ),
      );
      const timeEl = view.container.querySelector("time");
      assert.ok(timeEl, "expected <time> element");
      assert.equal(timeEl.getAttribute("datetime"), iso);
      assert.equal(timeEl.getAttribute("title"), expected.title);
      assert.equal(timeEl.getAttribute("data-rel"), "1");
      assert.equal(timeEl.className, "ts");
      assert.equal(timeEl.textContent, expected.text);
    } finally {
      await dom.cleanup();
    }
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
