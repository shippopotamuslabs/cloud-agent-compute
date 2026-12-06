// Workstream 6b: Fly Machines provider tests against a local mock of the
// live-verified Fly.io Machines API (https://api.machines.dev). The live
// Fly API is never touched here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FlyMachinesProvider } from "../src/providers/fly-machines.js";
import { formatRedactedConfig, loadConfig } from "../src/config.js";

test("fly-machines provider is unavailable without token or app", () => {
  const keys = ["CAC_FLY_API_TOKEN", "FLY_API_TOKEN", "CAC_FLY_TOKEN_FILE", "CAC_FLY_MACHINES_APP"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  try {
    const p1 = new FlyMachinesProvider();
    assert.equal(p1.available(), false);
    assert.match(p1.unavailableReason() ?? "", /CAC_FLY_API_TOKEN/);

    const p2 = new FlyMachinesProvider({ token: "tok-only" });
    assert.equal(p2.available(), false);

    const p3 = new FlyMachinesProvider({ app: "app-only" });
    assert.equal(p3.available(), false);
  } finally {
    for (const k of keys) {
      if (saved[k] !== undefined) process.env[k] = saved[k];
    }
  }
});

test("fly-machines provider speaks the live-verified API shape (mock server)", { timeout: 30_000 }, async () => {
  const seen: { method: string; url: string; auth: string | undefined; body: unknown }[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : undefined;
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
      const u = new URL(req.url!, "http://127.0.0.1");
      res.setHeader("Content-Type", "application/json");

      if (req.method === "POST" && u.pathname === "/v1/apps/cac-app/machines") {
        res.end(
          JSON.stringify({
            id: "mach_123",
            name: (body as { name?: string }).name,
            state: "created",
            region: "iad",
            instance_id: "inst_456",
          }),
        );
      } else if (req.method === "GET" && u.pathname === "/v1/apps/cac-app/machines/mach_123/wait") {
        res.end(JSON.stringify({ ok: true, state: "started" }));
      } else if (req.method === "POST" && u.pathname === "/v1/apps/cac-app/machines/mach_123/exec") {
        const cmd = ((body as { command?: string[] }).command ?? [])[2] ?? "";
        if (cmd.includes("echo hello")) {
          res.end(JSON.stringify({ stdout: "hello from machine\n", stderr: "", exit_code: 0, exit_signal: 0 }));
        } else if (cmd.includes("exit 3")) {
          res.end(JSON.stringify({ stdout: "", stderr: "boom\n", exit_code: 3, exit_signal: 0 }));
        } else if (cmd.includes("cat")) {
          res.end(JSON.stringify({ stdout: "from-stdin\n", stderr: "", exit_code: 0, exit_signal: 0 }));
        } else {
          res.end(JSON.stringify({ stdout: "", stderr: "", exit_code: 0, exit_signal: 0 }));
        }
      } else if (req.method === "DELETE" && u.pathname === "/v1/apps/cac-app/machines/mach_123") {
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const p = new FlyMachinesProvider({
      token: "fly-test-token",
      app: "cac-app",
      region: "iad",
      image: "debian:bookworm-slim",
      baseUrl: `http://127.0.0.1:${port}`,
    });
    assert.equal(p.available(), true);

    const session = await p.createSession({
      tenant_id: "default",
      session_id: "12345678-abcd-4abc-8abc-0123456789ab",
      environment: "default",
      project: "mock",
    });
    assert.equal(session.provider_ref, "mach_123");
    assert.equal(session.channel.workdir, "/workspace/cac-workspace");

    const ok = await session.channel.run("echo hello");
    assert.equal(ok.stdout, "hello from machine\n");
    assert.equal(ok.stderr, "");
    assert.equal(ok.exit_code, 0);

    const fail = await session.channel.run("exit 3");
    assert.equal(fail.exit_code, 3);
    assert.equal(fail.stderr, "boom\n");

    const stdinRes = await session.channel.run("cat", { input: "from-stdin\n" });
    assert.equal(stdinRes.stdout, "from-stdin\n");

    await p.destroySession(session);

    const createReq = seen.find((r) => r.method === "POST" && r.url === "/v1/apps/cac-app/machines");
    assert.ok(createReq);
    assert.equal(createReq.auth, "Bearer fly-test-token");
    assert.deepEqual((createReq.body as any).config.init, { cmd: ["sleep", "infinity"] });
    assert.equal((createReq.body as any).config.auto_destroy, false);
    assert.equal((createReq.body as any).region, "iad");

    const waitReq = seen.find((r) => r.method === "GET" && r.url.includes("/wait?"));
    assert.ok(waitReq);
    const waitUrl = new URL(waitReq.url, "http://x");
    assert.equal(waitUrl.searchParams.get("state"), "started");
    assert.equal(waitUrl.searchParams.get("instance_id"), "inst_456");

    const execReq = seen.find((r) => r.method === "POST" && r.url.endsWith("/exec") && (r.body as any).command[2].includes("echo hello"));
    assert.ok(execReq);
    assert.equal((execReq.body as any).command[0], "bash");
    assert.equal((execReq.body as any).command[1], "-c");
    assert.equal(typeof (execReq.body as any).timeout, "number");

    const delReq = seen.find((r) => r.method === "DELETE");
    assert.ok(delReq);
    assert.equal(delReq.url, "/v1/apps/cac-app/machines/mach_123?force=true");

    // Bootstrap files passed at createSession go into config.files as base64 raw_value
    const bsSession = await p.createSession({
      tenant_id: "default",
      session_id: "abcdef12-abcd-4abc-8abc-0123456789ab",
      environment: "my-env",
      project: "mock",
      bootstrapFiles: [{ path: "/tmp/.cac-bs.sh", content: "#!/bin/bash\necho ok\n", mode: "0700" }],
    });
    assert.equal(bsSession.bootstrapFilesDelivered, true);
    const bsCreate = seen.filter((r) => r.method === "POST" && r.url === "/v1/apps/cac-app/machines")[1];
    assert.deepEqual((bsCreate.body as any).config.files, [
      {
        guest_path: "/tmp/.cac-bs.sh",
        raw_value: Buffer.from("#!/bin/bash\necho ok\n", "utf8").toString("base64"),
      },
    ]);
    await p.destroySession(bsSession);
  } finally {
    server.close();
  }
});

test("fly-machines provider cleans up machine if wait fails during createSession", async () => {
  const deleted: string[] = [];
  const server: Server = createServer((req, res) => {
    const u = new URL(req.url!, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && u.pathname.endsWith("/machines")) {
      res.end(JSON.stringify({ id: "mach_orphan", instance_id: "inst_1" }));
    } else if (req.method === "GET" && u.pathname.endsWith("/wait")) {
      res.statusCode = 408;
      res.end(JSON.stringify({ error: "timeout" }));
    } else if (req.method === "DELETE") {
      deleted.push(u.pathname + u.search);
      res.end(JSON.stringify({ ok: true }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const p = new FlyMachinesProvider({
      token: "tok",
      app: "cac-app",
      baseUrl: `http://127.0.0.1:${port}`,
    });
    await assert.rejects(
      () =>
        p.createSession({
          tenant_id: "default",
          session_id: "12345678-abcd-4abc-8abc-0123456789ab",
          environment: "default",
          project: "p",
        }),
      /wait started mach_orphan failed/,
    );
    assert.deepEqual(deleted, ["/v1/apps/cac-app/machines/mach_orphan?force=true"]);
  } finally {
    server.close();
  }
});

test("fly-machines config loads from env and masks token", () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-fly-cfg-"));
  try {
    const cfg = loadConfig({
      cwd: dir,
      env: {
        CAC_FLY_API_TOKEN: "secret-fly-token",
        CAC_FLY_MACHINES_APP: "my-workers",
        CAC_FLY_MACHINES_REGION: "ord",
        CAC_FLY_MACHINES_IMAGE: "ubuntu:24.04",
      },
    });
    assert.equal(cfg.providers.flyMachines.token, "secret-fly-token");
    assert.equal(cfg.providers.flyMachines.app, "my-workers");
    assert.equal(cfg.providers.flyMachines.region, "ord");
    assert.equal(cfg.providers.flyMachines.image, "ubuntu:24.04");
    const redacted = formatRedactedConfig(cfg) as any;
    assert.equal(redacted.providers.flyMachines.token, "***");
    assert.doesNotMatch(JSON.stringify(redacted), /secret-fly-token/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
