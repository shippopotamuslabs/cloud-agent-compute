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
import { EVENT_TYPES } from "../src/types.js";
import {
  computeEnvironmentCounts,
  computeSessionCounts,
  dedupeEnvironments,
  envPublishStep,
  environmentDisplayName,
  filterEnvironments,
  filterEvents,
  filterMessages,
  filterSessions,
  filterToolCalls,
  fallbackFileGroups,
  commonStripPrefix,
  displayDirFor,
  displayProcessCommand,
  fileCategory,
  fileGroupKey,
  filterFiles,
  filterProcesses,
  formatBytes,
  formatBudgetInput,
  parseBudgetHuman,
  formatMinutes,
  formatCostMicros,
  environmentCheckpointMissing,
  environmentPublishInfo,
  environmentPublishLabel,
  environmentRefLabel,
  formatDuration,
  formatListTimestamp,
  formatLocalTime,
  formatPeriodDate,
  formatRelativeTime,
  formatTimestamp,
  groupSessionsForTree,
  isCuratedDefaultEnvironment,
  isSystemRoute,
  deriveSessionFacets,
  isArchivableSession,
  isFinishedStatus,
  isZombieSession,
  parsePagingParams,
  buildSessionViewSearch,
  parseSessionViewFromSearch,
  partitionEnvironmentsByCurated,
  processDurationMs,
  processStatusKind,
  splitFilePath,
  publishErrorMessage,
  shortId,
  resolveDashboardRoute,
  sessionDisplayName,
  sessionRowTitle,
  countSessionRowTitles,
  formatAbsoluteDateTime,
  sessionFilterCategory,
  sessionStatusCategory,
  sortSessions,
  sortSessionsByActivity,
  wakeConditionLabel,
  SYSTEM_PAGES,
  ZOMBIE_STALE_MS,
} from "../src/dashboard-format.js";
import { parseUnifiedDiff, splitParsedDiffPath } from "../src/dashboard-diff.js";
import {
  EVENT_DESCRIPTORS,
  eventDescriptor,
  eventTypeLabel,
  toolCallFinishedFailed,
} from "../src/dashboard-event-descriptors.js";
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

test("formatListTimestamp: today shows the clock, recent days show relative, older shows a short date", () => {
  const now = Date.parse("2026-12-06T17:58:00.000Z");
  const utc = { locale: "en-US", timeZone: "UTC" };

  assert.equal(formatListTimestamp("2026-12-06T17:53:00.000Z", now, utc), "5:53 PM", "same calendar day shows clock time");
  assert.equal(formatListTimestamp("2026-12-06T00:05:00.000Z", now, utc), "12:05 AM", "early today still shows the clock");
  assert.equal(formatListTimestamp("2026-12-06T17:55:00.000Z", now, utc), "5:55 PM", "today wins over the relative hint");
  assert.equal(formatListTimestamp("2026-12-05T17:00:00.000Z", now, utc), "1d ago", "yesterday shows relative");
  assert.equal(formatListTimestamp("2026-12-03T12:00:00.000Z", now, utc), "3d ago", "days ago shows relative");
  assert.equal(formatListTimestamp("2026-10-01T12:00:00.000Z", now, utc), "Oct 1, 2026", "past 30 days shows a short absolute date");
  assert.equal(formatListTimestamp("", now, utc), "", "empty input renders empty");
  assert.equal(formatListTimestamp("not-a-timestamp", now, utc), "not-a-timestamp", "invalid input renders raw");
});

void test("formatListTimestamp withSeconds: same day shows clock with seconds, recent days relative, older shows date with time and seconds (ENC-1142)", () => {
  const now = Date.parse("2026-12-06T17:58:00.000Z");
  const utc = { locale: "en-US", timeZone: "UTC", withSeconds: true };

  assert.equal(formatListTimestamp("2026-12-06T16:32:05.000Z", now, utc), "4:32:05 PM", "same calendar day shows clock time with seconds");
  assert.equal(formatListTimestamp("2026-12-06T00:05:09.000Z", now, utc), "12:05:09 AM", "early today still shows seconds");
  assert.equal(formatListTimestamp("2026-12-05T17:00:00.000Z", now, utc), "1d ago", "yesterday shows relative");
  assert.equal(formatListTimestamp("2026-12-03T12:00:00.000Z", now, utc), "3d ago", "days ago shows relative");
  assert.equal(formatListTimestamp("2026-10-01T12:00:07.000Z", now, utc), "Oct 1, 2026, 12:00:07 PM", "past 30 days shows a short absolute date with time and seconds");
  assert.equal(formatListTimestamp("", now, utc), "", "empty input renders empty");
  assert.equal(formatListTimestamp("not-a-timestamp", now, utc), "not-a-timestamp", "invalid input renders raw");
});

void test("environmentRefLabel disambiguates the built-in default environment (ENC-1142)", () => {
  assert.equal(environmentRefLabel("default"), "default (built-in)");
  assert.equal(environmentRefLabel("my-env"), "my-env");
  assert.equal(environmentRefLabel(""), "");
  assert.equal(environmentRefLabel(null), "");
  assert.equal(environmentRefLabel(undefined), "");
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

test("formatMinutes and shortId render shared display helpers (ENC-1005)", () => {
  assert.equal(formatMinutes(60), "60 min");
  assert.equal(formatMinutes(0), "0 min");
  assert.equal(formatMinutes(1.5), "1.5 min");
  assert.equal(formatMinutes(90.25), "90.3 min");
  assert.equal(shortId("tenant-alpha-12345"), "tenant-alpha…");
  assert.equal(shortId("short"), "short");
  assert.equal(shortId("123456789012"), "123456789012");
  assert.equal(shortId("tenant-alpha-12345", 8), "tenant-a…", "length parameter truncates at the requested length");
  assert.equal(shortId("short", 8), "short", "shorter ids render whole at any length");
});

test("formatBytes formats bytes through KB/MB/GB and reports unavailable for missing values", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1024), "1 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(1048576), "1 MB");
  assert.equal(formatBytes(1073741824), "1 GB");
  assert.equal(formatBytes(null), "unavailable");
  assert.equal(formatBytes(undefined), "unavailable");
  assert.equal(formatBytes(-1), "unavailable");
  assert.equal(formatBytes(Number.NaN), "unavailable");
});

void test("parseBudgetHuman and formatBudgetInput round-trip MB/GB budgets (ENC-1140)", () => {
  assert.equal(parseBudgetHuman("1", "GB"), 1073741824);
  assert.equal(parseBudgetHuman("1", "MB"), 1048576);
  assert.equal(parseBudgetHuman("1.5", "GB"), 1610612736);
  assert.equal(parseBudgetHuman(" 2 ", "mb"), 2097152);
  assert.equal(parseBudgetHuman("", "MB"), null);
  assert.equal(parseBudgetHuman("abc", "MB"), null);
  assert.equal(parseBudgetHuman("0", "MB"), null);
  assert.equal(parseBudgetHuman("-1", "GB"), null);
  assert.equal(parseBudgetHuman("1", "KB"), null);
  assert.equal(parseBudgetHuman("1", ""), null);
  assert.equal(parseBudgetHuman("1e308", "GB"), null, "overflowing budget is rejected (ENC-1140)");
  assert.equal(formatPeriodDate("2026-12-01T00:00:00.000Z"), "Dec 1, 2026");
  assert.equal(formatPeriodDate(""), "");
  assert.equal(formatPeriodDate(null), "");
  assert.deepEqual(formatBudgetInput(1073741824), { value: "1", unit: "GB" });
  assert.deepEqual(formatBudgetInput(1048576), { value: "1", unit: "MB" });
  assert.deepEqual(formatBudgetInput(1610612736), { value: "1.5", unit: "GB" });
  assert.equal(parseBudgetHuman(...Object.values(formatBudgetInput(1073741824)) as [string, string]), 1073741824);
  assert.equal(parseBudgetHuman(...Object.values(formatBudgetInput(1048576)) as [string, string]), 1048576);
});

test("wakeConditionLabel maps known conditions to sentences and humanizes unknown values", () => {
  assert.equal(wakeConditionLabel("session.completed"), "Session finished");
  assert.equal(wakeConditionLabel("session.failed"), "Session failed");
  assert.equal(wakeConditionLabel("session.waiting"), "Session needs an answer");
  assert.equal(wakeConditionLabel("intent.note_left"), "Note left on a session");
  assert.equal(wakeConditionLabel("process.failed"), "Background process failed");
  assert.equal(wakeConditionLabel("env.published"), "Environment published");
  assert.equal(wakeConditionLabel("env.publish_failed"), "Environment publish failed");
  assert.equal(wakeConditionLabel("custom_event.happened_now"), "Custom event happened now");
  assert.equal(wakeConditionLabel("plain_unknown"), "Plain unknown");
  assert.equal(wakeConditionLabel(""), "Wake update");
  assert.equal(wakeConditionLabel(null), "Wake update");
  assert.equal(wakeConditionLabel(undefined), "Wake update");
  for (const value of ["session.completed", "intent.note_left", "custom_event.happened_now", "plain_unknown"]) {
    const label = wakeConditionLabel(value);
    assert.equal(label.includes("_"), false, `no underscore survives for ${value}`);
    assert.equal(label.includes("."), false, `no dot survives for ${value}`);
  }
});

test("formatMinutes renders whole and tenth minutes; isSystemRoute covers exactly the System subpages", () => {
  assert.equal(formatMinutes(0), "0 min");
  assert.equal(formatMinutes(1.5), "1.5 min");
  assert.equal(formatMinutes(90), "90 min");
  assert.equal(formatMinutes(1), "1 min");
  assert.deepEqual([...SYSTEM_PAGES], ["system", "system_hooks", "system_storage"]);
  assert.equal(isSystemRoute("system"), true);
  assert.equal(isSystemRoute("system_hooks"), true);
  assert.equal(isSystemRoute("system_storage"), true);
  assert.equal(isSystemRoute("sessions"), false);
  assert.equal(isSystemRoute("account"), false);
  assert.equal(isSystemRoute(undefined), false);
  assert.equal(isSystemRoute(null), false);
});

test("formatCostMicros formats micro-USD and reports unavailable for missing values", () => {
  assert.equal(formatCostMicros(0), "$0.00");
  assert.equal(formatCostMicros(1_500_000), "$1.50");
  assert.equal(formatCostMicros(2_500_000, "USD"), "$2.50");
  assert.equal(formatCostMicros(2_500_000, "EUR"), "EUR 2.50");
  assert.equal(formatCostMicros(null), "unavailable");
  assert.equal(formatCostMicros(undefined), "unavailable");
  assert.equal(formatCostMicros(-1), "unavailable");
  assert.equal(formatCostMicros(Number.NaN), "unavailable");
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
  assert.deepEqual(resolveDashboardRoute("/system/hooks"), { page: "system_hooks", sessionId: null });
  assert.deepEqual(resolveDashboardRoute("/system/storage"), { page: "system_storage", sessionId: null });
  assert.equal(resolveDashboardRoute("/system/junk"), null);
  assert.equal(resolveDashboardRoute("/system/hooks/extra"), null);
  assert.equal(resolveDashboardRoute("/system/"), null);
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
    completing: 0,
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

test("filterEvents filters by query, type, and order without mutating", () => {
  const rows = [
    { seq: 1, type: "session.created", payload: { project: "demo" } },
    { seq: 2, type: "tool_call.started", payload: { tool: "session.exec", target: "npm test" } },
    { seq: 3, type: "tool_call.finished", payload: { exit: 0 } },
    { seq: 4, type: "session.created", payload: { project: "other" } },
  ];
  const seqs = (r: ReadonlyArray<{ seq: number }>) => r.map((e) => e.seq);

  assert.deepEqual(seqs(filterEvents(rows, { query: "tool_call" })), [2, 3], "query matches type");
  assert.deepEqual(seqs(filterEvents(rows, { query: "npm" })), [2], "query matches payload content");
  assert.deepEqual(seqs(filterEvents(rows, { query: "  DEMO " })), [1], "query is case and whitespace insensitive");
  assert.deepEqual(seqs(filterEvents(rows, { type: "session.created" })), [1, 4], "type pill filters");
  assert.deepEqual(seqs(filterEvents(rows, { type: "all" })), [1, 2, 3, 4], "all means unfiltered");
  assert.deepEqual(seqs(filterEvents(rows)), [1, 2, 3, 4], "defaults preserve order");
  assert.deepEqual(seqs(filterEvents(rows, { newestFirst: true })), [4, 3, 2, 1], "newestFirst reverses");
  assert.deepEqual(seqs(rows), [1, 2, 3, 4], "input is not mutated by reversal");
  assert.deepEqual(
    seqs(filterEvents(rows, { query: "created", type: "session.created" })),
    [1, 4],
    "query and type combine",
  );
  assert.deepEqual(
    seqs(filterEvents(rows, { query: "npm", type: "session.created" })),
    [],
    "combined mismatch yields nothing",
  );
  assert.deepEqual(
    seqs(filterEvents(rows, { type: ["session.created", "tool_call.finished"] })),
    [1, 3, 4],
    "array type restricts to listed types",
  );
  assert.deepEqual(seqs(filterEvents(rows, { type: ["tool_call.started"] })), [2], "single-element array type filters");
  assert.deepEqual(seqs(filterEvents(rows, { type: [] })), [], "empty array type means none");
  assert.deepEqual(
    seqs(filterEvents(rows, { query: "created", type: [], newestFirst: true })),
    [],
    "empty array type with query and newestFirst still returns []",
  );
  assert.deepEqual(
    seqs(filterEvents(rows, { query: "created", type: ["session.created", "tool_call.started"], newestFirst: true })),
    [4, 1],
    "array type combines with query and newestFirst",
  );
  assert.deepEqual(
    seqs(filterEvents(rows, { type: ["session.created", "tool_call.finished"], newestFirst: true })),
    [4, 3, 1],
    "array type reverses on a copy for newestFirst",
  );
  assert.deepEqual(filterEvents(null as never, { query: "x" }), [], "non-array guard returns []");
  assert.deepEqual(filterEvents([], { query: "x" }), [], "empty guard returns []");
  assert.deepEqual(filterEvents(undefined as never), [], "undefined guard returns []");
});

test("filterMessages filters by query and order without mutating", () => {
  const messages = [
    { ts: "2026-12-06T01:00:00Z", text: "Hello from the agent" },
    { ts: "2026-12-06T01:01:00Z", text: "npm test passed" },
    { ts: "2026-12-06T01:02:00Z", text: "Another HELLO note" },
  ];
  const texts = (r: ReadonlyArray<{ text: string }>) => r.map((m) => m.text);

  assert.deepEqual(
    texts(filterMessages(messages, { query: "hello" })),
    ["Hello from the agent", "Another HELLO note"],
    "query matches text case-insensitively",
  );
  assert.deepEqual(texts(filterMessages(messages, { query: "  NPM " })), ["npm test passed"], "query trims");
  assert.deepEqual(
    texts(filterMessages(messages, { newestFirst: true })),
    ["Another HELLO note", "npm test passed", "Hello from the agent"],
    "newestFirst reverses",
  );
  assert.deepEqual(
    texts(messages),
    ["Hello from the agent", "npm test passed", "Another HELLO note"],
    "input is not mutated by reversal",
  );
  assert.deepEqual(filterMessages(messages, { query: "zzz-no-match" }), [], "no-match returns []");
  assert.deepEqual(filterMessages(null as never, { query: "x" }), [], "non-array guard returns []");
  assert.deepEqual(filterMessages([], { query: "x" }), [], "empty guard returns []");
  assert.deepEqual(filterMessages(undefined as never), [], "undefined guard returns []");
});

test("splitFilePath splits dir and basename, trimming a trailing slash", () => {
  assert.deepEqual(splitFilePath("app/src/main/DatabaseKeyStore.kt"), {
    dir: "app/src/main",
    name: "DatabaseKeyStore.kt",
  });
  assert.deepEqual(splitFilePath("file.kt"), { dir: "", name: "file.kt" });
  assert.deepEqual(splitFilePath("a/b/"), { dir: "a", name: "b" });
  assert.deepEqual(splitFilePath(""), { dir: "", name: "" });
  assert.deepEqual(splitFilePath(null), { dir: "", name: "" });
});

test("fileCategory applies the ordered test, config, resource, source rules", () => {
  assert.equal(fileCategory("app/src/main/DatabaseKeyStore.kt"), "source");
  assert.equal(fileCategory("app/src/test/Foo.kt"), "test");
  assert.equal(fileCategory("app/src/main/FooTest.kt"), "test");
  assert.equal(fileCategory("app/src/main/FooTests.java"), "test");
  assert.equal(fileCategory("src/__tests__/widget.ts"), "test");
  assert.equal(fileCategory("build.gradle.kts"), "config");
  assert.equal(fileCategory("settings.gradle"), "config");
  assert.equal(fileCategory("gradle.properties"), "config");
  assert.equal(fileCategory("config/app.json"), "config");
  assert.equal(fileCategory("res/values/strings.xml"), "resource");
  assert.equal(fileCategory("notes.txt"), "other");
  assert.equal(fileCategory("src/widget.tsx"), "source");
  assert.equal(fileCategory(""), "other");
});

test("commonStripPrefix, displayDirFor, and fileGroupKey strip shared leading segments", () => {
  const paths = ["app/src/main/DatabaseKeyStore.kt", "app/src/main/db/Schema.kt"];
  const prefix = commonStripPrefix(paths);
  assert.deepEqual(prefix, ["app", "src", "main"]);
  assert.equal(displayDirFor("app/src/main/db/Schema.kt", prefix), "db");
  assert.equal(displayDirFor("app/src/main/DatabaseKeyStore.kt", prefix), "");
  assert.equal(fileGroupKey("app/src/main/db/Schema.kt", prefix), "db");
  assert.equal(fileGroupKey("app/src/main/DatabaseKeyStore.kt", prefix), "(root)");
  assert.deepEqual(commonStripPrefix(["src/a.ts", "src/b.ts"]), ["src"]);
  assert.deepEqual(commonStripPrefix(["a.ts", "b.ts"]), []);
  assert.deepEqual(commonStripPrefix(["app/src/A.kt"]), ["app", "src"]);
  assert.deepEqual(commonStripPrefix([]), []);
  assert.deepEqual(commonStripPrefix(null as never), []);
  assert.equal(displayDirFor("other/place/Foo.kt", prefix), "other/place", "non-matching prefix keeps the full dir");
  assert.equal(fileGroupKey("a/b/c.kt", []), "a");
});

test("filterFiles matches the full path case-insensitively without mutating", () => {
  const rows = [{ path: "app/src/Main.kt" }, { path: "src/util.ts" }, { path: "README.md" }];
  assert.deepEqual(
    filterFiles(rows, { query: "SRC" }).map((r) => r.path),
    ["app/src/Main.kt", "src/util.ts"],
  );
  assert.deepEqual(
    filterFiles(rows, { query: " main.kt " }).map((r) => r.path),
    ["app/src/Main.kt"],
    "query trims",
  );
  assert.deepEqual(filterFiles(rows), rows);
  assert.notEqual(filterFiles(rows), rows, "returns a new array");
  assert.deepEqual(filterFiles(rows, { query: "zzz-no-match" }), []);
  assert.deepEqual(filterFiles(null as never, { query: "x" }), [], "non-array guard returns []");
  assert.deepEqual(filterFiles(undefined as never), [], "undefined guard returns []");
});

test("processStatusKind and processDurationMs derive bucket and runtime from the record", () => {
  const started = "2026-12-06T01:00:00.000Z";
  const exited = "2026-12-06T01:01:30.000Z";
  assert.equal(processStatusKind({ started_at: started }), "running");
  assert.equal(processStatusKind({ started_at: started, exited_at: exited, exit_code: 0 }), "ok");
  assert.equal(processStatusKind({ started_at: started, exited_at: exited, exit_code: 2 }), "failed");
  assert.equal(processStatusKind({ started_at: started, exited_at: exited, exit_code: null }), "exited");
  assert.equal(processStatusKind({ started_at: started, exited_at: exited }), "exited");
  assert.equal(processDurationMs({ started_at: started, exited_at: exited }), 90_000);
  assert.equal(processDurationMs({ started_at: started }, Date.parse(exited)), 90_000, "running uses nowMs");
  assert.equal(processDurationMs({ started_at: exited, exited_at: started }), null, "negative returns null");
  assert.equal(processDurationMs({ started_at: "nope", exited_at: exited }), null, "unparseable returns null");
  assert.equal(processDurationMs({ exited_at: exited }), null, "missing start returns null");
});

test("displayProcessCommand strips only leading cd-and segments", () => {
  assert.equal(displayProcessCommand("cd /work && npm test"), "npm test");
  assert.equal(displayProcessCommand("cd /a && cd /b && make"), "make", "consecutive cd segments strip in a loop");
  assert.equal(displayProcessCommand("npm test"), "npm test", "no cd stays untouched");
  assert.equal(displayProcessCommand("echo cd /x && make"), "echo cd /x && make", "cd later in the command is untouched");
  assert.equal(displayProcessCommand("cdrom /x && make"), "cdrom /x && make", "word-boundary cd only");
  assert.equal(displayProcessCommand("cd /only &&"), "cd /only &&", "empty result falls back to the original");
  assert.equal(displayProcessCommand("cd 'my-dir' && ls -la"), "ls -la", "quoted-ish dir without spaces strips");
  assert.equal(displayProcessCommand("  cd /work &&  npm run build "), "npm run build");
  assert.equal(displayProcessCommand(""), "");
  assert.equal(displayProcessCommand(null), "");
});

test("filterProcesses buckets by kind and matches command or pid without reversing", () => {
  const started = "2026-12-06T01:00:00.000Z";
  const exited = "2026-12-06T01:01:00.000Z";
  const procs = [
    { process_id: "p1", command: "sleep 60", pid: 896, started_at: started },
    { process_id: "p2", command: "npm test", pid: 42, started_at: started, exited_at: exited, exit_code: 0 },
    { process_id: "p3", command: "make build", started_at: started, exited_at: exited, exit_code: 2 },
    { process_id: "p4", command: "mystery", pid: 7, started_at: started, exited_at: exited, exit_code: null },
  ];
  const ids = (r: ReadonlyArray<{ process_id: string }>) => r.map((p) => p.process_id);
  assert.deepEqual(ids(filterProcesses(procs)), ["p1", "p2", "p3", "p4"], "default all preserves order");
  assert.deepEqual(ids(filterProcesses(procs, { status: "running" })), ["p1"]);
  assert.deepEqual(ids(filterProcesses(procs, { status: "failed" })), ["p3"]);
  assert.deepEqual(ids(filterProcesses(procs, { status: "exited" })), ["p2", "p4"], "exited bucket covers ok and unknown");
  assert.deepEqual(ids(filterProcesses(procs, { status: "all" })), ["p1", "p2", "p3", "p4"]);
  assert.deepEqual(ids(filterProcesses(procs, { query: "NPM" })), ["p2"], "query matches command case-insensitively");
  assert.deepEqual(ids(filterProcesses(procs, { query: "896" })), ["p1"], "query matches pid digits");
  assert.deepEqual(ids(filterProcesses(procs, { query: " sleep " })), ["p1"], "query trims");
  assert.deepEqual(filterProcesses(procs, { query: "zzz-no-match" }), []);
  assert.notEqual(filterProcesses(procs), procs, "returns a new array");
  assert.deepEqual(ids(procs), ["p1", "p2", "p3", "p4"], "input order is not mutated");
  assert.deepEqual(filterProcesses(null as never, { query: "x" }), [], "non-array guard returns []");
  assert.deepEqual(filterProcesses(undefined as never), [], "undefined guard returns []");
});

test("sessionStatusCategory and sessionFilterCategory map every SessionStatus value", () => {
  assert.equal(sessionStatusCategory("provisioning"), "active");
  assert.equal(sessionStatusCategory("running"), "active");
  assert.equal(sessionStatusCategory("idle"), "active");
  assert.equal(sessionStatusCategory("publishing"), "active");
  assert.equal(sessionStatusCategory("some-future-status"), "active");
  assert.equal(sessionStatusCategory("waiting"), "waiting");
  assert.equal(sessionStatusCategory("completing"), "completing");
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
  // Server-configured threshold (ENC-999): a 48h threshold spares a session
  // that is stale at the 24h default, and a 1h threshold flags younger ones.
  const fortyEightHours = 48 * 60 * 60 * 1000;
  const thirtyHoursOld = new Date(now - 30 * 60 * 60 * 1000).toISOString();
  assert.equal(isZombieSession({ status: "running", live: false, last_activity_at: thirtyHoursOld }, now), true, "default 24h threshold flags 30h-old session");
  assert.equal(isZombieSession({ status: "running", live: false, last_activity_at: thirtyHoursOld }, now, fortyEightHours), false, "48h threshold spares 30h-old session");
  const twoHoursOld = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  assert.equal(isZombieSession({ status: "running", live: false, last_activity_at: twoHoursOld }, now, 60 * 60 * 1000), true, "1h threshold flags 2h-old session");
  assert.equal(isZombieSession({ status: "running", live: false, last_activity_at: twoHoursOld }, now, 0), false, "non-positive threshold falls back to the default");
});

test("filterSessions multi-select categories and environments, and sortSessions direction", () => {
  const sessions = [
    { session_id: "s1", status: "running", live: false, archived: false, environment: "android", project: "beta", created_at: "2026-12-06T01:00:00Z", last_activity_at: "2026-12-06T04:00:00Z" },
    { session_id: "s2", status: "waiting", live: true, archived: false, environment: "ios", project: "alpha", created_at: "2026-12-06T03:00:00Z", last_activity_at: "2026-12-06T02:00:00Z" },
    { session_id: "s3", status: "done", live: false, archived: true, environment: "android", project: "gamma", created_at: "2026-12-06T02:00:00Z", last_activity_at: "2026-12-06T03:00:00Z" },
    { session_id: "s4", status: "done", live: false, archived: false, environment: "ios", project: "delta", created_at: "2026-12-06T02:30:00Z", last_activity_at: "2026-12-06T05:00:00Z" },
  ];
  assert.deepEqual(
    filterSessions(sessions, { categories: ["active", "waiting", "completing", "done", "failed", "stopped"], includeArchived: false }).map((s) => s.session_id),
    ["s1", "s2", "s4"],
    "all six categories with archived excluded matches the default view",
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
    filterSessions(sessions, { categories: ["active", "waiting", "completing", "done", "failed", "stopped"], environments: ["android"] }).map((s) => s.session_id),
    ["s1"],
  );
  assert.deepEqual(
    filterSessions(sessions, { categories: ["active", "waiting", "completing", "done", "failed", "stopped"], environments: [] }).map((s) => s.session_id),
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
  assert.deepEqual(dflt.statusCategories, ["active", "waiting", "completing", "done", "failed", "stopped"]);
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

void test("environmentPublishLabel lets published-by-status win over version 0 (ENC-1136)", () => {
  // The default environment: the fold forces status published at version 0.
  assert.equal(environmentPublishLabel({ status: "published", version: 0 }), "published");
  assert.equal(environmentPublishLabel({ status: "published", version: 2 }), "v2 published");
  assert.equal(environmentPublishLabel({ status: "draft", version: 0 }), "unpublished");
  assert.equal(environmentPublishLabel(null), "unpublished");
});

void test("environmentPublishInfo is the shared published/version core (ENC-1136)", () => {
  assert.deepEqual(environmentPublishInfo({ status: "published", version: 0 }), { published: true, version: null });
  assert.deepEqual(environmentPublishInfo({ status: "published", version: 2 }), { published: true, version: 2 });
  assert.deepEqual(environmentPublishInfo({ status: "draft", version: 3 }), { published: true, version: 3 });
  assert.deepEqual(environmentPublishInfo({ status: "draft", version: 0 }), { published: false, version: null });
  assert.deepEqual(environmentPublishInfo(null), { published: false, version: null });
});

void test("environmentCheckpointMissing names the checkpoint-less published state (CAC-111)", () => {
  const err = {
    message: "checkpoint capture skipped: checkpoint capture is turned off",
    script_revision: 2,
    script_sha256: "a".repeat(64),
    at: "2027-01-01T00:00:00.000Z",
  };
  // Recorded failure on a published version: fields come from the record.
  assert.deepEqual(
    environmentCheckpointMissing({ status: "published", version: 2, published_checkpoint_ref: null, last_checkpoint_error: err }),
    err,
  );
  // Legacy publish with no record: still named, null fields.
  assert.deepEqual(
    environmentCheckpointMissing({ status: "published", version: 1, published_checkpoint_ref: null, last_checkpoint_error: null }),
    { message: null, script_revision: null, script_sha256: null, at: null },
  );
  // Full agreeing quartet present: no state.
  const goodQuartet = {
    published_checkpoint_ref: "ck-1",
    published_checkpoint_source_ref: "src-1",
    published_checkpoint_sha256: "a".repeat(64),
    published_checkpoint_revision: 2,
    published_script_sha256: "a".repeat(64),
    published_script_revision: 2,
  };
  assert.equal(
    environmentCheckpointMissing({ status: "published", version: 1, ...goodQuartet, last_checkpoint_error: null }),
    null,
  );
  // Ref-only and mismatched quartets are unusable, so the state names them.
  assert.notEqual(
    environmentCheckpointMissing({ status: "published", version: 1, published_checkpoint_ref: "ck-1", last_checkpoint_error: null }),
    null,
    "ref-only quartet names the missing state",
  );
  assert.notEqual(
    environmentCheckpointMissing({ status: "published", version: 1, ...goodQuartet, published_checkpoint_sha256: "b".repeat(64), last_checkpoint_error: null }),
    null,
    "sha mismatch names the missing state",
  );
  assert.notEqual(
    environmentCheckpointMissing({ status: "published", version: 1, ...goodQuartet, published_checkpoint_revision: 9, last_checkpoint_error: null }),
    null,
    "revision mismatch names the missing state",
  );
  assert.notEqual(
    environmentCheckpointMissing({ status: "published", version: 1, ...goodQuartet, published_checkpoint_source_ref: null, last_checkpoint_error: null }),
    null,
    "missing source ref names the missing state",
  );
  assert.equal(
    environmentCheckpointMissing({ status: "published", version: 0, published_checkpoint_ref: null, last_checkpoint_error: null }),
    null,
    "default v0 has no script and no checkpoint state",
  );
  assert.equal(
    environmentCheckpointMissing({ status: "draft", version: 0, published_checkpoint_ref: null, last_checkpoint_error: null }),
    null,
  );
  assert.equal(environmentCheckpointMissing(null), null);
  assert.equal(environmentCheckpointMissing(undefined), null);
});

void test("environmentPublishLabel capitalized for standalone value cells (ENC-1137)", () => {
  // The detail summary cell has no "Published:" field prefix, so the
  // value itself carries the casing; the list meta line keeps lowercase.
  const display = (env: Parameters<typeof environmentPublishLabel>[0]) => {
    const label = environmentPublishLabel(env);
    return label.charAt(0).toUpperCase() + label.slice(1);
  };
  assert.equal(display({ status: "published", version: 0 }), "Published");
  assert.equal(display({ status: "published", version: 2 }), "V2 published");
});

test("envPublishStep derives all five statuses plus draft script/no-script branches (ENC-1003)", () => {
  const labels = ["Setup", "Script set", "Approve", "Publish (verify)", "Published"];
  const states = (env: Parameters<typeof envPublishStep>[0]) => envPublishStep(env).steps.map((s) => s.state);

  const published = envPublishStep({ status: "published", version: 3 });
  assert.deepEqual(published.steps.map((s) => s.label), labels);
  assert.deepEqual(states({ status: "published", version: 3 }), ["done", "done", "done", "done", "done"]);
  assert.equal(published.currentIndex, 4);
  assert.equal(published.actorText, "Published v3.");

  const publishing = envPublishStep({ status: "publishing", provider: "sprites" });
  assert.deepEqual(states({ status: "publishing", provider: "sprites" }), ["done", "done", "done", "current", "todo"]);
  assert.equal(publishing.currentIndex, 3);
  assert.equal(publishing.actorText, "Verifying the setup on a Sprites VM...");

  const approved = envPublishStep({ status: "approved" });
  assert.deepEqual(states({ status: "approved" }), ["done", "done", "done", "current", "todo"]);
  assert.equal(approved.currentIndex, 3);
  assert.equal(approved.actorText, "Approved. Publish when ready.");

  const pending = envPublishStep({ status: "pending_approval", pending_script_revision: 7, script_revision: 7 });
  assert.deepEqual(states({ status: "pending_approval" }), ["done", "done", "current", "todo", "todo"]);
  assert.equal(pending.currentIndex, 2);
  assert.equal(pending.actorText, "Waiting for you to approve script rev 7.");

  const draftNoScript = envPublishStep({ status: "draft", current_script: null, script_revision: 0, script_sha256: null });
  assert.deepEqual(states({ status: "draft" }), ["done", "current", "todo", "todo", "todo"]);
  assert.equal(draftNoScript.currentIndex, 1);
  assert.equal(draftNoScript.actorText, "Waiting for the setup session to set a script.");

  const draftWithScript = envPublishStep({ status: "draft", current_script: "echo hi", script_revision: 2 });
  assert.deepEqual(states({ status: "draft", current_script: "echo hi", script_revision: 2 }), [
    "done",
    "done",
    "current",
    "todo",
    "todo",
  ]);
  assert.equal(draftWithScript.currentIndex, 2);
  assert.equal(draftWithScript.actorText, "Script rev 2 set. Waiting for the setup session to submit it for approval.");

  // Revision-only draft (no script body) also counts as script set; null env falls back to draft-no-script.
  assert.equal(envPublishStep({ status: "draft", script_revision: 1 }).currentIndex, 2);
  assert.equal(envPublishStep(null).currentIndex, 1);
  assert.equal(envPublishStep(undefined).actorText, "Waiting for the setup session to set a script.");
});

test("publishErrorMessage maps quota failures to plain quota copy and never emits raw JSON (ENC-1003)", () => {
  const quotaRaw = '{"status":402,"code":"free_plan_limit","error":"sprite quota exceeded"}';
  const quota = publishErrorMessage(quotaRaw);
  assert.match(quota, /Sprite quota reached/);
  assert.ok(quota.includes("Free a sprite or wait for one to finish."));
  assert.ok(quota.includes("free plan slot"));
  assert.equal(quota.includes("{"), false);
  assert.equal(quota.includes("free_plan_limit"), false);
  assert.equal(publishErrorMessage("Provider returned 402 Payment Required"), quota);
  assert.equal(publishErrorMessage("quota exceeded for this account"), quota);

  assert.equal(publishErrorMessage("Setup script exited with code 3 on the VM."), "Setup script exited with code 3 on the VM.");
  assert.equal(publishErrorMessage('{"error":"Setup script exited with code 3."}'), "Setup script exited with code 3.");
  assert.equal(publishErrorMessage("Verification {failed} badly"), "Verification failed badly");
  // Nested, non-string, and malformed JSON payloads never leak raw fragments.
  assert.equal(publishErrorMessage('{"error":{"message":"boom"}}'), "Publish failed. Try again.");
  assert.equal(publishErrorMessage('{"error":123}'), "Publish failed. Try again.");
  assert.equal(publishErrorMessage('{"error":{"code":7}}'), "Publish failed. Try again.");
  assert.equal(publishErrorMessage('{"message":null}'), "Publish failed. Try again.");
  assert.equal(publishErrorMessage('{"error":"boom"'), "Publish failed. Try again.");
  assert.equal(publishErrorMessage("{not json at all}"), "Publish failed. Try again.");
  // A legitimately parsed message ending in a quote keeps its closing quote.
  assert.equal(publishErrorMessage(JSON.stringify({ error: 'unexpected token "foo"' })), 'unexpected token "foo"');
  assert.equal(publishErrorMessage('plain sentence ending in a quote "'), 'plain sentence ending in a quote "');

  assert.equal(publishErrorMessage(""), "Publish failed. Try again.");
  assert.equal(publishErrorMessage("   "), "Publish failed. Try again.");
  assert.equal(publishErrorMessage(null), "Publish failed. Try again.");
  assert.equal(publishErrorMessage(undefined), "Publish failed. Try again.");
});

test("isCuratedDefaultEnvironment and partitionEnvironmentsByCurated split curated from operator-private (ENC-1003)", () => {
  assert.equal(isCuratedDefaultEnvironment({ curated: true }), true);
  assert.equal(isCuratedDefaultEnvironment({ curated_default: true, curated: false }), true);
  assert.equal(isCuratedDefaultEnvironment({ curated: false, curated_default: false }), false);
  assert.equal(isCuratedDefaultEnvironment({}), false);
  assert.equal(isCuratedDefaultEnvironment(null), false);

  const partitioned = partitionEnvironmentsByCurated([
    { name: "enclave", curated_default: false },
    { name: "python-documents-data", curated_default: true, curated: false },
    { name: "node-typescript", curated: true },
    { name: "stratum", curated: false },
  ]);
  assert.deepEqual(partitioned.curatedDefaults.map((e) => e.name), ["python-documents-data", "node-typescript"]);
  assert.deepEqual(partitioned.yourEnvironments.map((e) => e.name), ["enclave", "stratum"]);
  assert.deepEqual(partitionEnvironmentsByCurated([]), { curatedDefaults: [], yourEnvironments: [] });

  // Operator-owned curated slug (curated_default from enrichment) resolves its display name.
  assert.equal(
    environmentDisplayName({ name: "python-documents-data", curated: false, curated_default: true, display_name: "Python (documents & data)" }),
    "Python (documents & data)",
  );
});

test("sessionDisplayName prefers the title and falls back to the short id", () => {
  assert.equal(sessionDisplayName({ session_id: "abcd1234efgh", title: "Fix the login" }), "Fix the login");
  assert.equal(sessionDisplayName({ session_id: "abcd1234efgh", title: null }), "abcd1234…");
  assert.equal(sessionDisplayName({ session_id: "abcd1234efgh" }), "abcd1234…");
  assert.equal(sessionDisplayName({ session_id: "abcd1234efgh", title: "" }), "abcd1234…");
  assert.equal(sessionDisplayName({ session_id: "abcd1234efgh", title: "   " }), "abcd1234…");
});

void test("sessionRowTitle trims title, falls back to project then display name; counts share it (ENC-1141)", () => {
  assert.equal(sessionRowTitle({ session_id: "abcd1234efgh", title: "  Fix  ", project: "alpha" }), "Fix");
  assert.equal(sessionRowTitle({ session_id: "abcd1234efgh", title: "   ", project: "alpha" }), "alpha");
  assert.equal(sessionRowTitle({ session_id: "abcd1234efgh", title: null, project: null }), "abcd1234…");
  const counts = countSessionRowTitles([
    { session_id: "aaaa1111", title: " Same ", project: "alpha" },
    { session_id: "bbbb2222", title: "Same", project: "beta" },
    { session_id: "cccc3333", title: null, project: "alpha" },
  ]);
  assert.equal(counts.get("Same"), 2);
  assert.equal(counts.get("alpha"), 1);
});

void test("formatAbsoluteDateTime distinguishes instants within the same minute (ENC-1141)", () => {
  const a = formatAbsoluteDateTime("2026-12-06T11:00:00Z", { timeZone: "UTC" });
  const b = formatAbsoluteDateTime("2026-12-06T11:00:30Z", { timeZone: "UTC" });
  assert.notEqual(a, b);
  assert.match(a, /2026/);
  assert.equal(formatAbsoluteDateTime(""), "");
  assert.equal(formatAbsoluteDateTime("not-a-date"), "not-a-date");
});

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

test("groupSessionsForTree groups by project/environment/status/none with archived filter and activity ordering (ENC-1007)", () => {
  const now = Date.parse("2026-12-06T13:00:00Z");
  const sessions = [
    { session_id: "s-old-alpha", project: "alpha", environment: "env-one", status: "done", last_activity_at: "2026-12-06T09:00:00Z", created_at: "2026-12-06T08:00:00Z" },
    { session_id: "s-new-beta", project: "beta", environment: "env-two", status: "waiting", live: true, last_activity_at: "2026-12-06T12:00:00Z", created_at: "2026-12-06T08:00:00Z" },
    { session_id: "s-new-alpha", project: "alpha", environment: "env-two", status: "running", live: true, last_activity_at: "2026-12-06T11:00:00Z", created_at: "2026-12-06T08:00:00Z" },
    { session_id: "s-no-project", project: null, environment: null, status: "failed", last_activity_at: "2026-12-06T10:00:00Z", created_at: "2026-12-06T08:00:00Z" },
    { session_id: "s-archived-newest", project: "beta", environment: "env-one", status: "done", archived: true, last_activity_at: "2026-12-06T12:30:00Z", created_at: "2026-12-06T08:00:00Z" },
    { session_id: "s-created-only", project: "beta", environment: "env-one", status: "idle", last_activity_at: null, created_at: "2026-12-06T11:30:00Z" },
  ];
  const ids = (groups: ReturnType<typeof groupSessionsForTree>) => groups.map((g) => g.sessions.map((s) => s.session_id));

  // Project: folders by newest session activity (beta 12:00, alpha 11:00, default 10:00),
  // rows newest-first inside a folder, created_at fallback, archived hidden.
  const byProject = groupSessionsForTree(sessions, "project", { showArchived: false, now });
  assert.deepEqual(byProject.map((g) => g.key), ["beta", "alpha", "default"]);
  assert.deepEqual(byProject.map((g) => g.label), ["beta", "alpha", "default"]);
  assert.deepEqual(ids(byProject), [
    ["s-new-beta", "s-created-only"],
    ["s-new-alpha", "s-old-alpha"],
    ["s-no-project"],
  ]);

  // Archived sessions join their folder when showArchived is on, and the folder jumps first.
  const withArchived = groupSessionsForTree(sessions, "project", { showArchived: true, now });
  assert.deepEqual(withArchived.map((g) => g.key), ["beta", "alpha", "default"]);
  assert.deepEqual(ids(withArchived)[0], ["s-archived-newest", "s-new-beta", "s-created-only"]);

  // Environment: missing environment mirrors the Sessions table "-" cell and stays
  // distinct from a real environment literally named "default".
  const envSessions = [
    ...sessions,
    { session_id: "s-default-env", project: "alpha", environment: "default", status: "done", last_activity_at: "2026-12-06T07:00:00Z", created_at: "2026-12-06T07:00:00Z" },
  ];
  const byEnv = groupSessionsForTree(envSessions, "environment", { showArchived: false, now });
  assert.deepEqual(byEnv.map((g) => g.key), ["env-two", "env-one", "-", "default"]);
  assert.deepEqual(ids(byEnv)[2], ["s-no-project"]);

  // Status: ENC-1002 category ids and labels; running and idle both land in Active.
  const byStatus = groupSessionsForTree(sessions, "status", { showArchived: false, now });
  assert.deepEqual(
    byStatus.map((g) => [g.key, g.label]),
    [
      ["waiting", "Waiting"],
      ["active", "Active"],
      ["failed", "Failed"],
      ["done", "Done"],
    ],
  );
  assert.deepEqual(ids(byStatus)[1], ["s-created-only", "s-new-alpha"]);

  // None: one flat group, newest-first across every project.
  const flat = groupSessionsForTree(sessions, "none", { showArchived: false, now });
  assert.equal(flat.length, 1);
  assert.equal(flat[0].key, "all");
  assert.equal(flat[0].label, "");
  assert.deepEqual(ids(flat)[0], ["s-new-beta", "s-created-only", "s-new-alpha", "s-no-project", "s-old-alpha"]);

  // Empty and fully-filtered inputs return no folders in any mode.
  for (const mode of ["project", "environment", "status", "none"] as const) {
    assert.deepEqual(groupSessionsForTree([], mode, { showArchived: false, now }), []);
    assert.deepEqual(
      groupSessionsForTree([{ session_id: "arch", status: "done", archived: true }], mode, { showArchived: false, now }),
      [],
    );
  }

  // Input order is not mutated.
  assert.deepEqual(sessions.map((s) => s.session_id), [
    "s-old-alpha",
    "s-new-beta",
    "s-new-alpha",
    "s-no-project",
    "s-archived-newest",
    "s-created-only",
  ]);
});

test("parseUnifiedDiff parses modified, added, deleted, binary, and renamed files with header-excluded counts (ENC-1014)", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,3 +1,3 @@",
    " const keep = 1;",
    "-const old = 2;",
    "+const next = 3;",
    "+const extra = 4;",
    "diff --git a/src/new.ts b/src/new.ts",
    "new file mode 100644",
    "index 0000000..3333333",
    "--- /dev/null",
    "+++ b/src/new.ts",
    "@@ -0,0 +1,2 @@",
    "+hello",
    "+world",
    "diff --git a/src/gone.ts b/src/gone.ts",
    "deleted file mode 100644",
    "index 4444444..0000000",
    "--- a/src/gone.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-bye",
    "-now",
    "diff --git a/assets/logo.png b/assets/logo.png",
    "index 5555555..6666666 100644",
    "Binary files a/assets/logo.png and b/assets/logo.png differ",
    "diff --git a/src/old-name.ts b/src/new-name.ts",
    "similarity index 90%",
    "rename from src/old-name.ts",
    "rename to src/new-name.ts",
    "--- a/src/old-name.ts",
    "+++ b/src/new-name.ts",
    "@@ -1,1 +1,1 @@",
    "-before",
    "+after",
  ].join("\n");

  const files = parseUnifiedDiff(diff);
  assert.equal(files.length, 5);

  assert.equal(files[0].path, "src/a.ts");
  assert.equal(files[0].status, "modified");
  assert.equal(files[0].oldPath, undefined);
  assert.equal(files[0].additions, 2);
  assert.equal(files[0].deletions, 1);
  assert.equal(files[0].binary, false);
  assert.deepEqual(
    files[0].lines.map((l) => l.kind),
    ["hunk", "context", "del", "add", "add"],
  );

  assert.equal(files[1].path, "src/new.ts");
  assert.equal(files[1].status, "added");
  assert.equal(files[1].additions, 2);
  assert.equal(files[1].deletions, 0);

  assert.equal(files[2].path, "src/gone.ts");
  assert.equal(files[2].status, "deleted");
  assert.equal(files[2].additions, 0);
  assert.equal(files[2].deletions, 2);

  assert.equal(files[3].path, "assets/logo.png");
  assert.equal(files[3].binary, true);
  assert.deepEqual(files[3].lines, []);
  assert.equal(files[3].additions, 0);
  assert.equal(files[3].deletions, 0);

  assert.equal(files[4].path, "src/new-name.ts");
  assert.equal(files[4].oldPath, "src/old-name.ts");
  assert.equal(files[4].status, "modified");
  assert.equal(files[4].additions, 1);
  assert.equal(files[4].deletions, 1);
});

test("parseUnifiedDiff handles empty input, missing trailing newline, and CRLF line endings (ENC-1014)", () => {
  assert.deepEqual(parseUnifiedDiff(""), []);
  assert.deepEqual(parseUnifiedDiff(null), []);
  assert.deepEqual(parseUnifiedDiff(undefined), []);
  assert.deepEqual(parseUnifiedDiff("  \n"), []);

  const noTrailing = parseUnifiedDiff(
    "diff --git a/x.txt b/x.txt\n--- a/x.txt\n+++ b/x.txt\n@@ -1,1 +1,1 @@\n-old\n+new",
  );
  assert.equal(noTrailing.length, 1);
  assert.equal(noTrailing[0].additions, 1);
  assert.equal(noTrailing[0].deletions, 1);
  assert.deepEqual(
    noTrailing[0].lines.map((l) => l.text),
    ["@@ -1,1 +1,1 @@", "-old", "+new"],
  );

  const crlf = parseUnifiedDiff(
    "diff --git a/x.txt b/x.txt\r\n--- a/x.txt\r\n+++ b/x.txt\r\n@@ -1,1 +1,1 @@\r\n-old\r\n+new\r\n",
  );
  assert.equal(crlf.length, 1);
  assert.equal(crlf[0].path, "x.txt");
  assert.deepEqual(
    crlf[0].lines.map((l) => [l.kind, l.text]),
    [
      ["hunk", "@@ -1,1 +1,1 @@"],
      ["del", "-old"],
      ["add", "+new"],
    ],
  );
});

test("fallbackFileGroups groups successful write/edit calls by path in first-seen order (ENC-1014)", () => {
  const groups = fallbackFileGroups([
    { call_id: "1", tool: "session.write", target: "src/a.ts", started_at: "2026-12-01T00:00:00Z", finished_at: "2026-12-01T00:00:01Z", exit_status: 0 },
    { call_id: "2", tool: "session.exec", target: "npm test", started_at: "2026-12-01T00:01:00Z", finished_at: "2026-12-01T00:01:01Z", exit_status: 0 },
    { call_id: "3", tool: "session.edit", target: "src/a.ts", started_at: "2026-12-01T00:02:00Z", finished_at: "2026-12-01T00:02:01Z", exit_status: 0 },
    { call_id: "4", tool: "session.edit", target: "src/b.ts", started_at: "2026-12-01T00:03:00Z", finished_at: "2026-12-01T00:03:01Z" },
    // Failed and still-running edits change nothing and stay out.
    { call_id: "5", tool: "session.edit", target: "src/a.ts", started_at: "2026-12-01T00:04:00Z", finished_at: "2026-12-01T00:04:01Z", exit_status: 1 },
    { call_id: "6", tool: "session.write", target: "src/c.ts", started_at: "2026-12-01T00:05:00Z" },
    { call_id: "7", tool: "session.write", target: "src/d.ts", started_at: "2026-12-01T00:06:00Z", finished_at: "2026-12-01T00:06:01Z", exit_status: 0, error: "boom" },
  ] as never);
  assert.deepEqual(groups, [
    { path: "src/a.ts", edits: 2, mostRecent: "2026-12-01T00:02:00Z" },
    { path: "src/b.ts", edits: 1, mostRecent: "2026-12-01T00:03:00Z" },
  ]);
  assert.deepEqual(fallbackFileGroups([]), []);
});

test("parseUnifiedDiff decodes git octal-quoted non-ASCII paths (ENC-1014)", () => {
  const diff = [
    'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
    '--- "a/caf\\303\\251.ts"',
    '+++ "b/caf\\303\\251.ts"',
    "@@ -1,1 +1,1 @@",
    "-old",
    "+new",
  ].join("\n");
  const files = parseUnifiedDiff(diff);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "café.ts");
  assert.equal(files[0].additions, 1);
});

test("parseUnifiedDiff splits quoted binary paths containing ' and ' (ENC-1014)", () => {
  assert.deepEqual(splitParsedDiffPath('"a/assets/foo and bar.png" and "b/assets/foo and bar.png"'), [
    '"a/assets/foo and bar.png"',
    '"b/assets/foo and bar.png"',
  ]);
  assert.deepEqual(splitParsedDiffPath("a/x.png and b/x.png"), ["a/x.png", "b/x.png"]);
  const diff = [
    'diff --git "a/assets/foo and bar.png" "b/assets/foo and bar.png"',
    "index 5555555..6666666 100644",
    'Binary files "a/assets/foo and bar.png" and "b/assets/foo and bar.png" differ',
  ].join("\n");
  const files = parseUnifiedDiff(diff);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "assets/foo and bar.png");
  assert.equal(files[0].oldPath, undefined);
  assert.equal(files[0].binary, true);
});

test("parseUnifiedDiff handles an escaped quote-space inside a quoted header path (ENC-1014)", () => {
  const diff = [
    'diff --git "a/weird\\" name.ts" "b/weird\\" name.ts"',
    '--- "a/weird\\" name.ts"',
    '+++ "b/weird\\" name.ts"',
    "@@ -1,1 +1,1 @@",
    "-old",
    "+new",
  ].join("\n");
  const files = parseUnifiedDiff(diff);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'weird" name.ts');
});

test("isFinishedStatus covers exactly done, failed, and stopped (ENC-1010)", () => {
  for (const status of ["done", "failed", "stopped"]) assert.equal(isFinishedStatus(status), true, status);
  for (const status of ["running", "waiting", "completing", "idle", "provisioning", "", null, undefined, 42]) {
    assert.equal(isFinishedStatus(status), false, String(status));
  }
});

test("isArchivableSession requires unarchived, not live, and finished (ENC-1010)", () => {
  assert.equal(isArchivableSession({ archived: false, live: false, status: "done" }), true);
  assert.equal(isArchivableSession({ archived: true, live: false, status: "done" }), false);
  assert.equal(isArchivableSession({ archived: false, live: true, status: "failed" }), false);
  assert.equal(isArchivableSession({ archived: false, live: false, status: "running" }), false);
  assert.equal(isArchivableSession({ archived: false, live: false, status: "completing" }), false, "CAC-97 held sessions are not archivable yet");
  assert.equal(isArchivableSession({}), false);
  assert.equal(isArchivableSession(null), false);
});

test("deriveSessionFacets excludes archived from status buckets but counts them by environment (ENC-1010)", () => {
  const facets = deriveSessionFacets([
    { status: "running", archived: false, environment: "env-a" },
    { status: "done", archived: false, environment: "env-a" },
    { status: "done", archived: true, environment: "env-b" },
    { status: "waiting", archived: false, environment: null },
    { status: "mystery", archived: false, environment: "" },
  ]);
  assert.deepEqual(facets, {
    status: { active: 2, waiting: 1, completing: 0, done: 1, failed: 0, stopped: 0 },
    environments: { "env-a": 2, "env-b": 1 },
    archived: 1,
  });
});

test("parsePagingParams defaults and validates limit/offset for both paged routes (ENC-1010)", () => {
  assert.deepEqual(parsePagingParams(new URL("http://x/api/sessions")), { limit: 50, offset: 0 });
  assert.deepEqual(parsePagingParams(new URL("http://x/api/wake?limit=7&offset=3")), { limit: 7, offset: 3 });
  assert.deepEqual(parsePagingParams(new URL("http://x/?limit=0")), {
    error: "limit must be an integer between 1 and 200",
  });
  assert.deepEqual(parsePagingParams(new URL("http://x/?limit=201")), {
    error: "limit must be an integer between 1 and 200",
  });
  assert.deepEqual(parsePagingParams(new URL("http://x/?offset=-1")), {
    error: "offset must be a non-negative integer",
  });
  assert.deepEqual(parsePagingParams(new URL("http://x/?limit=1.5")), {
    error: "limit must be an integer between 1 and 200",
  });
});

test("parseSessionViewFromSearch and buildSessionViewSearch round-trip tab, filters, and focus (ENC-1015)", () => {
  assert.deepEqual(parseSessionViewFromSearch("?tab=tool-calls&q=gradle&status=failed&type=exec&focus=call-1"), {
    tab: "toolcalls",
    q: "gradle",
    status: "failed",
    type: "exec",
    focus: "call-1",
  });
  assert.equal(
    buildSessionViewSearch({ tab: "toolcalls", q: "gradle", status: "failed", type: "exec", focus: "call-1" }),
    "?tab=tool-calls&q=gradle&status=failed&type=exec&focus=call-1",
  );
  assert.deepEqual(parseSessionViewFromSearch(buildSessionViewSearch({ tab: "processes", q: "sleep", status: "running" })), {
    tab: "processes",
    q: "sleep",
    status: "running",
  });
  assert.deepEqual(parseSessionViewFromSearch("?tab=events&type="), { tab: "events", type: "" });
  assert.equal(buildSessionViewSearch({ tab: "events", type: "" }), "?tab=events&type=");
  assert.deepEqual(parseSessionViewFromSearch("?tab=bogus&q=x"), { q: "x" });
  assert.deepEqual(parseSessionViewFromSearch(""), {});
  const focusId = "call/with spaces+special";
  const built = buildSessionViewSearch({ tab: "toolcalls", focus: focusId });
  assert.equal(parseSessionViewFromSearch(built).focus, focusId);
  assert.ok(!built.includes("call/with"), "focus is percent-encoded in the search string");
  assert.equal(buildSessionViewSearch({ tab: "notes" }), "?tab=notes");
});

void test("EVENT_DESCRIPTORS covers every EVENT_TYPES entry with label, badge, and summary (ENC-1139)", () => {
  for (const type of EVENT_TYPES) {
    const descriptor = EVENT_DESCRIPTORS[type];
    assert.ok(descriptor, `descriptor exists for ${type}`);
    assert.ok(descriptor.label.trim().length > 0, `${type} label is non-empty`);
    assert.ok(descriptor.badge.trim().length > 0, `${type} badge is non-empty`);
    assert.ok(descriptor.summary({}).trim().length > 0, `${type} summary for {} is non-empty`);
    assert.ok(Array.isArray(descriptor.fields({})), `${type} fields for {} is an array`);
  }
});

void test("event descriptors derive human summaries from real payloads (ENC-1139)", () => {
  assert.ok(
    EVENT_DESCRIPTORS["session.state_changed"].summary({ from: "running", status: "waiting" }).includes("->"),
    "state_changed summary shows the transition",
  );
  assert.ok(
    EVENT_DESCRIPTORS["session.state_changed"].summary({ status: "running" }).includes("-> running"),
    "state_changed with only the new status still shows the transition marker",
  );
  assert.equal(toolCallFinishedFailed({ error: "boom" }), true, "error payload is a failed tool call");
  assert.equal(toolCallFinishedFailed({ exit_status: 2 }), true, "nonzero exit is a failed tool call");
  assert.equal(toolCallFinishedFailed({ exit_status: 0 }), false, "zero exit is not a failed tool call");
  assert.ok(
    EVENT_DESCRIPTORS["tool_call.finished"].summary({ tool: "session.exec", error: "boom" }).startsWith("Failed:"),
    "failed tool_call.finished summary names the failure",
  );
  assert.equal(
    EVENT_DESCRIPTORS["session.created"].summary({ project: "demo" }),
    "demo",
    "session.created summary prefers real payload fields",
  );
  assert.equal(
    EVENT_DESCRIPTORS["todos.updated"].summary({ todos: [{ status: "done" }, { status: "pending" }] }),
    "1 of 2 todos done",
    "todos.updated summary counts done over total",
  );
});

void test("eventDescriptor falls back for unknown types (ENC-1139)", () => {
  const unknown = eventDescriptor("note.added");
  assert.equal(unknown.label, "Unknown event (note.added)");
  assert.equal(unknown.badge, "?");
  assert.equal(unknown.summary({ text: "hello" }), JSON.stringify({ text: "hello" }));
  assert.deepEqual(unknown.fields({ text: "hello" }), [{ label: "text", value: "hello" }]);
  assert.equal(eventDescriptor("session.created").label, "Session created");
  assert.equal(eventTypeLabel("note.added"), "Unknown event (note.added)");
  assert.equal(eventTypeLabel("other.unknown"), "Unknown event (other.unknown)");
  for (const colliding of ["toString", "constructor", "__proto__"]) {
    const fallback = eventDescriptor(colliding);
    assert.equal(fallback.badge, "?", `${colliding} falls back instead of resolving a prototype member`);
    assert.equal(fallback.label, `Unknown event (${colliding})`);
  }
});
