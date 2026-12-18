// ENC-1011: agents name sessions at creation. Covers the normalize
// helper, the sessions.title column migration, and the MCP -> daemon ->
// store -> API summary path against the shared dashboard harness.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EventStore } from "../src/store.js";
import { normalizeSessionTitle, SESSION_TITLE_MAX_LENGTH } from "../src/session-title.js";
import { McpServer } from "../src/mcp.js";
import { makeTestHarness, cleanupTestHarness } from "./helpers/dashboard-harness.js";

test("normalizeSessionTitle: non-strings and blanks become null", () => {
  assert.equal(normalizeSessionTitle(undefined), null);
  assert.equal(normalizeSessionTitle(null), null);
  assert.equal(normalizeSessionTitle(42), null);
  assert.equal(normalizeSessionTitle({ title: "x" }), null);
  assert.equal(normalizeSessionTitle(["x"]), null);
  assert.equal(normalizeSessionTitle(true), null);
  assert.equal(normalizeSessionTitle(""), null);
  assert.equal(normalizeSessionTitle("   "), null);
  assert.equal(normalizeSessionTitle("\t\n  \r"), null);
});

test("normalizeSessionTitle: control chars become spaces and whitespace collapses", () => {
  assert.equal(normalizeSessionTitle("fix   the\t\tlogin\npage"), "fix the login page");
  assert.equal(normalizeSessionTitle("  padded   name  "), "padded name");
  assert.equal(normalizeSessionTitle("a\u0001b\u007Fc"), "a b c");
  assert.equal(normalizeSessionTitle("one\u0000two"), "one two");
});

test("normalizeSessionTitle: strips bidi, format, C1, and BOM characters", () => {
  assert.equal(normalizeSessionTitle("fix\u202Ethe login"), "fix the login");
  assert.equal(normalizeSessionTitle("a\u200Bb"), "a b");
  assert.equal(normalizeSessionTitle("\uFEFFhello"), "hello");
  assert.equal(normalizeSessionTitle("a\u0085b"), "a b");
  assert.equal(normalizeSessionTitle("a\u2060b\u200Fc"), "a b c");
  // Bidi isolates U+2066-U+2069 (and the deprecated format controls after
  // them in the same block) are stripped too, not just U+2060-U+2064.
  assert.equal(normalizeSessionTitle("a\u2066b\u2069c"), "a b c");
  assert.equal(normalizeSessionTitle("a\u2066\u2067\u2068\u2069b"), "a b");
});

test("normalizeSessionTitle: truncates by code point, not UTF-16 unit", () => {
  const astralAtBoundary = `${"a".repeat(79)}\u{1F600}${"b".repeat(10)}`;
  const out = normalizeSessionTitle(astralAtBoundary);
  assert.equal(out, `${"a".repeat(79)}\u{1F600}`);
  assert.equal(Array.from(out!).length, SESSION_TITLE_MAX_LENGTH);
});

test("normalizeSessionTitle: truncates to 80 chars and trims again", () => {
  const long = "x".repeat(120);
  const out = normalizeSessionTitle(long);
  assert.equal(out, "x".repeat(SESSION_TITLE_MAX_LENGTH));
  assert.equal(out!.length, 80);
  // Char 80 is a space after truncation: the second trim removes it.
  const withSpaceAtBoundary = `${"a".repeat(79)} ${"b".repeat(20)}`;
  assert.equal(normalizeSessionTitle(withSpaceAtBoundary), "a".repeat(79));
  // Exactly 80 chars passes through unchanged.
  const exact = "y".repeat(80);
  assert.equal(normalizeSessionTitle(exact), exact);
});

test("store migration: pre-title sessions table gains a nullable title column, old rows read null", () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-title-migrate-"));
  const path = join(dir, "events.db");
  try {
    const raw = new DatabaseSync(path);
    raw.exec(`
      CREATE TABLE sessions (
        tenant_id   TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        environment TEXT,
        project     TEXT,
        provider    TEXT NOT NULL,
        provider_ref TEXT,
        workdir     TEXT,
        kind        TEXT NOT NULL DEFAULT 'run',
        created_at  TEXT NOT NULL,
        PRIMARY KEY (tenant_id, session_id)
      );
    `);
    raw
      .prepare(
        `INSERT INTO sessions (tenant_id, session_id, environment, project, provider, provider_ref, workdir, kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("t1", "old-session-1", "default", "alpha", "local", null, "/tmp/ws", "run", "2026-12-01T00:00:00.000Z");
    raw.close();

    const store = new EventStore(path);
    try {
      const record = store.getSessionRecord("t1", "old-session-1");
      assert.ok(record, "old row still readable after migration");
      assert.equal(record!.title, null, "old row reads title null (no backfill)");
      const folded = store.foldSessionState("t1", "old-session-1");
      assert.ok(folded);
      assert.equal(folded!.title, null, "folded state reads title null");

      const storedTitle = store.registerSession({
        tenant_id: "t1",
        session_id: "new-session-1",
        environment: "default",
        project: "alpha",
        provider: "local",
        provider_ref: null,
        workdir: "/tmp/ws",
        kind: "run",
        title: "  Named   at   creation  ",
      });
      assert.equal(storedTitle, "Named at creation", "registerSession returns the stored normalized title");
      assert.equal(store.getSessionRecord("t1", "new-session-1")!.title, "Named at creation");
      assert.equal(store.foldSessionState("t1", "new-session-1")!.title, "Named at creation");
    } finally {
      store.close();
    }

    const check = new DatabaseSync(path, { readOnly: true });
    const cols = check.prepare(`PRAGMA table_info(sessions)`).all() as unknown as { name: string }[];
    check.close();
    assert.ok(cols.some((c) => c.name === "title"), "title column exists after migration");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP session.create title flows to create result, list summary, detail, and session.list", { timeout: 60_000 }, async () => {
  const h = await makeTestHarness({ dataDirPrefix: "cac-title-mcp-" });
  try {
    const mcp = new McpServer(h.daemon);
    const parse = (r: Record<string, unknown>): any => {
      const content = r.content as { text: string }[];
      return JSON.parse(content[0].text);
    };

    const named = parse(
      await mcp.callTool("session.create", { environment: "default", project: "alpha", title: "  Fix   the login page " }),
    );
    assert.equal(named.title, "Fix the login page", "create result includes the normalized title when set");

    const unnamed = parse(
      await mcp.callTool("session.create", { environment: "default", project: "beta" }),
    );
    assert.equal("title" in unnamed, true, "create result carries title when unnamed");
    assert.equal(unnamed.title, null, "create result reads null when unnamed");

    const blank = parse(
      await mcp.callTool("session.create", { environment: "default", project: "gamma", title: "   " }),
    );
    assert.equal(blank.title, null, "blank title normalizes to unnamed and reads null");

    // API list summary (null-when-unnamed convention).
    const listRes = await fetch(`${h.base}/api/sessions`, { headers: h.asOwner });
    assert.equal(listRes.status, 200);
    const list = (await listRes.json()) as any[];
    const byId = new Map(list.map((s) => [s.session_id, s]));
    assert.equal(byId.get(named.session_id).title, "Fix the login page", "list summary carries title");
    assert.equal(byId.get(unnamed.session_id).title, null, "list summary reads null when unnamed");
    assert.equal(byId.get(blank.session_id).title, null, "list summary reads null for blank title");

    // API detail summary (folded state spread).
    const detailRes = await fetch(`${h.base}/api/sessions/${named.session_id}`, { headers: h.asOwner });
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as any;
    assert.equal(detail.title, "Fix the login page", "detail carries title");
    const unnamedDetailRes = await fetch(`${h.base}/api/sessions/${unnamed.session_id}`, { headers: h.asOwner });
    const unnamedDetail = (await unnamedDetailRes.json()) as any;
    assert.equal(unnamedDetail.title, null, "detail reads null when unnamed");

    // MCP session.list mapping carries the title too.
    const mcpList = parse(await mcp.callTool("session.list", {})) as any[];
    const mcpById = new Map(mcpList.map((s) => [s.session_id, s]));
    assert.equal(mcpById.get(named.session_id).title, "Fix the login page");
    assert.equal(mcpById.get(unnamed.session_id).title, null);
  } finally {
    await cleanupTestHarness(h);
  }
});
