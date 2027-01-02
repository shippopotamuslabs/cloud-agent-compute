// Sprites provider tests: (1) the activation gate — without credentials the
// provider reports unavailable and makes no network calls; (2) against a
// local mock HTTP server, the provider issues the API calls (POST create
// with a JSON name body, exec with a JSON argv/timeout body and NDJSON
// event responses, DELETE expecting 204, GET list) with the bearer token;
// (3) the exec event fold separates stdout/stderr and surfaces nonzero
// exit codes. Create/list/delete shapes verified live on 2026-12-05 — see
// ~/workspace/custom-connectors/custom.sprites/CONNECTOR.md; the exec
// shape is the Sprites 2 OpenAPI's (ENC-1126). The live Fly API is never
// touched here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { applyExecFileDelivery, execShellFromBody, execTimeoutFromBody, ndjson, ndjsonExec, startMockSpritesServer } from "./helpers/mock-sprites.js";
import {
  SpritesProvider,
  SpritesGenerationError,
  execApiTimeoutMs,
  execClientTimerDelayMs,
  isSpritesGenerationError,
  legacyTenantSegment,
  parseCheckpointSpriteName,
  parseSessionSpriteName,
  parseSpritesExecEvents,
  spriteNameFor,
  tenantNameSegment,
} from "../src/providers/sprites.js";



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

test("sprites exec event fold separates stdout/stderr and reads the exit status", () => {
  const out = parseSpritesExecEvents(ndjsonExec({ stdout: "hello out\n", stderr: "oops err\n" }, 7));
  assert.equal(out.stdout, "hello out\n");
  assert.equal(out.stderr, "oops err\n");
  assert.equal(out.exit_code, 7);

  const ok = parseSpritesExecEvents(ndjsonExec({ stdout: "fine\n" }, 0));
  assert.equal(ok.stdout, "fine\n");
  assert.equal(ok.stderr, "");
  assert.equal(ok.exit_code, 0);

  // Multiple stdout events concatenate in order; text-encoded events
  // (no encoding field) fold as UTF-8.
  const multi = parseSpritesExecEvents(
    [
      JSON.stringify({ type: "stdout", data: "a" }),
      JSON.stringify({ type: "stdout", data: "b" }),
      JSON.stringify({ type: "exec", exit_status: 0 }),
    ].join("\n") + "\n",
  );
  assert.equal(multi.stdout, "ab");
  assert.equal(multi.exit_code, 0);

  // Output bytes that are not valid UTF-8 survive through base64
  // events, decoded per event.
  const raw = parseSpritesExecEvents(
    [
      JSON.stringify({ type: "stdout", data: Buffer.from([0xff, 0xfe]).toString("base64"), encoding: "base64" }),
      JSON.stringify({ type: "exec", exit_status: 0 }),
    ].join("\n") + "\n",
  );
  assert.equal(raw.stdout, Buffer.from([0xff, 0xfe]).toString("utf8"));

  // With no output events streamed, the final event's own copies are
  // the output (they are the only ones a non-streaming reply carries).
  const finalOnly = parseSpritesExecEvents(
    JSON.stringify({ type: "exec", exit_status: 2, stdout: "from final\n", stderr: "err final\n" }) + "\n",
  );
  assert.equal(finalOnly.stdout, "from final\n");
  assert.equal(finalOnly.stderr, "err final\n");
  assert.equal(finalOnly.exit_code, 2);
});

test("sprites exec event fold treats a missing final event as failure", () => {
  const out = parseSpritesExecEvents(JSON.stringify({ type: "stdout", data: "partial" }) + "\n");
  assert.equal(out.stdout, "partial");
  assert.equal(out.exit_code, 1);
  assert.match(out.stderr, /without a final exec event/);
});

void test("sprites exec event fold surfaces an API kill (exec_timeout) as exit 1 with the error on stderr", () => {
  // The Sprites 2 cap kill: the stream ends with an error event
  // instead of the final exec event (ENC-1126).
  const out = parseSpritesExecEvents(
    [
      JSON.stringify({ type: "exec_status", status: "running" }),
      JSON.stringify({ type: "stdout", data: "working\n" }),
      JSON.stringify({ type: "error", error: { code: "exec_timeout", message: "command killed after 30000ms" } }),
    ].join("\n") + "\n",
  );
  assert.equal(out.stdout, "working\n");
  assert.equal(out.exit_code, 1);
  assert.match(out.stderr, /exec_timeout/);
});

void test("sprites exec event fold keeps partial output and fails on a malformed line", () => {
  // A stream that ends mid-line (or carries one bad line) still folds:
  // the output already received survives and the result reports
  // failure instead of the fold throwing the stream away.
  const out = parseSpritesExecEvents(
    [
      JSON.stringify({ type: "stdout", data: "partial out" }),
      "{\"type\":\"stdout\",\"data\":\"truncated",
      JSON.stringify({ type: "exec", exit_status: 0 }),
    ].join("\n") + "\n",
  );
  assert.equal(out.stdout, "partial out");
  assert.equal(out.exit_code, 1);
  assert.match(out.stderr, /invalid NDJSON line/);
});

void test("sprites exec event fold fails when an error event rides a zero exit status", () => {
  const out = parseSpritesExecEvents(ndjson([
    { type: "error", error: { code: "stream_broken", message: "stream broke" } },
    { type: "exec", exit_status: 0 },
  ]));
  assert.equal(out.exit_code, 1);
  assert.match(out.stderr, /stream_broken/);
});

void test("sprites exec client timer delay stays setTimeout-safe", () => {
  assert.equal(execClientTimerDelayMs(5_000), 5_000);
  assert.equal(execClientTimerDelayMs(605_000), 605_000);
  // Past the 2^31-1 ceiling the raw value would overflow Node's timer
  // to about 1ms; the delay clamps instead.
  assert.equal(execClientTimerDelayMs(3_000_000_000), 2_147_483_647);
  // A non-finite request arms no client timer at all.
  assert.equal(execClientTimerDelayMs(Number.POSITIVE_INFINITY), null);
  assert.equal(execClientTimerDelayMs(Number.NaN), null);
});

void test("sprites exec timeout clamp keeps values in the API range and caps at 600000", () => {
  assert.equal(execApiTimeoutMs(30_000), 30_000);
  assert.equal(execApiTimeoutMs(45_500), 45_500);
  assert.equal(execApiTimeoutMs(605_000), 600_000);
  assert.equal(execApiTimeoutMs(10 * 60_000 + 5_000), 600_000);
  assert.equal(execApiTimeoutMs(0), 1);
  assert.equal(execApiTimeoutMs(Number.POSITIVE_INFINITY), 600_000);
  assert.equal(execApiTimeoutMs(Number.NaN), 600_000);
});

test("sprites provider speaks the live-verified API shape (mock server)", { timeout: 30_000 }, async () => {
  const seen: { method: string; url: string; auth: string | undefined; version: string | string[] | undefined; body: string }[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, version: req.headers["sprites-api-version"], body });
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
            backend: "sprites_2",
          }),
        );
      } else if (req.method === "GET" && url.pathname === "/v1/sprites") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ sprites: [{ id: "spr_test", name: "cac-sean-x" }], org: { name: "test-org" } }));
      } else if (req.method === "POST" && url.pathname.endsWith("/exec")) {
        const shell = execShellFromBody(body);
        res.setHeader("Content-Type", "application/x-ndjson");
        if (shell.includes("echo hello")) {
          res.end(ndjsonExec({ stdout: "hello from sprite\n" }, 0));
        } else if (shell.includes("exit 3")) {
          res.end(ndjsonExec({ stderr: "boom\n" }, 3));
        } else {
          res.end(ndjsonExec({}, 0));
        }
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

    // A caller-sized timeout rides along (ENC-1126): 605s is the
    // attached bootstrap's ask (600s budget + 5s slack).
    const longRun = await session.channel.run("echo hello", { timeout_ms: 605_000 });
    assert.equal(longRun.exit_code, 0);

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
      seen.some((r) => r.method === "PUT"),
      false,
      "provider must not use the PUT create shape (404 live) or the fs/write API (ENC-1125)",
    );

    // Exec: POST .../exec with the Sprites 2 JSON body — argv
    // (bash -c <shell>), the caller's timeout as timeout_ms, and
    // base64 output encoding (ENC-1126).
    const exec = seen.find((r) => {
      if (r.method !== "POST") return false;
      const u = new URL(r.url, "http://x");
      return u.pathname.endsWith("/exec") && execShellFromBody(r.body).includes("echo hello");
    });
    assert.ok(exec, "exec called with the user command");
    const execBody = JSON.parse(exec.body) as { argv: string[]; timeout_ms: number; output_encoding: string };
    assert.equal(execBody.argv[0], "bash");
    assert.equal(execBody.argv[1], "-c");
    assert.match(execBody.argv[2], /echo hello/);
    assert.equal(execBody.timeout_ms, 30_000, "a run with no caller timeout forwards the provider default");
    assert.equal(execBody.output_encoding, "base64");

    // The 605s run's body carries the API maximum, not the raw ask:
    // the API refuses timeout_ms above 600000 (ENC-1126).
    const longExec = seen.find((r) => r.method === "POST" && execTimeoutFromBody(r.body) === 600_000);
    assert.ok(longExec, "the long run's timeout_ms is clamped to the API maximum");

    // Write (ENC-1125): the bootstrap file is delivered through the
    // exec channel as base64 chunks, never the fs/write API (whose
    // files belong to root on Sprites 2). Reconstruct it from the
    // recorded exec shells and check the closing chmod.
    const delivered = new Map<string, string>();
    const execShells = seen
      .filter((r) => r.method === "POST" && new URL(r.url, "http://x").pathname.endsWith("/exec"))
      .map((r) => execShellFromBody(r.body));
    for (const shell of execShells) applyExecFileDelivery(delivered, shell);
    assert.equal(delivered.get("/tmp/.cac-bootstrap-test.sh"), "#!/bin/bash\necho hi\n");
    assert.ok(
      execShells.some((s) => s.includes("chmod 0700 '/tmp/.cac-bootstrap-test.sh'")),
      "delivery finishes with chmod of the requested mode",
    );

    // Delete: DELETE /v1/sprites/{name}.
    const del = seen.find((r) => r.method === "DELETE");
    assert.ok(del, "sprite destroyed via DELETE");
    assert.equal(new URL(del.url, "http://x").pathname, `/v1/sprites/${session.provider_ref}`);

    // ENC-1123: every request (create, list, exec, delete)
    // carries the Sprites 2 API version header.
    assert.ok(seen.length >= 5, "the flow made several API calls");
    for (const r of seen) {
      assert.equal(r.version, "2026-12-01", `${r.method} ${r.url} carries Sprites-Api-Version`);
    }
  } finally {
    server.close();
  }
});

// ENC-1126: the Sprites 2 server cap, simulated. The mock plays the
// API's documented behavior back: a command that needs 120s of server
// time is killed with an exec_timeout error event whenever the
// request's timeout_ms falls short of the need, and completes when
// the forwarded timeout covers it. This is the live publish failure
// (bootstrap killed at the 30s default) reproduced against the mock.
void test("sprites exec survives the server cap when the caller sizes its timeout (ENC-1126)", { timeout: 30_000 }, async () => {
  const NEED_MS = 120_000;
  const mock = await startMockSpritesServer({
    extra: ({ req, res, body, parts }) => {
      if (req.method === "POST" && parts[3] === "exec") {
        res.setHeader("Content-Type", "application/x-ndjson");
        if (execShellFromBody(body).includes("long-install")) {
          const granted = execTimeoutFromBody(body) ?? 30_000;
          if (granted < NEED_MS) {
            res.end(ndjson([
              { type: "exec_status", status: "running" },
              { type: "error", error: { code: "exec_timeout", message: `command killed after ${granted}ms` } },
            ]));
          } else {
            res.end(ndjsonExec({ stdout: "installed\n" }, 0));
          }
        } else {
          res.end(ndjsonExec({}, 0));
        }
        return true;
      }
      return false;
    },
  });
  try {
    const session = await mock.provider.createSession({
      tenant_id: "sean",
      session_id: "12345678-abcd-4abc-8abc-0123456789ab",
      environment: "default",
      project: "mock",
    });
    // No caller timeout: the provider default (30s) is forwarded, the
    // mock cap kills the command, and the failure names the cap.
    const capped = await session.channel.run("long-install");
    assert.equal(capped.exit_code, 1);
    assert.match(capped.stderr, /exec_timeout/);

    // The bootstrap's ask (605s) forwards clamped to the API maximum
    // and the same command completes.
    const sized = await session.channel.run("long-install", { timeout_ms: 605_000 });
    assert.equal(sized.exit_code, 0);
    assert.equal(sized.stdout, "installed\n");
    assert.ok(
      mock.seen.some((r) => r.method === "POST" && r.url.endsWith("/exec") && execTimeoutFromBody(r.body) === 600_000),
      "the sized run's request carried timeout_ms 600000",
    );
  } finally {
    await mock.close();
  }
});

// ENC-1126 review: an API cap kill that preempts a longer caller
// timeout surfaces as an abort, so a timeout-aware caller takes its
// timeout path. The mock kills every "doomed-install" at the granted
// timeout_ms, like the real API cap.
void test("sprites exec surfaces a cap kill that preempts a longer caller timeout as an abort (ENC-1126)", { timeout: 30_000 }, async () => {
  const mock = await startMockSpritesServer({
    extra: ({ req, res, body, parts }) => {
      if (req.method === "POST" && parts[3] === "exec") {
        res.setHeader("Content-Type", "application/x-ndjson");
        if (execShellFromBody(body).includes("doomed-install")) {
          const granted = execTimeoutFromBody(body) ?? 30_000;
          res.end(ndjson([
            { type: "exec_status", status: "running" },
            { type: "error", error: { code: "exec_timeout", message: `command killed after ${granted}ms` } },
          ]));
        } else {
          res.end(ndjsonExec({}, 0));
        }
        return true;
      }
      return false;
    },
  });
  try {
    const session = await mock.provider.createSession({
      tenant_id: "sean",
      session_id: "12345678-abcd-4abc-8abc-0123456789ab",
      environment: "default",
      project: "mock",
    });
    // Caller timeout inside the API cap: the kill is the caller's own
    // timeout enforced server-side, returned as exit 1.
    const ownCap = await session.channel.run("doomed-install", { timeout_ms: 30_000 });
    assert.equal(ownCap.exit_code, 1);
    assert.match(ownCap.stderr, /exec_timeout/);

    // Caller timeout past the API cap: the kill preempts the caller's
    // budget, so it surfaces as an abort (a timeout), not exit 1.
    await assert.rejects(
      () => session.channel.run("doomed-install", { timeout_ms: 900_000 }),
      (err: unknown) => err instanceof DOMException && err.name === "AbortError",
    );
  } finally {
    await mock.close();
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
  // Checkpoint-scheme names are likewise neither session nor verify sprites.
  const freshCkpt = spriteNameFor({
    tenant_id: "sean",
    session_id: sid,
    environment: "default",
    project: "x",
    purpose: "checkpoint",
  });
  assert.match(freshCkpt, /-[a-f0-9]{16}-ckpt$/);
  assert.equal(parseSessionSpriteName(freshCkpt), null);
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
    const sessions = (await p.listSessionVms()).map((s) => s.provider_ref);
    assert.deepEqual(sessions, [legacyVerifyTenant], "only the legacy session sprite is listed");
  } finally {
    server.close();
  }
});

const uniq16 = (sid: string): string => sid.replace(/[^a-f0-9]/gi, "").toLowerCase().slice(0, 16);
const legacyVerifyName = (tenantId: string, sid: string): string =>
  `cac-${legacyTenantSegment(tenantId)}-verify-${uniq16(sid)}`;
const SID_A = "12345678-abcd-4abc-8abc-0123456789ab";
const SID_B = "22345678-abcd-4abc-8abc-0123456789ab";

async function withListedSprites<T>(
  sprites: unknown[],
  fn: (p: SpritesProvider) => Promise<T>,
  opts: { warn?: (msg: string) => void } = {},
): Promise<T> {
  const server: Server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ sprites, org: { name: "test-org" } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const p = new SpritesProvider({ token: "test-token", baseUrl: `http://127.0.0.1:${port}`, warn: opts.warn });
    return await fn(p);
  } finally {
    server.close();
  }
}

// ENC-1121: the Sprites API has no tenancy metadata, so enumeration by
// name is candidacy only. A verify sprite lists for a tenant only when
// its name derives from a verify session id recorded for that tenant.
void test("listVerificationVms lists only sprites derived from recorded verify sessions (ENC-1121)", { timeout: 30_000 }, async () => {
  const A = "alice-tenant-0001";
  const B = "bob-tenant-0000002";
  const aNew = spriteNameFor({ tenant_id: A, session_id: SID_A, environment: "default", project: "x", purpose: "verify" });
  const aLegacy = legacyVerifyName(A, SID_A);
  const bNew = spriteNameFor({ tenant_id: B, session_id: SID_B, environment: "default", project: "x", purpose: "verify" });
  const bLegacy = legacyVerifyName(B, SID_B);
  const aSession = spriteNameFor({ tenant_id: A, session_id: SID_A, environment: "default", project: "x" });
  const sprites = [aNew, aLegacy, bNew, bLegacy, aSession].map((name) => ({ name }));
  await withListedSprites(sprites, async (p) => {
    const forA = (await p.listVerificationVms(A, new Set([SID_A]))).map((v) => v.provider_ref).sort();
    assert.deepEqual(forA, [aNew, aLegacy].sort(), "A lists exactly its recorded new + legacy verify sprites");
    const forB = (await p.listVerificationVms(B, new Set([SID_B]))).map((v) => v.provider_ref).sort();
    assert.deepEqual(forB, [bNew, bLegacy].sort(), "B lists exactly its recorded new + legacy verify sprites");
    assert.deepEqual(await p.listVerificationVms(A), [], "without records, names alone list nothing");
    assert.deepEqual(await p.listVerificationVms(A, new Set()), [], "an empty record set lists nothing");
    assert.deepEqual(await p.listVerificationVms(A, new Set([SID_B])), [], "another tenant's session id derives no names here");
    // Session sprites are listed separately and verify names excluded there.
    const sessions = (await p.listSessionVms()).map((s) => s.provider_ref);
    assert.deepEqual(sessions, [aSession], "only the session-scheme sprite is a session sprite");
  }, { warn: () => {} });
});

// ENC-1121 (a): the legacy-colliding tenant pair shares one legacy
// prefix. Recorded session ids decide; neither sweep cross-lists.
void test("listVerificationVms never cross-lists colliding legacy prefixes (ENC-1121)", { timeout: 30_000 }, async () => {
  const A = "abcdefghijklmnopAtenant001";
  const B = "abcdefghijklmnopBtenant001";
  assert.equal(legacyTenantSegment(A), legacyTenantSegment(B), "legacy segments collide by construction");
  assert.notEqual(tenantNameSegment(A), tenantNameSegment(B), "new segments stay distinct");
  const aNew = spriteNameFor({ tenant_id: A, session_id: SID_A, environment: "default", project: "x", purpose: "verify" });
  const bNew = spriteNameFor({ tenant_id: B, session_id: SID_B, environment: "default", project: "x", purpose: "verify" });
  const aLegacy = legacyVerifyName(A, SID_A);
  const bLegacy = legacyVerifyName(B, SID_B);
  assert.equal(aLegacy.slice(0, aLegacy.length - 16), bLegacy.slice(0, bLegacy.length - 16), "legacy names share the colliding prefix");
  const sprites = [aNew, bNew, aLegacy, bLegacy].map((name) => ({ name }));
  await withListedSprites(sprites, async (p) => {
    const forA = (await p.listVerificationVms(A, new Set([SID_A]))).map((v) => v.provider_ref).sort();
    assert.deepEqual(forA, [aNew, aLegacy].sort(), "A's sweep lists only A's recorded sprites");
    const forB = (await p.listVerificationVms(B, new Set([SID_B]))).map((v) => v.provider_ref).sort();
    assert.deepEqual(forB, [bNew, bLegacy].sort(), "B's sweep lists only B's recorded sprites");
  }, { warn: () => {} });
});

// ENC-1121 (b): name/record disagreement lists under the recorded
// tenant only. A sprite named for B stays out of A's listing even when
// the payload carries stray tenancy-looking fields, and an A-named
// sprite with no A record lists nowhere.
void test("listVerificationVms follows recorded sessions over names and payload fields (ENC-1121)", { timeout: 30_000 }, async () => {
  const A = "alice-tenant-0001";
  const B = "bob-tenant-0000002";
  const aNew = spriteNameFor({ tenant_id: A, session_id: SID_A, environment: "default", project: "x", purpose: "verify" });
  const bNew = spriteNameFor({ tenant_id: B, session_id: SID_B, environment: "default", project: "x", purpose: "verify" });
  const sprites: unknown[] = [
    { name: aNew },
    { name: bNew, metadata: { cac_purpose: "verify", cac_tenant_id: A } },
  ];
  await withListedSprites(sprites, async (p) => {
    const forA = (await p.listVerificationVms(A, new Set([SID_A]))).map((v) => v.provider_ref);
    assert.deepEqual(forA, [aNew], "A lists its recorded sprite; B-named sprite excluded despite payload fields");
    const forB = (await p.listVerificationVms(B, new Set([SID_B]))).map((v) => v.provider_ref);
    assert.deepEqual(forB, [bNew], "B lists its recorded sprite; payload fields claiming A ignored");
    const unrecorded = await p.listVerificationVms(A, new Set([SID_B]));
    assert.deepEqual(unrecorded, [], "A-named sprite without an A record lists under no sweep");
  }, { warn: () => {} });
});

// ENC-1121 (c): name-matching sprites with no record fail closed. They
// list under no tenant. The warning fires once per sprite per instance,
// by sprite name only, with no tenant values in the report. This test
// passes no cross-tenant records, so only the new-scheme prefix flags:
// a legacy match stays silent until the caller supplies the other
// tenants' records (see the cross-tenant tests below).
void test("listVerificationVms fails closed and flags unrecorded name-matching sprites (ENC-1121)", { timeout: 30_000 }, async () => {
  const A = "alice-tenant-0001";
  const B = "bob-tenant-0000002";
  const aNew = spriteNameFor({ tenant_id: A, session_id: SID_A, environment: "default", project: "x", purpose: "verify" });
  const aLegacy = legacyVerifyName(A, SID_A);
  const sprites = [aNew, aLegacy].map((name) => ({ name }));
  const warnings: string[] = [];
  await withListedSprites(sprites, async (p) => {
    assert.deepEqual(await p.listVerificationVms(A), [], "unrecorded sprites list under no tenant");
    assert.deepEqual(await p.listVerificationVms(A, new Set()), [], "empty records still fail closed");
    assert.deepEqual(await p.listVerificationVms(B), [], "other tenant sweep lists nothing either");
    assert.deepEqual(await p.listVerificationVms(A), [], "repeat listing stays excluded");
  }, { warn: (m) => warnings.push(m) });
  const flagged = warnings.join("\n");
  assert.match(flagged, new RegExp(aNew.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `${aNew} flagged for operator cleanup`);
  assert.equal(flagged.split(aNew).length - 1, 1, `${aNew} flagged once across repeated listings`);
  assert.equal(flagged.includes(aLegacy), false, "without cross-tenant records, unrecorded legacy name stays silent");
  assert.match(flagged, /no recorded tenancy proof/, "flag states the missing-proof shape");
  assert.equal(flagged.includes(A), false, "flag carries no tenant value");
  assert.equal(flagged.includes(B), false, "flag carries no other tenant value");
});

// ENC-1121: a legacy verify name for a short tenant parses as a legacy
// session sprite (the unstripped `<seg>-verify` segment is itself a
// valid legacy segment, at most 16 chars, and session wins ties). The
// recorded-name proof runs before the parse-kind gate, so the recorded
// orphan still lists for its tenant. Unrecorded, it fails closed and
// flags on its legacy prefix once cross-tenant records ride along.
void test("listVerificationVms lists recorded legacy verify sprites for short tenants (ENC-1121)", { timeout: 30_000 }, async () => {
  const T = "sean";
  assert.ok(legacyTenantSegment(T).length <= 9, "short legacy segment by construction");
  const legacy = legacyVerifyName(T, SID_A);
  const fresh = spriteNameFor({ tenant_id: T, session_id: SID_A, environment: "default", project: "x", purpose: "verify" });
  assert.deepEqual(parseSessionSpriteName(legacy), { scheme: "legacy", segment: "sean-verify" }, "short legacy verify name parses as a session name");
  const sprites = [legacy, fresh].map((name) => ({ name }));
  const warnings: string[] = [];
  await withListedSprites(sprites, async (p) => {
    const recorded = (await p.listVerificationVms(T, new Set([SID_A]))).map((v) => v.provider_ref).sort();
    assert.deepEqual(recorded, [fresh, legacy].sort(), "recorded short-tenant legacy verify sprite lists beside the new-scheme one");
    assert.equal(warnings.length, 0, "recorded sprites stay silent");
    assert.deepEqual(await p.listVerificationVms(T), [], "unrecorded short-tenant sprites list nowhere");
    let flagged = warnings.join("\n");
    assert.match(flagged, new RegExp(fresh.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "unrecorded new-scheme sprite flags");
    assert.equal(flagged.includes(legacy), false, "without cross-tenant records, unrecorded legacy sprite stays silent");
    // With cross-tenant records supplied (here stating that no other
    // tenant holds a record), the legacy prefix flags by prefix alone,
    // even though the name parses as a session sprite.
    assert.deepEqual(await p.listVerificationVms(T, new Set(), new Map()), [], "unrecorded short-tenant sprites list nowhere with cross-tenant records");
    flagged = warnings.join("\n");
    assert.equal(flagged.split(fresh).length - 1, 1, "new-scheme sprite flagged once across listings");
    assert.match(flagged, new RegExp(legacy.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "unrecorded legacy sprite flags on prefix match with cross-tenant records");
    assert.equal(flagged.split(legacy).length - 1, 1, "legacy sprite flagged once");
    assert.deepEqual(await p.listVerificationVms(T, new Set(), new Map()), [], "repeat listing stays excluded");
    assert.equal(warnings.join("\n").split(legacy).length - 1, 1, "legacy sprite stays flagged once across repeats");
    assert.deepEqual(await p.listVerificationVms("bob-tenant-0000002", new Set([SID_A])), [], "another tenant's sweep lists neither sprite");
  }, { warn: (m) => warnings.push(m) });
});

// ENC-1121: on a legacy-colliding pair, a sprite recorded for B must
// stay silent during A's sweep. The daemon supplies every tenant's
// recorded ids, so B's recorded names suppress the warning under A's
// legacy prefix; B's own sweep still lists (and the daemon still reaps)
// its recorded sprite. Without the cross-tenant map the legacy prefix
// stays silent as well.
void test("listVerificationVms does not warn on another tenant's recorded legacy sprite (ENC-1121)", { timeout: 30_000 }, async () => {
  const A = "abcdefghijklmnopAtenant001";
  const B = "abcdefghijklmnopBtenant001";
  assert.equal(legacyTenantSegment(A), legacyTenantSegment(B), "legacy segments collide by construction");
  const aLegacy = legacyVerifyName(A, SID_A);
  const bLegacy = legacyVerifyName(B, SID_B);
  const sprites = [aLegacy, bLegacy].map((name) => ({ name }));
  const warnings: string[] = [];
  await withListedSprites(sprites, async (p) => {
    const forA = (await p.listVerificationVms(A, new Set([SID_A]))).map((v) => v.provider_ref);
    assert.deepEqual(forA, [aLegacy], "A lists only its own recorded legacy sprite");
    assert.equal(warnings.join("\n").includes(bLegacy), false, "B's recorded sprite stays silent during A's sweep");
    const forB = (await p.listVerificationVms(B, new Set([SID_B]))).map((v) => v.provider_ref);
    assert.deepEqual(forB, [bLegacy], "B lists its recorded legacy sprite");
    // With cross-tenant records supplied, each sweep still lists only
    // its own recorded sprite and the other's stays silent.
    const forAWithB = (await p.listVerificationVms(A, new Set([SID_A]), new Map([[B, new Set([SID_B])]]))).map((v) => v.provider_ref);
    assert.deepEqual(forAWithB, [aLegacy], "A with B's records still lists only A's recorded sprite");
    const forBWithA = (await p.listVerificationVms(B, new Set([SID_B]), new Map([[A, new Set([SID_A])]]))).map((v) => v.provider_ref);
    assert.deepEqual(forBWithA, [bLegacy], "B with A's records still lists only B's recorded sprite");
    assert.deepEqual(warnings, [], "no false unrecorded warnings across the colliding pair");
  }, { warn: (m) => warnings.push(m) });
});

// ENC-1121: legacy prefix warnings ride on the cross-tenant map. Absent
// the map, legacy matches stay silent (the earlier behavior) while the
// new-scheme prefix still flags. With the map supplied, a sprite
// recorded under another tenant stays silent during this sweep, an
// unrecorded legacy sprite flags once, and listing stays scoped to the
// swept tenant's own records.
void test("listVerificationVms warns on legacy prefixes only with cross-tenant records (ENC-1121)", { timeout: 30_000 }, async () => {
  const A = "abcdefghijklmnopAtenant001";
  const B = "abcdefghijklmnopBtenant001";
  assert.equal(legacyTenantSegment(A), legacyTenantSegment(B), "legacy segments collide by construction");
  const bLegacy = legacyVerifyName(B, SID_B);
  const unrecordedLegacy = legacyVerifyName(A, SID_A);
  const aNew = spriteNameFor({ tenant_id: A, session_id: SID_A, environment: "default", project: "x", purpose: "verify" });
  const sprites = [bLegacy, unrecordedLegacy, aNew].map((name) => ({ name }));
  const warnings: string[] = [];
  await withListedSprites(sprites, async (p) => {
    assert.deepEqual(await p.listVerificationVms(A, new Set()), [], "absent cross-tenant records lists nothing");
    let flagged = warnings.join("\n");
    assert.match(flagged, new RegExp(aNew.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "new-scheme sprite flags without cross-tenant records");
    assert.equal(flagged.includes(bLegacy), false, "legacy sprites stay silent without cross-tenant records");
    assert.equal(flagged.includes(unrecordedLegacy), false, "unrecorded legacy sprite stays silent without cross-tenant records");
    const withBRecords = new Map([[B, new Set([SID_B])]]);
    assert.deepEqual(await p.listVerificationVms(A, new Set(), withBRecords), [], "cross-tenant records list nothing for A");
    flagged = warnings.join("\n");
    assert.equal(flagged.includes(bLegacy), false, "B's recorded sprite stays silent during A's sweep with cross-tenant records");
    assert.equal(flagged.split(unrecordedLegacy).length - 1, 1, "unrecorded legacy sprite flags once with cross-tenant records");
    assert.equal(flagged.split(aNew).length - 1, 1, "new-scheme sprite stays flagged once");
    assert.deepEqual(await p.listVerificationVms(A, new Set(), withBRecords), [], "repeat listing stays excluded");
    assert.equal(warnings.join("\n").split(unrecordedLegacy).length - 1, 1, "legacy sprite stays flagged once across repeats");
    const forB = (await p.listVerificationVms(B, new Set([SID_B]), new Map([[A, new Set()]]))).map((v) => v.provider_ref);
    assert.deepEqual(forB, [bLegacy], "B lists its recorded sprite with cross-tenant records supplied");
    assert.equal(warnings.join("\n").includes(bLegacy), false, "recorded sprite never flags");
  }, { warn: (m) => warnings.push(m) });
});

// ENC-1121 (d)+(e): creation keeps the {"name"} payload, and the created
// sprite's name is exactly the name derived from the recorded verify
// session id, so the boot sweep can still reap it as a proven orphan.
void test("created verification sprite lists only with its session recorded (ENC-1121)", { timeout: 30_000 }, async () => {
  const A = "alice-tenant-0001";
  const B = "bob-tenant-0000002";
  const created: string[] = [];
  const createBodies: unknown[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url!, "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v1/sprites") {
        const parsed = JSON.parse(body) as { name: string };
        createBodies.push(parsed);
        created.push(parsed.name);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: "spr_test", name: parsed.name, status: "running", backend: "sprites_2" }));
      } else if (req.method === "GET" && url.pathname === "/v1/sprites") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ sprites: created.map((name) => ({ name })), org: { name: "test-org" } }));
      } else if (req.method === "POST" && url.pathname.endsWith("/exec")) {
        res.setHeader("Content-Type", "application/x-ndjson");
        res.end(ndjsonExec({}, 0));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const p = new SpritesProvider({ token: "test-token", baseUrl: `http://127.0.0.1:${port}`, warn: () => {} });
    const spec = { tenant_id: A, session_id: SID_A, environment: "default", project: "x", purpose: "verify" as const };
    const session = await p.createSession(spec);
    assert.deepEqual(createBodies, [{ name: session.provider_ref }], "create payload stays the documented name-only shape");
    assert.equal(session.provider_ref, spriteNameFor(spec), "created name is the tenant+session derived verify name");
    const recorded = (await p.listVerificationVms(A, new Set([SID_A]))).map((v) => v.provider_ref);
    assert.deepEqual(recorded, [session.provider_ref], "recorded session proves the orphan for its tenant");
    assert.deepEqual(await p.listVerificationVms(A), [], "name alone proves nothing without the record");
    assert.deepEqual(await p.listVerificationVms(B, new Set([SID_A])), [], "the same session id derives no names for another tenant");
  } finally {
    server.close();
  }
});

test("parseCheckpointSpriteName accepts checkpoint names, excludes session/verify/foreign names", () => {
  const sid = "12345678-abcd-4abc-8abc-0123456789ab";
  const spec = { environment: "default", project: "x" };
  const freshCkpt = spriteNameFor({
    tenant_id: "sean",
    session_id: sid,
    ...spec,
    purpose: "checkpoint",
  });
  assert.deepEqual(parseCheckpointSpriteName(freshCkpt), {
    scheme: "new",
    segment: tenantNameSegment("sean"),
  });
  // Legacy checkpoint name (short tenant segment, long enough that the
  // unstripped segment cannot be a legacy session segment).
  const legacyCkpt = `cac-${legacyTenantSegment("alice-tenant-0001")}-aaaaaaaaaaaaaaaa-ckpt`;
  assert.deepEqual(parseCheckpointSpriteName(legacyCkpt), {
    scheme: "legacy",
    segment: legacyTenantSegment("alice-tenant-0001"),
  });
  // Session and verify names are not checkpoint sprites.
  assert.equal(
    parseCheckpointSpriteName(spriteNameFor({ tenant_id: "sean", session_id: sid, ...spec })),
    null,
  );
  assert.equal(
    parseCheckpointSpriteName(
      spriteNameFor({ tenant_id: "sean", session_id: sid, ...spec, purpose: "verify" }),
    ),
    null,
  );
  // Cross-tenant checkpoint names parse to their own tenant segment;
  // the listing is org-wide because quota is org-wide.
  const otherCkpt = spriteNameFor({
    tenant_id: "other-tenant",
    session_id: sid,
    ...spec,
    purpose: "checkpoint",
  });
  assert.deepEqual(parseCheckpointSpriteName(otherCkpt), {
    scheme: "new",
    segment: tenantNameSegment("other-tenant"),
  });
  // Legacy infix form (`cac-<seg>-ckpt-<unique16>`) classifies as
  // checkpoint, never session, so stragglers sweep/count as checkpoint.
  assert.deepEqual(parseCheckpointSpriteName("cac-acme-ckpt-1111222233334444"), {
    scheme: "legacy",
    segment: "acme",
  });
  assert.equal(parseSessionSpriteName("cac-acme-ckpt-1111222233334444"), null);
  // Suffix form is likewise checkpoint-only.
  assert.equal(parseSessionSpriteName(freshCkpt), null);
  assert.notEqual(parseCheckpointSpriteName(freshCkpt), null);
  // Foreign and malformed names.
  assert.equal(parseCheckpointSpriteName("other-app-x"), null);
  assert.equal(parseCheckpointSpriteName("cac-sean-ckpt-short"), null);
  assert.equal(parseCheckpointSpriteName("cac-sean-ckpt-111122223333444"), null);
});

test("listCheckpointVms lists checkpoint sprites org-wide and disjoint from session listing", { timeout: 30_000 }, async () => {
  const sid = "12345678-abcd-4abc-8abc-0123456789ab";
  const A = "alice-tenant-0001";
  const B = "bob-tenant-0000002";
  const names = [
    spriteNameFor({ tenant_id: A, session_id: sid, environment: "default", project: "x", purpose: "checkpoint" }),
    `cac-${legacyTenantSegment(A)}-aaaaaaaaaaaaaaaa-ckpt`,
    "cac-sean-ckpt-bbbbbbbbbbbbbbbb",
    spriteNameFor({ tenant_id: B, session_id: sid, environment: "default", project: "x", purpose: "checkpoint" }),
    spriteNameFor({ tenant_id: A, session_id: sid, environment: "default", project: "x" }),
    spriteNameFor({ tenant_id: A, session_id: sid, environment: "default", project: "x", purpose: "verify" }),
    "unrelated-sprite",
  ];
  const server: Server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ sprites: names.map((name) => ({ name })), org: { name: "test-org" } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const p = new SpritesProvider({ token: "test-token", baseUrl: `http://127.0.0.1:${port}` });
    const ckpts = (await p.listCheckpointVms()).map((v) => v.provider_ref).sort();
    assert.deepEqual(
      ckpts,
      [names[0], names[1], names[2], names[3]].sort(),
      "new + legacy checkpoint sprites for every tenant, nothing else",
    );
    const sessions = (await p.listSessionVms()).map((s) => s.provider_ref);
    assert.deepEqual(sessions, [names[4]], "checkpoint names never appear as session sprites");
  } finally {
    server.close();
  }
});

test("listQuotaVms partitions sessions and checkpoints in one listing fetch", { timeout: 30_000 }, async () => {
  const sid = "12345678-abcd-4abc-8abc-0123456789ab";
  const names = [
    spriteNameFor({ tenant_id: "sean", session_id: sid, environment: "default", project: "x" }),
    spriteNameFor({ tenant_id: "sean", session_id: sid, environment: "default", project: "x", purpose: "checkpoint" }),
    "cac-sean-ckpt-bbbbbbbbbbbbbbbb",
    spriteNameFor({ tenant_id: "sean", session_id: sid, environment: "default", project: "x", purpose: "verify" }),
    "unrelated-sprite",
  ];
  let listings = 0;
  const server: Server = createServer((req, res) => {
    listings += 1;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ sprites: names.map((name) => ({ name })), org: { name: "test-org" } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const p = new SpritesProvider({ token: "test-token", baseUrl: `http://127.0.0.1:${port}` });
    const partitioned = await p.listQuotaVms();
    assert.equal(listings, 1, "one underlying GET /v1/sprites per quota listing");
    assert.deepEqual(partitioned.sessions.map((v) => v.provider_ref), [names[0]]);
    assert.deepEqual(partitioned.checkpoints.map((v) => v.provider_ref).sort(), [names[1], names[2]].sort());
  } finally {
    server.close();
  }
});

// ENC-1080 checkpoint/fork client (Sprites 2 API, version 2026-12-01).
// The server is the shared mock factory (test/helpers/mock-sprites.ts):
// it owns the create response, the single-sprite read, and the request
// log, so the generation surface has one definition. This suite adds
// the checkpoint/fork/checkpoints/exec routes via `extra`. NDJSON
// bodies come from the shared serializer in the same helper.

async function startCheckpointMock(opts: { execExit?: number; createBackend?: string | null; createRawBody?: string; spriteBackends?: Record<string, string>; plain404Sources?: string[] } = {}) {
  const mock = await startMockSpritesServer({
    createBackend: opts.createBackend,
    createRawBody: opts.createRawBody,
    spriteBackend: (name) => opts.spriteBackends?.[name],
    plain404Sprites: opts.plain404Sources ?? [],
    extra: ({ req, res, body, parts, sendJson }) => {
      if (req.method === "POST" && parts[3] === "checkpoint") {
        const parsed = body ? (JSON.parse(body) as { id?: string; comment?: string }) : {};
        if (parsed.id === "busy-v1") {
          sendJson(503, { error: { code: "storage_busy", message: "storage is busy" } });
        } else if (parsed.id === "err-v1") {
          res.setHeader("Content-Type", "application/x-ndjson");
          res.end(ndjson([
            { type: "progress", data: "working" },
            { type: "error", error: { code: "checkpoint_failed", message: "boom" } },
          ]));
        } else {
          const id = parsed.id ?? "v1";
          res.setHeader("Content-Type", "application/x-ndjson");
          res.end(ndjson([
            { type: "progress", data: "working" },
            { type: "info", data: `ID: ${id}` },
          ]));
        }
        return true;
      }
      if (req.method === "POST" && parts[3] === "fork") {
        const parsed = JSON.parse(body) as { id: string; new_sprite_name?: string };
        if (parsed.id === "err-fork") {
          res.setHeader("Content-Type", "application/x-ndjson");
          res.end(ndjson([
            { type: "progress", data: "forking" },
            { type: "error", error: { code: "fork_failed", message: "fork boom" } },
          ]));
        } else {
          const newName = parsed.new_sprite_name ?? "forked-sprite";
          res.setHeader("Content-Type", "application/x-ndjson");
          res.end(ndjson([
            { type: "progress", data: "forking" },
            { type: "fork", sprite: { id: "spr_fork", name: newName }, sprite_name: newName },
          ]));
        }
        return true;
      }
      if (req.method === "GET" && parts[3] === "checkpoints") {
        const name = parts[2];
        if (name === "bad-shape") sendJson(200, { unexpected: [] });
        else if (name === "bare-array-shape") {
          sendJson(200, [
            { id: "v1", comment: "snap", create_time: "2027-01-02T13:57:24.103Z", is_auto: false },
            { id: "v2" },
          ]);
        } else if (name === "items-shape") sendJson(200, { items: [{ id: "v9" }] });
        else sendJson(200, { checkpoints: [{ id: "v1" }, { id: "v2", comment: "second" }] });
        return true;
      }
      if (req.method === "DELETE" && parts[3] === "checkpoints") {
        res.statusCode = 204;
        res.end();
        return true;
      }
      if (req.method === "POST" && parts[3] === "exec") {
        res.setHeader("Content-Type", "application/x-ndjson");
        const exit = opts.execExit ?? 0;
        res.end(exit === 0 ? ndjsonExec({}, 0) : ndjsonExec({ stderr: "mkdir failed\\n" }, exit));
        return true;
      }
      return false;
    },
  });
  return { server: mock.server, seen: mock.seen, provider: mock.provider };
}
void test("checkpoint create/list/delete and fork happy path (mock server)", { timeout: 30_000 }, async () => {
  const { server, seen, provider: p } = await startCheckpointMock();
  try {
    const source = await p.createSession({
      tenant_id: "sean",
      session_id: "12345678-abcd-4abc-8abc-0123456789ab",
      environment: "default",
      project: "mock",
    });
    const cp = await p.createCheckpoint(source.provider_ref, { id: "v1", comment: "snap" });
    assert.equal(cp.checkpoint_id, "v1");
    const cpReq = seen.find((r) => r.method === "POST" && new URL(r.url, "http://x").pathname.endsWith("/checkpoint"));
    assert.ok(cpReq, "checkpoint called");
    assert.equal(new URL(cpReq.url, "http://x").pathname, `/v1/sprites/${source.provider_ref}/checkpoint`);
    assert.equal(cpReq.version, "2026-12-01");
    assert.equal(cpReq.auth, "Bearer test-token");
    assert.deepEqual(JSON.parse(cpReq.body), { id: "v1", comment: "snap" });

    assert.deepEqual(await p.listCheckpoints(source.provider_ref), ["v1", "v2"]);
    assert.deepEqual(await p.listCheckpoints("bare-array-shape"), ["v1", "v2"]);
    assert.deepEqual(await p.listCheckpoints("items-shape"), ["v9"]);
    await assert.rejects(() => p.listCheckpoints("bad-shape"), /unrecognized response shape/);
    const listReq = seen.find((r) => r.method === "GET" && new URL(r.url, "http://x").pathname.endsWith("/checkpoints"));
    assert.ok(listReq);
    assert.equal(listReq.version, "2026-12-01");
    assert.equal(listReq.auth, "Bearer test-token");

    const spec = { tenant_id: "sean", session_id: "87654321-abcd-4abc-8abc-0123456789ab", environment: "default", project: "mock" };
    const expectedName = spriteNameFor(spec);
    const forked = await p.createSessionFromCheckpoint(spec, { source_ref: source.provider_ref, checkpoint_id: "v1" });
    assert.equal(forked.provider_ref, expectedName);
    const forkReq = seen.find((r) => r.method === "POST" && new URL(r.url, "http://x").pathname.endsWith("/fork"));
    assert.ok(forkReq, "fork called");
    assert.equal(new URL(forkReq.url, "http://x").pathname, `/v1/sprites/${source.provider_ref}/fork`);
    assert.equal(forkReq.version, "2026-12-01");
    assert.equal(forkReq.auth, "Bearer test-token");
    assert.deepEqual(JSON.parse(forkReq.body), { id: "v1", new_sprite_name: expectedName });
    const forkExec = seen.find((r) => {
      if (r.method !== "POST") return false;
      const u = new URL(r.url, "http://x");
      return u.pathname === `/v1/sprites/${expectedName}/exec` && execShellFromBody(r.body).includes("mkdir -p");
    });
    assert.ok(forkExec, "forked session workdir mkdir called");

    await p.deleteCheckpoint(source.provider_ref, "v1");
    const delCp = seen.find((r) => r.method === "DELETE" && new URL(r.url, "http://x").pathname.includes("/checkpoints/"));
    assert.ok(delCp, "checkpoint deleted");
    assert.equal(new URL(delCp.url, "http://x").pathname, `/v1/sprites/${source.provider_ref}/checkpoints/v1`);
    assert.equal(delCp.version, "2026-12-01");
    assert.equal(delCp.auth, "Bearer test-token");
  } finally {
    server.close();
  }
});

void test("checkpoint in-stream error at HTTP 200 rejects", { timeout: 30_000 }, async () => {
  const { server, provider: p } = await startCheckpointMock();
  try {
    const source = await p.createSession({
      tenant_id: "sean", session_id: "12345678-abcd-4abc-8abc-0123456789ab", environment: "default", project: "mock",
    });
    await assert.rejects(
      () => p.createCheckpoint(source.provider_ref, { id: "err-v1" }),
      /checkpoint_failed.*boom/,
    );
  } finally {
    server.close();
  }
});

void test("checkpoint HTTP 503 rejects and surfaces the error code", { timeout: 30_000 }, async () => {
  const { server, provider: p } = await startCheckpointMock();
  try {
    const source = await p.createSession({
      tenant_id: "sean", session_id: "12345678-abcd-4abc-8abc-0123456789ab", environment: "default", project: "mock",
    });
    await assert.rejects(
      () => p.createCheckpoint(source.provider_ref, { id: "busy-v1" }),
      /HTTP 503.*storage_busy/,
    );
  } finally {
    server.close();
  }
});

void test("fork in-stream error rejects without creating a session", { timeout: 30_000 }, async () => {
  const { server, seen, provider: p } = await startCheckpointMock();
  try {
    const spec = { tenant_id: "sean", session_id: "87654321-abcd-4abc-8abc-0123456789ab", environment: "default", project: "mock" };
    await assert.rejects(
      () => p.createSessionFromCheckpoint(spec, { source_ref: "src-sprite", checkpoint_id: "err-fork" }),
      /fork_failed.*fork boom/,
    );
    const expectedName = spriteNameFor(spec);
    assert.equal(
      seen.some((r) => r.method === "POST" && new URL(r.url, "http://x").pathname === `/v1/sprites/${expectedName}/exec`),
      false,
      "no session channel work on a failed fork",
    );
  } finally {
    server.close();
  }
});

void test("fork mkdir failure deletes the forked sprite and rejects", { timeout: 30_000 }, async () => {
  const { server, seen, provider: p } = await startCheckpointMock({ execExit: 1 });
  try {
    const spec = { tenant_id: "sean", session_id: "87654321-abcd-4abc-8abc-0123456789ab", environment: "default", project: "mock" };
    const expectedName = spriteNameFor(spec);
    await assert.rejects(
      () => p.createSessionFromCheckpoint(spec, { source_ref: "src-sprite", checkpoint_id: "v1" }),
      /could not create workspace/,
    );
    const del = seen.find((r) => r.method === "DELETE" && new URL(r.url, "http://x").pathname === `/v1/sprites/${expectedName}`);
    assert.ok(del, "forked sprite cleanup attempted after mkdir failure");
  } finally {
    server.close();
  }
});

// ENC-1123: Sprites 2 only. Generation is an organization setting, so
// the provider reads the generation back and fails closed on Sprites 1.
void test("create that lands on Sprites 1 fails closed and deletes the sprite (mock server)", { timeout: 30_000 }, async () => {
  const { server, seen, provider: p } = await startCheckpointMock({ createBackend: "sprites_1" });
  try {
    const spec = { tenant_id: "sean", session_id: "12345678-abcd-4abc-8abc-0123456789ab", environment: "default", project: "mock" };
    const expectedName = spriteNameFor(spec);
    await assert.rejects(
      () => p.createSession(spec),
      (err: unknown) => {
        assert.ok(isSpritesGenerationError(err), "the refusal is a generation error");
        assert.ok(err instanceof SpritesGenerationError);
        assert.match(err.message, /is on Sprites 1/);
        assert.match(err.message, /Turn on Sprites 2/);
        return true;
      },
    );
    const del = seen.find((r) => r.method === "DELETE" && new URL(r.url, "http://x").pathname === `/v1/sprites/${expectedName}`);
    assert.ok(del, "the gen-1 sprite was deleted");
    assert.equal(
      seen.some((r) => r.method === "POST" && new URL(r.url, "http://x").pathname.endsWith("/exec")),
      false,
      "no session work ran on the gen-1 sprite",
    );
  } finally {
    server.close();
  }
});

void test("restore from a Sprites 1 checkpoint source fails closed before any fork (mock server)", { timeout: 30_000 }, async () => {
  const { server, seen, provider: p } = await startCheckpointMock({ spriteBackends: { "gen1-source": "sprites_1" } });
  try {
    const spec = { tenant_id: "sean", session_id: "87654321-abcd-4abc-8abc-0123456789ab", environment: "default", project: "mock" };
    await assert.rejects(
      () => p.createSessionFromCheckpoint(spec, { source_ref: "gen1-source", checkpoint_id: "v1" }),
      (err: unknown) => {
        assert.ok(isSpritesGenerationError(err), "the refusal is a generation error");
        assert.match((err as Error).message, /is on Sprites 1/);
        assert.match((err as Error).message, /re-publish the environment/);
        return true;
      },
    );
    assert.equal(
      seen.some((r) => r.method === "POST" && new URL(r.url, "http://x").pathname.endsWith("/fork")),
      false,
      "no fork attempted against a Sprites 1 source",
    );
    const read = seen.find((r) => r.method === "GET" && new URL(r.url, "http://x").pathname === "/v1/sprites/gen1-source");
    assert.ok(read, "the source generation was read back first");
    assert.equal(read.version, "2026-12-01");
  } finally {
    server.close();
  }
});

void test("restore source answered by the Sprites 1 stack (plain-text 404) fails closed as a generation error", { timeout: 30_000 }, async () => {
  const { server, seen, provider: p } = await startCheckpointMock({ plain404Sources: ["v1stack-source"] });
  try {
    const spec = { tenant_id: "sean", session_id: "87654321-abcd-4abc-8abc-0123456789ab", environment: "default", project: "mock" };
    await assert.rejects(
      () => p.createSessionFromCheckpoint(spec, { source_ref: "v1stack-source", checkpoint_id: "v1" }),
      (err: unknown) => {
        assert.ok(isSpritesGenerationError(err), "the plain-text 404 reads as a generation failure");
        assert.match((err as Error).message, /HTTP 404/);
        assert.match((err as Error).message, /Turn on Sprites 2/);
        return true;
      },
    );
    assert.equal(
      seen.some((r) => r.method === "POST" && new URL(r.url, "http://x").pathname.endsWith("/fork")),
      false,
      "no fork attempted",
    );
  } finally {
    server.close();
  }
});

void test("create with no generation in the response is confirmed by read-back: Sprites 2 proceeds (mock server)", { timeout: 30_000 }, async () => {
  const spec = { tenant_id: "sean", session_id: "12345678-abcd-4abc-8abc-0123456789ab", environment: "default", project: "mock" };
  const expectedName = spriteNameFor(spec);
  const { server, seen, provider: p } = await startCheckpointMock({
    createBackend: null,
    spriteBackends: { [expectedName]: "sprites_2" },
  });
  try {
    const session = await p.createSession(spec);
    assert.equal(session.provider_ref, expectedName);
    const read = seen.find((r) => r.method === "GET" && new URL(r.url, "http://x").pathname === `/v1/sprites/${expectedName}`);
    assert.ok(read, "the unreported generation was confirmed by a read-back");
    assert.equal(
      seen.some((r) => r.method === "DELETE" && new URL(r.url, "http://x").pathname === `/v1/sprites/${expectedName}`),
      false,
      "a confirmed Sprites 2 sprite is never deleted",
    );
  } finally {
    server.close();
  }
});

void test("create with no generation in the response and a Sprites 1 read-back fails closed and deletes (mock server)", { timeout: 30_000 }, async () => {
  const spec = { tenant_id: "sean", session_id: "12345678-abcd-4abc-8abc-0123456789ab", environment: "default", project: "mock" };
  const expectedName = spriteNameFor(spec);
  const { server, seen, provider: p } = await startCheckpointMock({
    createBackend: null,
    spriteBackends: { [expectedName]: "sprites_1" },
  });
  try {
    await assert.rejects(
      () => p.createSession(spec),
      (err: unknown) => {
        assert.ok(isSpritesGenerationError(err), "the refusal is a generation error");
        assert.match((err as Error).message, /is on Sprites 1/);
        assert.match((err as Error).message, /the sprite was deleted/);
        return true;
      },
    );
    const del = seen.find((r) => r.method === "DELETE" && new URL(r.url, "http://x").pathname === `/v1/sprites/${expectedName}`);
    assert.ok(del, "the confirmed gen-1 sprite was deleted");
  } finally {
    server.close();
  }
});

void test("restore whose fork lands on Sprites 1 fails closed and deletes the fork (mock server)", { timeout: 30_000 }, async () => {
  const spec = { tenant_id: "sean", session_id: "87654321-abcd-4abc-8abc-0123456789ab", environment: "default", project: "mock" };
  const expectedName = spriteNameFor(spec);
  const { server, seen, provider: p } = await startCheckpointMock({
    spriteBackends: { "gen2-source": "sprites_2", [expectedName]: "sprites_1" },
  });
  try {
    await assert.rejects(
      () => p.createSessionFromCheckpoint(spec, { source_ref: "gen2-source", checkpoint_id: "v1" }),
      (err: unknown) => {
        assert.ok(isSpritesGenerationError(err), "the refusal is a generation error");
        assert.match((err as Error).message, /forked sprite .* is on Sprites 1/);
        return true;
      },
    );
    assert.ok(
      seen.some((r) => r.method === "POST" && new URL(r.url, "http://x").pathname.endsWith("/fork")),
      "the fork itself was attempted against the gen-2 source",
    );
    const del = seen.find((r) => r.method === "DELETE" && new URL(r.url, "http://x").pathname === `/v1/sprites/${expectedName}`);
    assert.ok(del, "the gen-1 fork was deleted");
    assert.equal(
      seen.some((r) => r.method === "POST" && new URL(r.url, "http://x").pathname === `/v1/sprites/${expectedName}/exec`),
      false,
      "no session work ran on the gen-1 fork",
    );
  } finally {
    server.close();
  }
});

void test("non-JSON create response is confirmed by read-back before any delete (mock server)", { timeout: 30_000 }, async () => {
  const spec = { tenant_id: "sean", session_id: "12345678-abcd-4abc-8abc-0123456789ab", environment: "default", project: "mock" };
  const expectedName = spriteNameFor(spec);
  const { server, seen, provider: p } = await startCheckpointMock({
    createRawBody: "created, trust me",
    spriteBackends: { [expectedName]: "sprites_2" },
  });
  try {
    const session = await p.createSession(spec);
    assert.equal(session.provider_ref, expectedName);
    assert.ok(
      seen.some((r) => r.method === "GET" && new URL(r.url, "http://x").pathname === `/v1/sprites/${expectedName}`),
      "the unreadable create response was confirmed by a read-back",
    );
    assert.equal(
      seen.some((r) => r.method === "DELETE" && new URL(r.url, "http://x").pathname === `/v1/sprites/${expectedName}`),
      false,
      "a confirmed Sprites 2 sprite is never deleted",
    );
  } finally {
    server.close();
  }
});
