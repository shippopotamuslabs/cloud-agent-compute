// Workstream 6b: Fly Machines provider tests against a local mock of the
// live-verified Fly.io Machines API (https://api.machines.dev). The live
// Fly API is never touched here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FlyMachinesProvider,
  legacyTenantSegment,
  machineNameFor,
  tenantNameSegment,
} from "../src/providers/fly-machines.js";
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
    assert.equal(
      (createReq.body as { name?: string }).name,
      machineNameFor({
        tenant_id: "default",
        session_id: "12345678-abcd-4abc-8abc-0123456789ab",
        environment: "default",
        project: "mock",
      }),
    );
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

interface ListedMachine {
  id: string;
  name: string;
  state: string;
  config?: { metadata?: Record<string, unknown> };
}

async function withListMachinesServer(
  machines: ListedMachine[],
  fn: (provider: FlyMachinesProvider) => Promise<void>,
): Promise<void> {
  const server: Server = createServer((req, res) => {
    const u = new URL(req.url!, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && u.pathname === "/v1/apps/cac-app/machines") {
      res.end(JSON.stringify(machines));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    await fn(new FlyMachinesProvider({ token: "tok", app: "cac-app", baseUrl: `http://127.0.0.1:${port}` }));
  } finally {
    server.close();
  }
}

// ENC-987: Fly Machines uses the shared tenant-safe name scheme; these
// cases pin provider-specific shape, legacy fallback, and sweep matching.
void test("machine names use the hashed tenant segment and the Fly default legacy fallback", () => {
  const sid = "12345678-abcd-4abc-8abc-0123456789ab";
  const A = "abcdefghijklmnopAtenant001";
  const B = "abcdefghijklmnopBtenant001";
  assert.equal(legacyTenantSegment(A), legacyTenantSegment(B));
  assert.notEqual(
    machineNameFor({ tenant_id: A, session_id: sid, environment: "default", project: "x" }),
    machineNameFor({ tenant_id: B, session_id: sid, environment: "default", project: "x" }),
  );
  const verify = machineNameFor({
    tenant_id: "sean",
    session_id: sid,
    environment: "default",
    project: "x",
    purpose: "verify",
  });
  assert.match(verify, /^cac-[a-z0-9-]+-verify-[a-f0-9]{16}$/);
  assert.ok(Buffer.byteLength(verify, "utf8") <= 63);
  assert.equal(legacyTenantSegment(""), "default");
  assert.equal(legacyTenantSegment("___"), "default");
});

void test("listVerificationVms matches exact cac_tenant_id metadata for the tenant only", { timeout: 30_000 }, async () => {
  const sid = "12345678-abcd-4abc-8abc-0123456789ab";
  const A = "alice-tenant-0001";
  const B = "bob-tenant-0000002";
  const verifyMeta = (tenantId: string) => ({ metadata: { cac_purpose: "verify", cac_tenant_id: tenantId } });
  const machines: ListedMachine[] = [
    {
      id: "mach_a_new",
      name: machineNameFor({ tenant_id: A, session_id: sid, environment: "default", project: "x", purpose: "verify" }),
      state: "started",
      config: verifyMeta(A),
    },
    {
      id: "mach_a_legacy",
      name: `cac-${legacyTenantSegment(A)}-verify-aaaaaaaaaaaaaaaa`,
      state: "started",
      config: verifyMeta(A),
    },
    {
      id: "mach_b_new",
      name: machineNameFor({ tenant_id: B, session_id: sid, environment: "default", project: "x", purpose: "verify" }),
      state: "started",
      config: verifyMeta(B),
    },
    {
      id: "mach_b_legacy",
      name: `cac-${legacyTenantSegment(B)}-verify-bbbbbbbbbbbbbbbb`,
      state: "started",
      config: verifyMeta(B),
    },
    {
      id: "mach_a_session",
      name: machineNameFor({ tenant_id: A, session_id: sid, environment: "default", project: "x" }),
      state: "started",
      config: { metadata: { cac_purpose: "session", cac_tenant_id: A } },
    },
    {
      id: "mach_destroyed",
      name: machineNameFor({ tenant_id: A, session_id: sid, environment: "default", project: "x", purpose: "verify" }),
      state: "destroyed",
      config: verifyMeta(A),
    },
  ];
  await withListMachinesServer(machines, async (p) => {
    const forA = (await p.listVerificationVms(A)).map((v) => v.provider_ref).sort();
    assert.deepEqual(forA, ["mach_a_legacy", "mach_a_new"].sort(), "A lists exactly its new + legacy verify VMs");
    const forB = (await p.listVerificationVms(B)).map((v) => v.provider_ref).sort();
    assert.deepEqual(forB, ["mach_b_legacy", "mach_b_new"].sort(), "B lists exactly its new + legacy verify VMs");
  });
});

void test("listVerificationVms never lists a colliding-prefix tenant's verify VM", { timeout: 30_000 }, async () => {
  // Colliding-prefix pair: identical under the legacy 16-char sanitize.
  // Names use the shared legacy prefix; cac_tenant_id metadata decides.
  const A = "abcdefghijklmnopAtenant001";
  const B = "abcdefghijklmnopBtenant001";
  assert.equal(legacyTenantSegment(A), legacyTenantSegment(B));
  assert.notEqual(tenantNameSegment(A), tenantNameSegment(B));
  const verifyMeta = (tenantId: string) => ({ metadata: { cac_purpose: "verify", cac_tenant_id: tenantId } });

  const machines: ListedMachine[] = [
    {
      id: "mach_a_verify",
      name: `cac-${legacyTenantSegment(A)}-verify-aaaaaaaaaaaaaaaa`,
      state: "started",
      config: verifyMeta(A),
    },
    {
      id: "mach_b_verify",
      name: `cac-${legacyTenantSegment(B)}-verify-bbbbbbbbbbbbbbbb`,
      state: "started",
      config: verifyMeta(B),
    },
  ];
  await withListMachinesServer(machines, async (p) => {
    const forA = (await p.listVerificationVms(A)).map((v) => v.provider_ref);
    assert.deepEqual(forA, ["mach_a_verify"], "A's sweep lists A's verify VM");
    assert.equal(forA.includes("mach_b_verify"), false, "A's sweep never lists B's verify VM");
    const forB = (await p.listVerificationVms(B)).map((v) => v.provider_ref);
    assert.deepEqual(forB, ["mach_b_verify"], "B's sweep lists B's verify VM");
    assert.equal(forB.includes("mach_a_verify"), false, "B's sweep never lists A's verify VM");
  });
});

// ENC-1121 (a): names prove nothing about tenancy. A VM named for tenant
// A with tenant B metadata lists under B only, and a name-only VM with no
// metadata lists under neither tenant.
void test("listVerificationVms ignores name prefixes and matches cac_tenant_id metadata exactly (ENC-1121)", { timeout: 30_000 }, async () => {
  const sid = "12345678-abcd-4abc-8abc-0123456789ab";
  const A = "alice-tenant-0001";
  const B = "bob-tenant-0000002";
  const nameFor = (tenantId: string) =>
    machineNameFor({ tenant_id: tenantId, session_id: sid, environment: "default", project: "x", purpose: "verify" });
  const machines: ListedMachine[] = [
    {
      id: "mach_named_b_meta_a",
      name: nameFor(B),
      state: "started",
      config: { metadata: { cac_purpose: "verify", cac_tenant_id: A } },
    },
    {
      id: "mach_named_a_meta_b",
      name: nameFor(A),
      state: "started",
      config: { metadata: { cac_purpose: "verify", cac_tenant_id: B } },
    },
    {
      id: "mach_named_a_meta_absent",
      name: nameFor(A),
      state: "started",
    },
  ];
  await withListMachinesServer(machines, async (p) => {
    const forA = (await p.listVerificationVms(A)).map((v) => v.provider_ref);
    assert.deepEqual(forA, ["mach_named_b_meta_a"], "A lists the VM whose metadata names A, whatever its name");
    const forB = (await p.listVerificationVms(B)).map((v) => v.provider_ref);
    assert.deepEqual(forB, ["mach_named_a_meta_b"], "B lists the VM whose metadata names B, whatever its name");
  });
});

// ENC-1121 (b): verify-purpose metadata with a missing or malformed
// cac_tenant_id fails closed. The VM stays out of every tenant listing
// and lands on stderr by machine id only, with no tenant values.
void test("listVerificationVms fails closed when cac_tenant_id metadata is missing or malformed (ENC-1121)", { timeout: 30_000 }, async () => {
  const sid = "12345678-abcd-4abc-8abc-0123456789ab";
  const A = "alice-tenant-0001";
  const nameFor = (tenantId: string) =>
    machineNameFor({ tenant_id: tenantId, session_id: sid, environment: "default", project: "x", purpose: "verify" });
  const machines: ListedMachine[] = [
    {
      id: "mach_meta_missing",
      name: nameFor(A),
      state: "started",
      config: { metadata: { cac_purpose: "verify" } },
    },
    {
      id: "mach_meta_empty",
      name: nameFor(A),
      state: "started",
      config: { metadata: { cac_purpose: "verify", cac_tenant_id: "" } },
    },
    {
      id: "mach_meta_numeric",
      name: nameFor(A),
      state: "started",
      config: { metadata: { cac_purpose: "verify", cac_tenant_id: 424242 } },
    },
    {
      id: "mach_meta_good",
      name: nameFor(A),
      state: "started",
      config: { metadata: { cac_purpose: "verify", cac_tenant_id: A } },
    },
  ];
  await withListMachinesServer(machines, async (p) => {
    const stderrLines: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: unknown }).write = (chunk: unknown) => {
      stderrLines.push(String(chunk));
      return true;
    };
    try {
      const forA = (await p.listVerificationVms(A)).map((v) => v.provider_ref);
      assert.deepEqual(forA, ["mach_meta_good"], "only the well-formed metadata match lists");
      const forOther = (await p.listVerificationVms("bob-tenant-0000002")).map((v) => v.provider_ref);
      assert.deepEqual(forOther, [], "missing-metadata VMs list under no tenant");
    } finally {
      (process.stderr as { write: unknown }).write = origWrite;
    }
    const flagged = stderrLines.join("");
    for (const id of ["mach_meta_missing", "mach_meta_empty", "mach_meta_numeric"]) {
      assert.match(flagged, new RegExp(id), `${id} flagged for operator cleanup`);
    }
    assert.match(flagged, /missing cac_tenant_id metadata/, "flag states the missing-metadata shape");
    assert.equal(flagged.includes(A), false, "flag carries no tenant value");
    assert.equal(flagged.includes("alice"), false, "flag carries no tenant name fragment");
  });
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
