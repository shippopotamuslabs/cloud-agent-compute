// Sprites provider tests: (1) the activation gate — without credentials the
// provider reports unavailable and makes no network calls; (2) against a
// local mock HTTP server, the provider issues the documented API calls
// (PUT create, POST exec, DELETE) with the bearer token. The live Fly API
// is never touched.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { SpritesProvider } from "../src/providers/sprites.js";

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

test("sprites provider speaks the documented API shape (mock server)", { timeout: 30_000 }, async () => {
  const seen: { method: string; url: string; auth: string | undefined; body: string }[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && req.url!.endsWith("/exec")) {
        res.end(JSON.stringify({ stdout: "hello from sprite\n", stderr: "", exit_code: 0 }));
      } else {
        res.end(JSON.stringify({ ok: true }));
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
    assert.match(session.provider_ref, /^cac-sean-/);

    const out = await session.channel.run("echo hello");
    assert.equal(out.stdout, "hello from sprite\n");
    assert.equal(out.exit_code, 0);

    await p.destroySession(session);

    const create = seen.find((r) => r.method === "PUT");
    assert.ok(create, "sprite created via PUT");
    assert.match(create.url, /^\/v1\/sprites\/cac-sean-/);
    assert.equal(create.auth, "Bearer test-token");
    const exec = seen.find((r) => r.method === "POST" && r.url.endsWith("/exec") && r.body.includes("echo hello"));
    assert.ok(exec, "exec called with the user command");
    assert.match(JSON.parse(exec.body).command, /echo hello/);
    const del = seen.find((r) => r.method === "DELETE");
    assert.ok(del, "sprite destroyed via DELETE");
  } finally {
    server.close();
  }
});
