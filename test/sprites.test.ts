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
import { SpritesProvider, parseSpritesExecFrames } from "../src/providers/sprites.js";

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
    assert.match(session.provider_ref, /^cac-sean-[a-f0-9]{16}$/, "sprite names end alphanumeric (live API rejects a trailing hyphen)");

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
