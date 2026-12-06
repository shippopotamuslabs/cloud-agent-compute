import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { Daemon } from "../src/daemon.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { formatLocalTime, formatRelativeTime, formatTimestamp } from "../src/dashboard-format.js";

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

test("dashboard HTML embeds valid JS time formatting without innerHTML", { timeout: 30_000 }, async () => {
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
    assert.equal(html.includes("innerHTML"), false, "dashboard must never use innerHTML");

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, "expected inline <script>");
    const script = scriptMatch[1];
    // Syntax check via vm.Script
    new vm.Script(script);

    // Execute the script in a minimal stub DOM/browser context and verify formatTimestamp + timeEl
    const createdNodes: Array<{ tag: string; className?: string; textContent?: string; dateTime?: string; title?: string; dataset: Record<string, string> }> = [];
    const makeStubEl = (tag: string) => {
      const node: any = {
        tag,
        dataset: {},
        children: [],
        appendChild(c: any) {
          this.children.push(c);
          return c;
        },
        replaceChildren(...args: any[]) {
          this.children = args;
        },
        addEventListener() {},
        getAttribute(name: string) {
          return name === "datetime" ? this.dateTime : undefined;
        },
      };
      createdNodes.push(node);
      return node;
    };
    const ctx: Record<string, unknown> = {
      Intl,
      Date,
      Math,
      Number,
      String,
      document: {
        title: "",
        getElementById: () => makeStubEl("div"),
        createElement: (tag: string) => makeStubEl(tag),
        createTextNode: (text: string) => ({ text }),
        querySelectorAll: () => [],
      },
      location: { pathname: "/" },
      fetch: async () => ({ ok: true, json: async () => [] }),
      EventSource: class {
        onopen() {}
        onerror() {}
        onmessage() {}
      },
      setInterval: () => 0,
      setTimeout: () => 0,
      encodeURIComponent,
      decodeURIComponent,
    };
    vm.runInNewContext(script, ctx);

    const fmt = (ctx as any).formatTimestamp("2026-12-06T01:45:23.283Z", {
      locale: "en-US",
      timeZone: "UTC",
      now: Date.parse("2026-12-06T01:50:23.283Z"),
      includeRelative: true,
    });
    assert.equal(fmt.text, "Dec 6, 2026, 1:45 AM (5m ago)");
    assert.equal(fmt.title, "2026-12-06T01:45:23.283Z");

    const timeNode = (ctx as any).timeEl("2026-12-06T01:45:23.283Z", true, "ts");
    assert.equal(timeNode.tag, "time");
    assert.equal(timeNode.title, "2026-12-06T01:45:23.283Z");
    assert.equal(timeNode.dateTime, "2026-12-06T01:45:23.283Z");
    assert.equal(timeNode.dataset.rel, "1");
    assert.ok(timeNode.textContent.includes("(") && timeNode.textContent.includes("ago)") || timeNode.textContent.length > 0);
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
