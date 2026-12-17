// Sprites provider tests: (1) the activation gate — without credentials the
// provider reports unavailable and makes no network calls; (2) against a
// local mock HTTP server, the provider issues the LIVE-VERIFIED API calls
// (POST create with a JSON name body, exec with repeated `cmd` query params
// and framed octet-stream responses, DELETE expecting 204, GET list) with
// the bearer token; (3) the exec frame parser separates stdout/stderr and
// surfaces nonzero exit codes. Shapes verified live on 2026-12-05 — see
// ~/workspace/custom-connectors/custom.sprites/CONNECTOR.md. The live Fly
// API is never touched here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import {
  SpritesProvider,
  legacyTenantSegment,
  parseSessionSpriteName,
  parseSpritesExecFrames,
  spriteNameFor,
  tenantNameSegment,
} from "../src/providers/sprites.js";

/** Build a framed exec response body: marker-prefixed chunks + exit frame. */
function framed(chunks: { stdout?: string; stderr?: string }, exitCode: number): Buffer {
  const parts: Buffer[] = [];
  if (chunks.stdout) parts.push(Buffer.from([0x01]), Buffer.from(chunks.stdout, "utf8"));
  if (chunks.stderr) parts.push(Buffer.from([0x02]), Buffer.from(chunks.stderr, "utf8"));
  parts.push(Buffer.from([0x03, exitCode]));
  return Buffer.concat(parts);
}

test("sprites provider is unavailable without credentials", () => {
  const savedA = process.env.SPRITES_TOKEN;
  const savedB = process.env.CAC_SPRITES_TOKEN;
  delete process.env.SPRITES_TOKEN;
  delete process.env.CAC_SPRITES_TOKEN;
  try {
    const p = new SpritesProvider();
    assert.equal(p.available(), false);
    assert.match(p.unavailableReason() ?? "", /SPRITES_TOKEN/);
  } finally {
    if (savedA !== undefined) process.env.SPRITES_TOKEN = savedA;
    if (savedB !== undefined) process.env.CAC_SPRITES_TOKEN = savedB;
  }
});

test("sprites exec frame parser separates stdout/stderr and reads the exit code", () => {
  const out = parseSpritesExecFrames(framed({ stdout: "hello out\n", stderr: "oops err\n" }, 7));
  assert.equal(out.stdout, "hello out\n");
  assert.equal(out.stderr, "oops err\n");
  assert.equal(out.exit_code, 7);

  const ok = parseSpritesExecFrames(framed({ stdout: "fine\n" }, 0));
  assert.equal(ok.stdout, "fine\n");
  assert.equal(ok.stderr, "");
  assert.equal(ok.exit_code, 0);

  // Multiple stdout chunks concatenate in order.
  const multi = parseSpritesExecFrames(
    Buffer.concat([Buffer.from([0x01]), Buffer.from("a"), Buffer.from([0x01]), Buffer.from("b"), Buffer.from([0x03, 0])]),
  );
  assert.equal(multi.stdout, "ab");
  assert.equal(multi.exit_code, 0);
});

test("sprites exec frame parser treats a missing exit frame as failure", () => {
  const out = parseSpritesExecFrames(Buffer.concat([Buffer.from([0x01]), Buffer.from("partial")]));
  assert.equal(out.stdout, "partial");
  assert.equal(out.exit_code, 1);
  assert.match(out.stderr, /without an exit frame/);
});

test("sprites provider speaks the live-verified API shape (mock server)", { timeout: 30_000 }, async () => {
  const seen: { method: string; url: string; auth: string | undefined; body: string }[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
      const url = new URL(req.url!, "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v1/sprites") {
        const name = (JSON.parse(body) as { name: string }).name;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "spr_test",
            name,
            status: "running",
            url: `https://${name}.sprites.dev`,
            organization: "test-org",
          }),
        );
      } else if (req.method === "GET" && url.pathname === "/v1/sprites") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ sprites: [{ id: "spr_test", name: "cac-sean-x" }], org: { name: "test-org" } }));
      } else if (req.method === "POST" && url.pathname.endsWith("/exec")) {
        const argv = url.searchParams.getAll("cmd");
        const shell = argv[2] ?? "";
        res.setHeader("Content-Type", "application/octet-stream");
        if (shell.includes("echo hello")) {
          res.end(framed({ stdout: "hello from sprite\n" }, 0));
        } else if (shell.includes("exit 3")) {
          res.end(framed({ stderr: "boom\n" }, 3));
        } else {
          res.end(framed({}, 0));
        }
      } else if (req.method === "PUT" && url.pathname.endsWith("/fs/write")) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      } else if (req.method === "DELETE" && url.pathname.startsWith("/v1/sprites/")) {
        res.statusCode = 204;
        res.end();
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const p = new SpritesProvider({ token: "test-token", baseUrl: `http://127.0.0.1:${port}` });
    assert.equal(p.available(), true);
    const session = await p.createSession({
      tenant_id: "sean",
      session_id: "12345678-abcd-4abc-8abc-0123456789ab",
      environment: "default",
      project: "mock",
    });
    assert.match(
      session.provider_ref,
      /^cac-sean-[a-f0-9]{16}-[a-f0-9]{16}$/,
      "sprite names end alphanumeric (live API rejects a trailing hyphen)",
    );
    assert.ok(session.provider_ref.endsWith("-12345678abcd4abc"), "unique part is the first 16 hex chars of the session id");

    const out = await session.channel.run("echo hello");
    assert.equal(out.stdout, "hello from sprite\n");
    assert.equal(out.stderr, "");
    assert.equal(out.exit_code, 0);

    const failing = await session.channel.run("exit 3");
    assert.equal(failing.exit_code, 3);
    assert.equal(failing.stderr, "boom\n");

    const list = await p.listSprites();
    assert.equal(list.sprites.length, 1);
    assert.equal(list.sprites[0].name, "cac-sean-x");
    assert.equal((list.org as { name: string }).name, "test-org");

    const written = await p.writeBootstrapFile(session, {
      path: "/tmp/.cac-bootstrap-test.sh",
      content: "#!/bin/bash\necho hi\n",
      mode: "0700",
    });
    assert.equal(written, "/tmp/.cac-bootstrap-test.sh");

    await p.destroySession(session);

    // Create: POST /v1/sprites with a JSON {"name": ...} body — never PUT.
    const create = seen.find((r) => r.method === "POST" && new URL(r.url, "http://x").pathname === "/v1/sprites");
    assert.ok(create, "sprite created via POST /v1/sprites");
    assert.equal(create.auth, "Bearer test-token");
    assert.deepEqual(JSON.parse(create.body), { name: session.provider_ref });
    assert.equal(
      seen.some((r) => r.method === "PUT" && !new URL(r.url, "http://x").pathname.endsWith("/fs/write")),
      false,
      "provider must not use the PUT create shape (404 live)",
    );

    // Exec: POST .../exec with repeated cmd query params (bash -c <shell>)
    // and NO JSON command body.
    const exec = seen.find((r) => {
      if (r.method !== "POST") return false;
      const u = new URL(r.url, "http://x");
      return u.pathname.endsWith("/exec") && (u.searchParams.getAll("cmd")[2] ?? "").includes("echo hello");
    });
    assert.ok(exec, "exec called with the user command");
    const execUrl = new URL(exec.url, "http://x");
    const argv = execUrl.searchParams.getAll("cmd");
    assert.equal(argv[0], "bash");
    assert.equal(argv[1], "-c");
    assert.match(argv[2], /echo hello/);
    assert.equal(exec.body, "", "exec sends no JSON command body");

    // Write: PUT /v1/sprites/{name}/fs/write?path=...&mode=0700&mkdir=true
    const fsWrite = seen.find((r) => r.method === "PUT" && new URL(r.url, "http://x").pathname.endsWith("/fs/write"));
    assert.ok(fsWrite, "bootstrap file delivered via PUT /fs/write");
    const fsWriteUrl = new URL(fsWrite.url, "http://x");
    assert.equal(fsWriteUrl.searchParams.get("path"), "/tmp/.cac-bootstrap-test.sh");
    assert.equal(fsWriteUrl.searchParams.get("mode"), "0700");
    assert.equal(fsWriteUrl.searchParams.get("mkdir"), "true");
    assert.equal(fsWrite.body, "#!/bin/bash\necho hi\n");

    // Delete: DELETE /v1/sprites/{name}.
    const del = seen.find((r) => r.method === "DELETE");
    assert.ok(del, "sprite destroyed via DELETE");
    assert.equal(new URL(del.url, "http://x").pathname, `/v1/sprites/${session.provider_ref}`);
  } finally {
    server.close();
  }
});

// ENC-809 naming: tenant-safe segments, shape invariants, legacy parsing,
// and the cross-tenant verify sweep negative.
test("tenant name segments stay distinct for adversarial tenant pairs", () => {
  const pairs: [string, string][] = [
    // Differ only after char 16: collided under the legacy scheme.
    ["abcdefghijklmnopAtenant001", "abcdefghijklmnopBtenant001"],
    // Case-only difference.
    ["AbCtenant000000000001x", "abctenant000000000001x"],
    // "_" vs "-" (and any punctuation) collapsed to "-" under the legacy scheme.
    ["Abc_defgh00000000001x", "abc-defgh00000000001x"],
    ["tenant-one-000000001xx", "tenant_one_000000001xx"],
  ];
  for (const [a, b] of pairs) {
    assert.notEqual(tenantNameSegment(a), tenantNameSegment(b), `segments differ for ${a} vs ${b}`);
    const sid = "12345678-abcd-4abc-8abc-0123456789ab";
    assert.notEqual(
      spriteNameFor({ tenant_id: a, session_id: sid, environment: "default", project: "x" }),
      spriteNameFor({ tenant_id: b, session_id: sid, environment: "default", project: "x" }),
    );
  }
  // The char-16 pair really did collide on the old code (regression pin).
  assert.equal(legacyTenantSegment(pairs[0][0]), legacyTenantSegment(pairs[0][1]));
});

test("sprite names satisfy the documented shape invariants", () => {
  const tenants = ["sean", "a", "x".repeat(100), "___", "!!!", "-leading-and-trailing-", "AbC_Def-123", ""];
  for (let i = 0; i < 200; i++) tenants.push(`tenant-${i}-_${i % 7}-Uid${i}`);
  for (const [idx, tenant] of tenants.entries()) {
    const sid = `00000000-0000-4000-8000-${String(idx).padStart(12, "0")}`;
    const session = spriteNameFor({ tenant_id: tenant, session_id: sid, environment: "default", project: "x" });
    const verify = spriteNameFor({
      tenant_id: tenant,
      session_id: sid,
      environment: "default",
      project: "x",
      purpose: "verify",
    });
    for (const name of [session, verify]) {
      assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `${name} uses only lowercase alnum/hyphen groups`);
      assert.ok(!name.includes("--"), `${name} has no double hyphen`);
      assert.ok(Buffer.byteLength(name, "utf8") <= 64, `${name} is at most 64 bytes`);
      assert.ok(name.startsWith("cac-"), `${name} starts with cac-`);
      assert.match(name, /[a-z0-9]$/, `${name} ends alphanumeric`);
    }
    assert.match(session, /^cac-[a-z0-9-]+-[a-f0-9]{16}$/);
    assert.match(verify, /^cac-[a-z0-9-]+-verify-[a-f0-9]{16}$/);
    assert.notEqual(session, verify);
    // Determinism: same inputs, same name.
    assert.equal(
      spriteNameFor({ tenant_id: tenant, session_id: sid, environment: "default", project: "x" }),
      session,
    );
  }
  // All-punctuation tenant falls back to the "t" readable segment.
  assert.ok(tenantNameSegment("___").startsWith("t-"));
  assert.ok(tenantNameSegment("").startsWith("t-"));
});

test("parseSessionSpriteName accepts new and legacy session names, excludes verify and foreign names", () => {
  const sid = "12345678-abcd-4abc-8abc-0123456789ab";
  const fresh = spriteNameFor({ tenant_id: "sean", session_id: sid, environment: "default", project: "x" });
  assert.deepEqual(parseSessionSpriteName(fresh), { scheme: "new", segment: tenantNameSegment("sean") });
  assert.deepEqual(parseSessionSpriteName("cac-sean-1111222233334444"), { scheme: "legacy", segment: "sean" });
  // Verify-scheme names (new and legacy) are not session sprites.
  const freshVerify = spriteNameFor({
    tenant_id: "sean",
    session_id: sid,
    environment: "default",
    project: "x",
    purpose: "verify",
  });
  assert.equal(parseSessionSpriteName(freshVerify), null);
  // Ambiguous legacy name: `cac-sean-verify-<unique16>` is also the legacy
  // session shape for a tenant whose segment is `sean-verify`, so the
  // session parse wins (see parseSessionSpriteName). The reconciler still
  // leaves it alone unless a tenant/registry row claims that exact segment.
  assert.deepEqual(parseSessionSpriteName("cac-sean-verify-1111222233334444"), {
    scheme: "legacy",
    segment: "sean-verify",
  });
  // Foreign and malformed names.
  assert.equal(parseSessionSpriteName("other-app-x"), null);
  assert.equal(parseSessionSpriteName("cac-sean-short"), null);
  assert.equal(parseSessionSpriteName("cac-sean-111122223333444"), null);
});

test("legacy session sprite for a -verify tenant is listed; new-scheme verify name is not", { timeout: 30_000 }, async () => {
  const sid = "12345678-abcd-4abc-8abc-0123456789ab";
  // Legacy session sprite for tenant `acme-verify`: the old bare
  // `-verify-` suffix exclusion hid this name from session listing.
  const legacyVerifyTenant = "cac-acme-verify-1111222233334444";
  assert.deepEqual(parseSessionSpriteName(legacyVerifyTenant), {
    scheme: "legacy",
    segment: "acme-verify",
  });
  // Tenant `acme` NEW-scheme verify name stays excluded: stripping
  // `-verify` leaves a valid new-scheme segment and the unstripped
  // segment is not a valid session segment.
  const newVerify = spriteNameFor({
    tenant_id: "acme",
    session_id: sid,
    environment: "default",
    project: "x",
    purpose: "verify",
  });
  assert.equal(parseSessionSpriteName(newVerify), null);
  const names = [legacyVerifyTenant, newVerify];
  const server: Server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ sprites: names.map((name) => ({ name })), org: { name: "test-org" } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const p = new SpritesProvider({ token: "test-token", baseUrl: `http://127.0.0.1:${port}` });
    const sessions = (await p.listSessionSprites!()).map((s) => s.provider_ref);
    assert.deepEqual(sessions, [legacyVerifyTenant], "only the legacy session sprite is listed");
  } finally {
    server.close();
  }
});

test("listVerificationVms matches new and legacy prefixes for the tenant only (cross-tenant negative)", { timeout: 30_000 }, async () => {
  const sid = "12345678-abcd-4abc-8abc-0123456789ab";
  const A = "alice-tenant-0001";
  const B = "bob-tenant-0000002";
  const names = [
    spriteNameFor({ tenant_id: A, session_id: sid, environment: "default", project: "x", purpose: "verify" }),
    `cac-${legacyTenantSegment(A)}-verify-aaaaaaaaaaaaaaaa`,
    spriteNameFor({ tenant_id: B, session_id: sid, environment: "default", project: "x", purpose: "verify" }),
    `cac-${legacyTenantSegment(B)}-verify-bbbbbbbbbbbbbbbb`,
    spriteNameFor({ tenant_id: A, session_id: sid, environment: "default", project: "x" }),
  ];
  const server: Server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ sprites: names.map((name) => ({ name })), org: { name: "test-org" } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const p = new SpritesProvider({ token: "test-token", baseUrl: `http://127.0.0.1:${port}` });
    const forA = (await p.listVerificationVms(A)).map((v) => v.provider_ref).sort();
    assert.deepEqual(forA, [names[0], names[1]].sort(), "A lists exactly its new + legacy verify VMs");
    const forB = (await p.listVerificationVms(B)).map((v) => v.provider_ref).sort();
    assert.deepEqual(forB, [names[2], names[3]].sort(), "B lists exactly its new + legacy verify VMs");
    // Session sprites are listed separately and verify names excluded there.
    const sessions = (await p.listSessionSprites!()).map((s) => s.provider_ref);
    assert.deepEqual(sessions, [names[4]], "only the session-scheme sprite is a session sprite");
  } finally {
    server.close();
  }
});
