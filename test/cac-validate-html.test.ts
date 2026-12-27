// CAC-102: cac-validate-html helper installed by both curated
// setup scripts is the fast-loop advisory check for living HTML.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseOutboxManifest } from "../src/artifact-outbox.js";
import {
  NODE_SETUP_SCRIPT,
  PYTHON_SETUP_SCRIPT,
  SETUP_SCRIPTS,
  VALIDATE_BEGIN_MARKER,
  VALIDATE_END_MARKER,
  extractValidateHelper,
  repoFileText,
} from "./helpers/validate-html.js";

interface Fixture {
  root: string;
  helper: string;
}

const DEFAULT_KEYS = '{"title":{"type":"string","default":""},"count":{"type":"number","default":0},"tags":{"type":"array","default":[]}}';
const DEFAULT_SCHEMA = `{"version":1,"keys":${DEFAULT_KEYS}}`;
const DEFAULT_SCRIPT = [
  "window.addEventListener('load', async () => {",
  "  const state = await window.CACBridge.getState();",
  "  const el = document.getElementById('title');",
  "  if (el && typeof state.title === 'string') el.textContent = state.title;",
  "});",
  "document.getElementById('title').addEventListener('change', async () => {",
  "  const state = await window.CACBridge.getState();",
  "  await window.CACBridge.setState(state);",
  "});",
].join("\n");

function schemaTag(keysJson: string): string {
  return `<script type="application/json" data-cac-state-schema>${keysJson}</script>`;
}

function page(opts: { schema?: string | null; head?: string; body?: string; script?: string } = {}): string {
  const schema = opts.schema === null ? "" : schemaTag(opts.schema ?? DEFAULT_SCHEMA);
  const script = opts.script ?? DEFAULT_SCRIPT;
  return [
    "<!doctype html>",
    "<html><head>",
    schema,
    opts.head ?? "",
    "</head><body>",
    opts.body ?? '<div id="title"></div>',
    `<script>\n${script}\n</script>`,
    "</body></html>",
    "",
  ].join("\n");
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "cac-validate-html-"));
  const helper = join(root, "cac-validate-html");
  writeFileSync(helper, extractValidateHelper(PYTHON_SETUP_SCRIPT));
  chmodSync(helper, 0o755);
  return { root, helper };
}

function runHelper(fx: Fixture, args: string[], opts: { timeout?: number } = {}) {
  return spawnSync(fx.helper, args, {
    encoding: "utf8",
    timeout: opts.timeout,
    env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}` },
  });
}

function writePage(fx: Fixture, name: string, content: string): string {
  const p = join(fx.root, name);
  writeFileSync(p, content);
  return p;
}

function assertFails(run: SpawnSyncReturns<string>, needle: RegExp): void {
  assert.notEqual(run.status, 0, `expected failure, stderr: ${run.stderr}`);
  assert.match(run.stderr, needle);
  assert.equal(run.stdout, "", "no stdout path on failure");
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

void test("cac-validate-html: both setup scripts install the identical helper loudly", () => {
  for (const script of SETUP_SCRIPTS) {
    const text = repoFileText(script);
    assert.ok(text.includes("$SUDO tee /usr/local/bin/cac-validate-html"), `${script} installs to /usr/local/bin`);
    assert.ok(text.includes("$SUDO chmod 0755 /usr/local/bin/cac-validate-html"), `${script} installs executable`);
    assert.ok(text.includes("command -v cac-validate-html >/dev/null"), `${script} fail-loud check names the helper`);
    assert.equal(countOccurrences(text, VALIDATE_BEGIN_MARKER), 1, `${script} has one BEGIN marker`);
    assert.equal(countOccurrences(text, VALIDATE_END_MARKER), 1, `${script} has one END marker`);
  }
  assert.equal(
    extractValidateHelper(PYTHON_SETUP_SCRIPT),
    extractValidateHelper(NODE_SETUP_SCRIPT),
    "heredoc bodies are byte-identical across scripts",
  );
  const pythonText = repoFileText(PYTHON_SETUP_SCRIPT);
  assert.match(pythonText, /\bnodejs\b/, "python script installs nodejs");
  assert.ok(pythonText.includes("command -v node >/dev/null"), "python script checks node");
  const fx = makeFixture();
  try {
    const helperCheck = spawnSync(process.execPath, ["--check", fx.helper], { encoding: "utf8" });
    assert.equal(helperCheck.status, 0, helperCheck.stderr);
    for (const script of SETUP_SCRIPTS) {
      const scriptPath = fileURLToPath(new URL(`../../${script}`, import.meta.url));
      const scriptCheck = spawnSync("bash", ["-n", scriptPath], { encoding: "utf8" });
      assert.equal(scriptCheck.status, 0, scriptCheck.stderr);
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: valid living HTML passes and prints the path as given", () => {
  const fx = makeFixture();
  try {
    const p = writePage(fx, "ok.html", page());
    const run = runHelper(fx, [p]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, `${p}\n`);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: --state serves the sample state to the page", () => {
  const fx = makeFixture();
  try {
    const script = [
      "window.addEventListener('load', async () => {",
      "  const state = await window.CACBridge.getState();",
      "  if (state.title !== 'Hello') throw new Error('missing expected title');",
      "  document.getElementById('title').textContent = state.title;",
      "  await window.CACBridge.setState(state);",
      "});",
    ].join("\n");
    const p = writePage(fx, "stateful.html", page({ script }));
    const state = join(fx.root, "sample-state.json");
    writeFileSync(state, JSON.stringify({ title: "Hello", count: 2, tags: ["a"] }));
    const run = runHelper(fx, [p, "--state", state]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, `${p}\n`);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: rejects forbidden APIs, external refs, and bad schemas", () => {
  const fx = makeFixture();
  try {
    const cases: Array<{ name: string; html: string; needle: RegExp }> = [
      {
        name: "localstorage",
        html: page({ script: "window.addEventListener('load', () => { localStorage.setItem('x', '1'); });" }),
        needle: /localStorage/,
      },
      {
        name: "sessionstorage",
        html: page({ script: "window.addEventListener('load', () => { sessionStorage.setItem('x', '1'); });" }),
        needle: /sessionStorage/,
      },
      { name: "relative-script", html: page({ head: '<script src="app.js"></script>' }), needle: /app\.js/ },
      { name: "relative-img", html: page({ body: '<div id="title"></div><img src="pic.png" alt="">' }), needle: /pic\.png/ },
      {
        name: "https-stylesheet",
        html: page({ head: '<link rel="stylesheet" href="https://example.com/x.css">' }),
        needle: /https:\/\/example\.com\/x\.css/,
      },
      { name: "missing-schema", html: page({ schema: null }), needle: /schema/ },
      { name: "duplicate-schema", html: page({ head: schemaTag(DEFAULT_SCHEMA) }), needle: /exactly one state schema/ },
      { name: "invalid-json-schema", html: page({ schema: "{not json" }), needle: /invalid JSON/ },
      {
        name: "key-without-default",
        html: page({ schema: '{"version":1,"keys":{"title":{"type":"string"}}}' }),
        needle: /missing a default/,
      },
      {
        name: "default-type-mismatch",
        html: page({ schema: '{"version":1,"keys":{"title":{"type":"string","default":3}}}' }),
        needle: /title.*does not match type string/,
      },
      {
        name: "unknown-schema-type",
        html: page({ schema: '{"version":1,"keys":{"title":{"type":"widget","default":""}}}' }),
        needle: /unknown type/,
      },
      { name: "syntax-error", html: page({ script: "const x = ;" }), needle: /script error/ },
      {
        name: "runtime-throw",
        html: page({ script: "window.addEventListener('load', () => { throw new Error('boom-load'); });" }),
        needle: /script error: boom-load/,
      },
      {
        name: "setstate-non-object",
        html: page({ script: "window.addEventListener('load', async () => { await window.CACBridge.setState(42); });" }),
        needle: /setState expects one JSON object/,
      },
    ];
    for (const c of cases) {
      const p = writePage(fx, `${c.name}.html`, c.html);
      assertFails(runHelper(fx, [p]), c.needle);
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: usage errors and bad sample state fail", () => {
  const fx = makeFixture();
  try {
    const p = writePage(fx, "ok.html", page());
    assertFails(runHelper(fx, []), /exactly one/);
    assertFails(runHelper(fx, [p, p]), /exactly one/);
    assertFails(runHelper(fx, [join(fx.root, "ghost.html")]), /not a regular readable file/);
    assertFails(runHelper(fx, [p, "--state", join(fx.root, "nope.json")]), /state: cannot read/);
    const badJson = join(fx.root, "bad.json");
    writeFileSync(badJson, "{oops");
    assertFails(runHelper(fx, [p, "--state", badJson]), /state: invalid JSON/);
    const unknownKey = join(fx.root, "unknown.json");
    writeFileSync(unknownKey, JSON.stringify({ nope: 1 }));
    assertFails(runHelper(fx, [p, "--state", unknownKey]), /nope.*not in schema/);
    const wrongType = join(fx.root, "wrong.json");
    writeFileSync(wrongType, JSON.stringify({ title: 3 }));
    assertFails(runHelper(fx, [p, "--state", wrongType]), /title.*does not match type string/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: manifest migrations gate the sample state", () => {
  const fx = makeFixture();
  try {
    const migKeys = '{"version":1,"keys":{"title":{"type":"string","default":""},"status":{"type":"string","default":"draft"}}}';
    const script = [
      "window.addEventListener('load', async () => {",
      "  const state = await window.CACBridge.getState();",
      "  document.getElementById('title').textContent = typeof state.title === 'string' ? state.title : '';",
      "});",
    ].join("\n");
    const doc = writePage(fx, "doc.html", page({ schema: migKeys, script }));
    const sample = join(fx.root, "sample.json");
    writeFileSync(sample, JSON.stringify({ old_title: "Hi", legacy: 1 }));
    const writeManifest = (name: string, value: unknown): string => {
      const m = join(fx.root, name);
      writeFileSync(m, JSON.stringify(value));
      return m;
    };
    const good = writeManifest("good-manifest.json", {
      version: 1,
      items: [{
        filename: "doc.html",
        replaces_item_id: "item-1",
        migrations: { renames: { old_title: "title" }, drops: ["legacy"], defaults: { status: "draft" } },
      }],
    });
    const goodRun = runHelper(fx, [doc, "--state", sample, "--manifest", good]);
    assert.equal(goodRun.status, 0, goodRun.stderr);
    assert.equal(goodRun.stdout, `${doc}\n`);

    const noDrops = writeManifest("no-drops.json", {
      version: 1,
      items: [{
        filename: "doc.html",
        replaces_item_id: "item-1",
        migrations: { renames: { old_title: "title" }, defaults: { status: "draft" } },
      }],
    });
    const noDropsRun = runHelper(fx, [doc, "--state", sample, "--manifest", noDrops]);
    assertFails(noDropsRun, /legacy/);
    assert.match(noDropsRun.stderr, /silently lost/);

    const badTarget = writeManifest("bad-target.json", {
      version: 1,
      items: [{
        filename: "doc.html",
        replaces_item_id: "item-1",
        migrations: { renames: { old_title: "bogus" }, drops: ["legacy"], defaults: { status: "draft" } },
      }],
    });
    assertFails(runHelper(fx, [doc, "--state", sample, "--manifest", badTarget]), /bogus/);

    const otherFile = writeManifest("other.json", {
      version: 1,
      items: [{ filename: "other.html", replaces_item_id: "item-1" }],
    });
    assertFails(runHelper(fx, [doc, "--state", sample, "--manifest", otherFile]), /no entry for doc\.html/);

    const renamesOnEntry = writeManifest("renames-on-entry.json", {
      version: 1,
      items: [{
        filename: "doc.html",
        replaces_item_id: "item-1",
        renames: { old_title: "title" },
      }],
    });
    assertFails(runHelper(fx, [doc, "--state", sample, "--manifest", renamesOnEntry]), /manifest:.*renames/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: page code cannot escape the sandbox to force exit 0", () => {
  const fx = makeFixture();
  try {
    const script = [
      "window.addEventListener('load', async () => {",
      "  try { document.getElementById.constructor('return process')().exit(0); } catch (e) {}",
      "  await window.CACBridge.setState({ bogus: 1 });",
      "});",
    ].join("\n");
    const p = writePage(fx, "escape.html", page({ script }));
    assertFails(runHelper(fx, [p], { timeout: 10000 }), /bogus/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: a synchronous infinite loop fails fast with a script error", () => {
  const fx = makeFixture();
  try {
    const p = writePage(fx, "loop.html", page({ script: "while (true) {}" }));
    const started = Date.now();
    const run = runHelper(fx, [p], { timeout: 20000 });
    const elapsed = Date.now() - started;
    assert.equal(run.error, undefined, `helper must finish on its own: ${String(run.error)}`);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /script error/);
    assert.ok(elapsed < 15000, `loop page failed fast, took ${elapsed}ms`);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: a top-level loop after an await fails with a timed-out script error", () => {
  const fx = makeFixture();
  try {
    const script = "const s = await window.CACBridge.getState();\nwhile (true) {}";
    const p = writePage(fx, "post-await-loop.html", page({ script }));
    const started = Date.now();
    const run = runHelper(fx, [p], { timeout: 30000 });
    const elapsed = Date.now() - started;
    assert.equal(run.error, undefined, `helper must finish on its own: ${String(run.error)}`);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /script error: timed out after 5s/);
    assert.equal(run.stdout, "", "no stdout path on failure");
    assert.ok(elapsed < 15000, `post-await loop page failed fast, took ${elapsed}ms`);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: a load-handler loop after an await fails with a timed-out script error", () => {
  const fx = makeFixture();
  try {
    const script = [
      "window.addEventListener('load', async () => {",
      "  const s = await window.CACBridge.getState();",
      "  while (true) {}",
      "});",
    ].join("\n");
    const p = writePage(fx, "handler-post-await-loop.html", page({ script }));
    const started = Date.now();
    const run = runHelper(fx, [p], { timeout: 30000 });
    const elapsed = Date.now() - started;
    assert.equal(run.error, undefined, `helper must finish on its own: ${String(run.error)}`);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /script error: timed out after 5s/);
    assert.equal(run.stdout, "", "no stdout path on failure");
    assert.ok(elapsed < 15000, `post-await handler loop page failed fast, took ${elapsed}ms`);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: a circular setState value fails with a script error", () => {
  const fx = makeFixture();
  try {
    const script = [
      "window.addEventListener('load', async () => {",
      "  const bad = { bogus: 1 };",
      "  bad.self = bad;",
      "  await window.CACBridge.setState(bad);",
      "});",
    ].join("\n");
    const p = writePage(fx, "circular-setstate.html", page({ script }));
    assertFails(runHelper(fx, [p]), /script error: setState value is not JSON-serializable/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: a BigInt setState value fails with a script error", () => {
  const fx = makeFixture();
  try {
    const script = "window.addEventListener('load', async () => { await window.CACBridge.setState({ title: 10n }); });";
    const p = writePage(fx, "bigint-setstate.html", page({ script }));
    assertFails(runHelper(fx, [p]), /script error: setState value is not JSON-serializable/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: a page interval does not keep the helper alive", () => {
  const fx = makeFixture();
  try {
    const script = "setInterval(() => {}, 1000);\nwindow.addEventListener('load', () => {});";
    const p = writePage(fx, "interval.html", page({ script }));
    const started = Date.now();
    const run = runHelper(fx, [p], { timeout: 10000 });
    const elapsed = Date.now() - started;
    assert.equal(run.error, undefined, `helper must exit on its own: ${String(run.error)}`);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, `${p}\n`);
    assert.ok(elapsed < 8000, `interval page exited promptly, took ${elapsed}ms`);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: every setState call is checked, not only the last", () => {
  const fx = makeFixture();
  try {
    const script = [
      "window.addEventListener('load', async () => {",
      "  await window.CACBridge.setState({ bogus: 1 });",
      "  await window.CACBridge.setState({ title: 'ok' });",
      "});",
    ].join("\n");
    const p = writePage(fx, "bad-then-good.html", page({ script }));
    assertFails(runHelper(fx, [p]), /bogus/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: a delayed bad setState from a timer is checked", () => {
  const fx = makeFixture();
  try {
    const script = [
      "window.addEventListener('load', () => {",
      "  setTimeout(async () => { await window.CACBridge.setState({ bogus: 1 }); }, 0);",
      "});",
    ].join("\n");
    const p = writePage(fx, "delayed.html", page({ script }));
    assertFails(runHelper(fx, [p]), /bogus/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: srcset, poster, and quoted attributes are scanned", () => {
  const fx = makeFixture();
  try {
    const cases: Array<{ name: string; html: string; needle: RegExp }> = [
      {
        name: "srcset-external",
        html: page({ body: '<div id="title"></div><img srcset="https://example.com/x.png 1x" alt="">' }),
        needle: /https:\/\/example\.com\/x\.png/,
      },
      {
        name: "quoted-gt-img",
        html: page({ body: '<div id="title"></div><img alt="a > b" src="pic.png">' }),
        needle: /pic\.png/,
      },
      {
        name: "poster-external",
        html: page({ body: '<div id="title"></div><video poster="https://example.com/p.jpg"></video>' }),
        needle: /https:\/\/example\.com\/p\.jpg/,
      },
    ];
    for (const c of cases) {
      const p = writePage(fx, `${c.name}.html`, c.html);
      assertFails(runHelper(fx, [p]), c.needle);
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: top-level bindings are shared across script blocks", () => {
  const fx = makeFixture();
  try {
    const p = writePage(
      fx,
      "two-blocks.html",
      page({
        head: "<script>const sharedCount = 3;</script>",
        script: "window.addEventListener('load', () => { document.getElementById('title').textContent = String(sharedCount); });",
      }),
    );
    const run = runHelper(fx, [p]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, `${p}\n`);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: manifest schema checks run without sample state", () => {
  const fx = makeFixture();
  try {
    const doc = writePage(fx, "doc.html", page());
    const writeManifest = (name: string, value: unknown): string => {
      const m = join(fx.root, name);
      writeFileSync(m, JSON.stringify(value));
      return m;
    };
    const badRename = writeManifest("bad-rename.json", {
      version: 1,
      items: [{
        filename: "doc.html",
        replaces_item_id: "item-1",
        migrations: { renames: { old_title: "bogus" } },
      }],
    });
    assertFails(runHelper(fx, [doc, "--manifest", badRename]), /bogus/);

    const sample = join(fx.root, "sample.json");
    writeFileSync(sample, JSON.stringify({ title: "x" }));
    const badDefault = writeManifest("bad-default.json", {
      version: 1,
      items: [{
        filename: "doc.html",
        replaces_item_id: "item-1",
        migrations: { defaults: { title: 123 } },
      }],
    });
    assertFails(
      runHelper(fx, [doc, "--state", sample, "--manifest", badDefault]),
      /title.*does not match type string/,
    );

    const subEntry = writeManifest("sub-entry.json", {
      version: 1,
      items: [{ filename: "sub/doc.html", replaces_item_id: "item-1" }],
    });
    assertFails(runHelper(fx, [`${fx.root}/./doc.html`, "--manifest", subEntry]), /no entry for doc\.html/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-validate-html: helper verdict agrees with parseOutboxManifest on a shared corpus", () => {
  const fx = makeFixture();
  try {
    const doc = writePage(fx, "doc.html", page());
    const fixtures: Array<{ name: string; value: unknown }> = [
      {
        name: "valid-minimal",
        value: {
          version: 1,
          items: [{ filename: "doc.html", replaces_item_id: "item-1" }],
        },
      },
      {
        name: "valid-full-migrations",
        value: {
          version: 1,
          items: [{
            filename: "doc.html",
            replaces_item_id: "item-1",
            migrations: { renames: { old_title: "title" }, drops: ["legacy"], defaults: { count: 0 } },
          }],
        },
      },
      {
        name: "traversal-filename",
        value: {
          version: 1,
          items: [{ filename: "../doc.html", replaces_item_id: "item-1" }],
        },
      },
      {
        name: "duplicate-filename",
        value: {
          version: 1,
          items: [
            { filename: "doc.html", replaces_item_id: "item-1" },
            { filename: "doc.html", replaces_item_id: "item-2" },
          ],
        },
      },
      {
        name: "tenant-key-at-root",
        value: {
          version: 1,
          tenant_id: "tenant-1",
          items: [{ filename: "doc.html", replaces_item_id: "item-1" }],
        },
      },
      {
        name: "renames-on-entry",
        value: {
          version: 1,
          items: [{
            filename: "doc.html",
            replaces_item_id: "item-1",
            renames: { old_title: "title" },
          }],
        },
      },
      {
        name: "proto-rename-target",
        value: {
          version: 1,
          items: [{
            filename: "doc.html",
            replaces_item_id: "item-1",
            migrations: { renames: { old_title: "__proto__" } },
          }],
        },
      },
      {
        name: "rename-chain",
        value: {
          version: 1,
          items: [{
            filename: "doc.html",
            replaces_item_id: "item-1",
            migrations: { renames: { old_title: "title", title: "count" } },
          }],
        },
      },
    ];
    for (const fixture of fixtures) {
      const manifestPath = join(fx.root, `${fixture.name}-manifest.json`);
      writeFileSync(manifestPath, JSON.stringify(fixture.value));
      const canonical = parseOutboxManifest(fixture.value);
      const run = runHelper(fx, [doc, "--manifest", manifestPath]);
      const helperOk = run.status === 0;
      const canonicalErrors = canonical.ok ? [] : canonical.errors;
      assert.equal(
        helperOk,
        canonical.ok,
        `${fixture.name}: helper ok=${String(helperOk)} canonical ok=${String(canonical.ok)} helper stderr=${run.stderr} canonical errors=${canonicalErrors.join("; ")}`,
      );
      if (canonical.ok) {
        assert.equal(run.stdout, `${doc}\n`, `${fixture.name}: valid fixture prints the target`);
      } else {
        assert.equal(run.stdout, "", `${fixture.name}: invalid fixture prints no path`);
      }
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
