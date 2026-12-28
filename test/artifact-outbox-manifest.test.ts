// CAC-100: outbox manifest convention. The manifest is a
// reserved artifact inside outbox/, not a daemon event or store
// field. Unit tests pin parseOutboxManifest validation and the
// reference migration semantics. The integration test proves the
// daemon transfers the manifest like any other file: the latest
// capture wins and another tenant sees nothing.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  OUTBOX_MANIFEST_FILENAME,
  applyOutboxStateMigrations,
  isOutboxManifestFilename,
  outboxManifestEntryFor,
  parseOutboxManifest,
  type OutboxManifest,
} from "../src/artifact-outbox.js";
import { assembleCapturedArtifacts } from "../src/artifact-capture.js";
import { tenantPrincipal } from "../src/principal.js";
import { TENANT_A, TENANT_B, sha256Hex, startRig } from "./helpers/artifact-harness.js";

const FULL_MANIFEST: unknown = {
  version: 1,
  items: [
    { filename: "notes/new-doc.md" },
    {
      filename: "notes/updated-doc.md",
      replaces_item_id: "item-123",
      schema_version: 2,
      schema_hash: "abc123",
      migrations: {
        renames: { old_title: "title" },
        drops: ["legacy"],
        defaults: { status: "draft", count: 0 },
      },
    },
  ],
};

function expectOk(value: unknown): OutboxManifest {
  const result = parseOutboxManifest(value);
  if (!result.ok) assert.fail(`expected ok, got errors: ${result.errors.join("; ")}`);
  return result.manifest;
}

function expectReject(value: unknown, needle: RegExp): void {
  const result = parseOutboxManifest(value);
  assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(value)}`);
  if (!result.ok) {
    assert.match(result.errors.join("; "), needle);
  }
}

void test("parseOutboxManifest: valid full manifest parses (new doc and update)", () => {
  const manifest = expectOk(FULL_MANIFEST);
  assert.deepEqual(manifest, FULL_MANIFEST);
  assert.equal(outboxManifestEntryFor(manifest, "notes/updated-doc.md")?.replaces_item_id, "item-123");
  assert.equal(outboxManifestEntryFor(manifest, "notes/missing.md"), undefined);
});

void test("parseOutboxManifest: minimal entry with filename only parses", () => {
  assert.deepEqual(expectOk({ version: 1, items: [{ filename: "a.txt" }] }), {
    version: 1,
    items: [{ filename: "a.txt" }],
  });
});

void test("parseOutboxManifest: empty items array parses", () => {
  assert.deepEqual(expectOk({ version: 1, items: [] }), { version: 1, items: [] });
});

const REJECTS: Array<{ name: string; value: unknown; needle: RegExp }> = [
  { name: "string root", value: "nope", needle: /root/ },
  { name: "array root", value: [], needle: /root/ },
  { name: "null root", value: null, needle: /root/ },
  { name: "unknown root key", value: { version: 1, items: [], extra: 1 }, needle: /extra/ },
  { name: "tenant_id at root", value: { version: 1, items: [], tenant_id: "t" }, needle: /tenant_id/ },
  { name: "tenant at root", value: { version: 1, items: [], tenant: "t" }, needle: /tenant/ },
  {
    name: "tenant_id in entry",
    value: { version: 1, items: [{ filename: "a.txt", tenant_id: "t" }] },
    needle: /tenant_id/,
  },
  { name: "version 2", value: { version: 2, items: [] }, needle: /version/ },
  { name: "missing version", value: { items: [] }, needle: /version/ },
  { name: "string version", value: { version: "1", items: [] }, needle: /version/ },
  { name: "missing items", value: { version: 1 }, needle: /items/ },
  { name: "non-array items", value: { version: 1, items: {} }, needle: /items/ },
  { name: "non-object entry", value: { version: 1, items: ["a.txt"] }, needle: /items\[0\]/ },
  { name: "missing filename", value: { version: 1, items: [{}] }, needle: /filename/ },
  {
    name: "traversal filename ../evil.html",
    value: { version: 1, items: [{ filename: "../evil.html" }] },
    needle: /filename/,
  },
  {
    name: "traversal filename sub/../../evil.html",
    value: { version: 1, items: [{ filename: "sub/../../evil.html" }] },
    needle: /filename/,
  },
  {
    name: "absolute filename /etc/passwd",
    value: { version: 1, items: [{ filename: "/etc/passwd" }] },
    needle: /filename/,
  },
  {
    name: "backslash filename",
    value: { version: 1, items: [{ filename: "sub\\evil.html" }] },
    needle: /filename/,
  },
  {
    name: "empty segment filename a//b.html",
    value: { version: 1, items: [{ filename: "a//b.html" }] },
    needle: /filename/,
  },
  {
    name: "entry filename is the manifest itself",
    value: { version: 1, items: [{ filename: OUTBOX_MANIFEST_FILENAME }] },
    needle: /filename/,
  },
  {
    name: "duplicate filename",
    value: { version: 1, items: [{ filename: "a.txt" }, { filename: "a.txt" }] },
    needle: /duplicate filename/,
  },
  {
    name: "duplicate replaces_item_id",
    value: {
      version: 1,
      items: [
        { filename: "a.txt", replaces_item_id: "item-1" },
        { filename: "b.txt", replaces_item_id: "item-1" },
      ],
    },
    needle: /replaces_item_id/,
  },
  {
    name: "empty replaces_item_id",
    value: { version: 1, items: [{ filename: "a.txt", replaces_item_id: "" }] },
    needle: /replaces_item_id/,
  },
  {
    name: "whitespace replaces_item_id",
    value: { version: 1, items: [{ filename: "a.txt", replaces_item_id: "has space" }] },
    needle: /replaces_item_id/,
  },
  {
    name: "tab replaces_item_id",
    value: { version: 1, items: [{ filename: "a.txt", replaces_item_id: "tab\tid" }] },
    needle: /replaces_item_id/,
  },
  {
    name: "schema_version 0",
    value: { version: 1, items: [{ filename: "a.txt", schema_version: 0 }] },
    needle: /schema_version/,
  },
  {
    name: "schema_version 1.5",
    value: { version: 1, items: [{ filename: "a.txt", schema_version: 1.5 }] },
    needle: /schema_version/,
  },
  {
    name: "schema_version string",
    value: { version: 1, items: [{ filename: "a.txt", schema_version: "2" }] },
    needle: /schema_version/,
  },
  {
    name: "empty schema_hash",
    value: { version: 1, items: [{ filename: "a.txt", schema_hash: "" }] },
    needle: /schema_hash/,
  },
  {
    name: "unknown migrations key",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { bogus: {} } }] },
    needle: /migrations\.bogus/,
  },
  {
    name: "renames empty key",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { renames: { "": "x" } } }] },
    needle: /renames/,
  },
  {
    name: "renames empty value",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { renames: { old: "" } } }] },
    needle: /renames/,
  },
  {
    name: "renames old equals new",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { renames: { same: "same" } } }] },
    needle: /renames/,
  },
  {
    name: "renames duplicate targets",
    value: {
      version: 1,
      items: [{ filename: "a.txt", migrations: { renames: { a: "x", b: "x" } } }],
    },
    needle: /duplicate rename target/,
  },
  {
    name: "rename source also in drops",
    value: {
      version: 1,
      items: [{ filename: "a.txt", migrations: { renames: { old: "new" }, drops: ["old"] } }],
    },
    needle: /drops/,
  },
  {
    name: "drops duplicate",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { drops: ["x", "x"] } }] },
    needle: /drops/,
  },
  {
    name: "drops empty string",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { drops: [""] } }] },
    needle: /drops/,
  },
  {
    name: "drops non-array",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { drops: "x" } }] },
    needle: /drops/,
  },
  {
    name: "defaults non-object",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { defaults: "x" } }] },
    needle: /defaults/,
  },
  {
    name: "defaults array",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { defaults: [] } }] },
    needle: /defaults/,
  },
  {
    name: "defaults empty key",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { defaults: { "": 1 } } }] },
    needle: /defaults/,
  },
  {
    name: "C1 control replaces_item_id",
    value: { version: 1, items: [{ filename: "a.txt", replaces_item_id: "a\u0085b" }] },
    needle: /replaces_item_id/,
  },
  {
    name: "__proto__ rename source",
    value: {
      version: 1,
      items: [{ filename: "a.txt", migrations: { renames: JSON.parse('{"__proto__":"title"}') as Record<string, string> } }],
    },
    needle: /__proto__.*rename source|rename source.*__proto__/,
  },
  {
    name: "__proto__ rename target",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { renames: { old: "__proto__" } } }] },
    needle: /__proto__/,
  },
  {
    name: "__proto__ drops entry",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { drops: ["__proto__"] } }] },
    needle: /__proto__/,
  },
  {
    name: "__proto__ defaults key",
    value: {
      version: 1,
      items: [{ filename: "a.txt", migrations: { defaults: JSON.parse('{"__proto__":7}') as Record<string, unknown> } }],
    },
    needle: /__proto__/,
  },
  {
    name: "rename chain",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { renames: { a: "b", b: "c" } } }] },
    needle: /rename target "b" is also a rename source/,
  },
  {
    name: "rename cycle",
    value: { version: 1, items: [{ filename: "a.txt", migrations: { renames: { a: "b", b: "a" } } }] },
    needle: /is also a rename source/,
  },
];

for (const { name, value, needle } of REJECTS) {
  void test(`parseOutboxManifest rejects ${name}`, () => {
    expectReject(value, needle);
  });
}

void test("applyOutboxStateMigrations: drops, renames, then defaults for absent keys only", () => {
  const input: Record<string, unknown> = { a: 1, old: 2, legacy: 3 };
  const result = applyOutboxStateMigrations(input, {
    drops: ["legacy"],
    renames: { old: "new" },
    defaults: { new: 99, fresh: "yes", a: 111 },
  });
  assert.deepEqual(result, { a: 1, new: 2, fresh: "yes" });
  assert.deepEqual(input, { a: 1, old: 2, legacy: 3 }, "input state is not mutated");
});

void test("applyOutboxStateMigrations: rename overwrites an existing target and absent old key is a no-op", () => {
  const overwritten = applyOutboxStateMigrations(
    { old: 2, new: 5 },
    { renames: { old: "new" } },
  );
  assert.deepEqual(overwritten, { new: 2 });
  const absent = applyOutboxStateMigrations(
    { keep: true },
    { renames: { missing: "made" }, defaults: { made: "default-value" } },
  );
  assert.deepEqual(absent, { keep: true, made: "default-value" });
});

void test("parseOutboxManifest: non-chain renames still parse", () => {
  const manifest = expectOk({
    version: 1,
    items: [{ filename: "a.txt", migrations: { renames: { a: "b", c: "d" } } }],
  });
  assert.deepEqual(manifest.items[0].migrations?.renames, { a: "b", c: "d" });
});

void test("applyOutboxStateMigrations: __proto__ rename target stays an own property", () => {
  const result = applyOutboxStateMigrations({ old: 2 }, { renames: { old: "__proto__" } });
  assert.equal(Object.hasOwn(result, "__proto__"), true);
  assert.equal(result["__proto__"], 2);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  const roundTrip = JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
  assert.equal(Object.hasOwn(roundTrip, "__proto__"), true);
  assert.equal(roundTrip["__proto__"], 2);
});

void test("applyOutboxStateMigrations: __proto__ default stays an own property", () => {
  const defaults = JSON.parse('{"__proto__":{"y":2}}') as Record<string, unknown>;
  const result = applyOutboxStateMigrations({}, { defaults });
  assert.equal(Object.hasOwn(result, "__proto__"), true);
  assert.deepEqual(result["__proto__"], { y: 2 });
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  const roundTrip = JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
  assert.equal(Object.hasOwn(roundTrip, "__proto__"), true);
  assert.deepEqual(roundTrip["__proto__"], { y: 2 });
});

void test("applyOutboxStateMigrations: empty migrations return an equal copy", () => {
  const input: Record<string, unknown> = { x: [1, 2] };
  const result = applyOutboxStateMigrations(input, {});
  assert.deepEqual(result, input);
  assert.notEqual(result, input, "result is a copy, not the input object");
});

void test("isOutboxManifestFilename: true only for the exact reserved root filename", () => {
  assert.equal(OUTBOX_MANIFEST_FILENAME, "outbox-manifest.json");
  assert.equal(isOutboxManifestFilename(OUTBOX_MANIFEST_FILENAME), true);
  assert.equal(isOutboxManifestFilename(`sub/${OUTBOX_MANIFEST_FILENAME}`), false);
  assert.equal(isOutboxManifestFilename(OUTBOX_MANIFEST_FILENAME.toUpperCase()), false);
  assert.equal(isOutboxManifestFilename("other.json"), false);
  assert.equal(isOutboxManifestFilename(""), false);
});

void test("guard: the manifest filename literal lives only in src/artifact-outbox.ts", () => {
  const srcDir = fileURLToPath(new URL("../../src", import.meta.url));
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.isFile() &&
        [".ts", ".tsx", ".mts", ".cts"].some((ext) => entry.name.endsWith(ext)) &&
        full !== join(srcDir, "artifact-outbox.ts")
      ) {
        if (readFileSync(full, "utf8").includes(OUTBOX_MANIFEST_FILENAME)) {
          offenders.push(full);
        }
      }
    }
  };
  walk(srcDir);
  assert.deepEqual(offenders, []);
});

function capturedEvent(artifactId: string, bytes: Buffer) {
  return {
    type: "session.artifact_captured",
    payload: {
      artifact_id: artifactId,
      filename: OUTBOX_MANIFEST_FILENAME,
      mime: "application/json",
      size: bytes.length,
      sha256: sha256Hex(bytes),
      part_index: 0,
      part_count: 1,
      content_base64: bytes.toString("base64"),
    },
  };
}

void test("assembleCapturedArtifacts: latest complete manifest capture wins", () => {
  const first = Buffer.from('{"version":1,"items":[]}\n', "utf8");
  const latest = Buffer.from('{"version":1,"items":[{"filename":"a.txt"}]}\n', "utf8");
  const assembled = assembleCapturedArtifacts([
    capturedEvent("manifest-v1", first),
    capturedEvent("manifest-v2", latest),
  ]);
  const complete = assembled.filter((a) => a.status === "complete");
  assert.equal(complete.length, 1, "earlier capture of the same filename is superseded");
  const hit = complete[0];
  assert.equal(hit.status, "complete");
  if (hit.status === "complete") {
    assert.equal(hit.artifact_id, "manifest-v2");
    assert.equal(hit.filename, OUTBOX_MANIFEST_FILENAME);
    assert.equal(hit.sha256, sha256Hex(latest));
    assert.deepEqual(hit.content, latest);
  }
});

void test("daemon listSessionArtifacts: one latest manifest entry for the owner, null for another tenant", { timeout: 120_000 }, async () => {
  const rig = await startRig();
  try {
    const sid = "sess-manifest";
    rig.daemon.store.registerSession({
      tenant_id: TENANT_A,
      session_id: sid,
      environment: "default",
      project: "p",
      provider: "local",
      provider_ref: null,
      workdir: "/tmp/sess-manifest",
      kind: "run",
    });
    const first = Buffer.from('{"version":1,"items":[]}\n', "utf8");
    const latest = Buffer.from('{"version":1,"items":[{"filename":"a.txt"}]}\n', "utf8");
    for (const [seq, event] of [capturedEvent("manifest-v1", first), capturedEvent("manifest-v2", latest)].entries()) {
      rig.daemon.store.appendEvent({
        tenant_id: TENANT_A,
        session_id: sid,
        seq: seq + 1,
        type: "session.artifact_captured",
        ts: new Date().toISOString(),
        payload: event.payload,
      });
    }
    const listed = rig.daemon.listSessionArtifacts(sid, tenantPrincipal(TENANT_A));
    assert.ok(listed !== null, "owning tenant lists artifacts");
    assert.equal(listed.length, 1, "exactly one manifest entry survives");
    assert.equal(listed[0].filename, OUTBOX_MANIFEST_FILENAME);
    assert.equal(listed[0].artifact_id, "manifest-v2", "the latest capture wins");
    assert.equal(listed[0].sha256, sha256Hex(latest));
    assert.equal(listed[0].size, latest.length);
    assert.equal(
      rig.daemon.listSessionArtifacts(sid, tenantPrincipal(TENANT_B)),
      null,
      "another tenant gets null; the manifest cannot leak across tenants",
    );
  } finally {
    await rig.cleanup();
  }
});
