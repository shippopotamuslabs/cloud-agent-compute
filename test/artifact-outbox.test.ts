// CAC-94: single outbox directory convention, curated environment descriptions,
// session guidance, and provider outbox directory preparation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SESSION_OUTBOX_DIR,
  buildSessionOutboxGuidance,
  sessionOutboxPath,
} from "../src/artifact-outbox.js";
import { CURATED_ENVIRONMENTS, curatedDescription } from "../src/curated-envs.js";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { ownerBreakglassPrincipal, tenantPrincipal } from "../src/principal.js";
import { FlyMachinesProvider } from "../src/providers/fly-machines.js";
import { LocalProvider } from "../src/providers/local.js";
import { sha256Hex } from "../src/store.js";
import { execShellFromBody, ndjsonExec, startMockSpritesServer } from "./helpers/mock-sprites.js";
import { cleanupTestHarness, makeTestHarness, waitFor } from "./helpers/dashboard-harness.js";

function parseTool(result: Record<string, unknown>): Record<string, unknown> {
  const content = result.content as Array<{ text?: string }> | undefined;
  const text = content?.[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  return JSON.parse(text) as Record<string, unknown>;
}

function repoFileText(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../${relPath}`, import.meta.url)), "utf8");
}

function seedPublishedCuratedEnv(daemon: Daemon, ownerTenant: string, slug: string): void {
  const script = "#!/bin/bash\necho ready\n";
  const scriptSha = sha256Hex(script);
  const setupSessionId = `setup-${slug}`;
  const ts = "2026-01-01T00:00:00.000Z";
  daemon.store.upsertEnvironment(ownerTenant, slug, "local");
  daemon.store.registerSession({
    tenant_id: ownerTenant,
    session_id: setupSessionId,
    environment: slug,
    project: slug,
    provider: "local",
    provider_ref: null,
    workdir: `/tmp/${setupSessionId}`,
    kind: "setup",
  });
  let seq = 0;
  const emit = (type: Parameters<Daemon["store"]["appendEvent"]>[0]["type"], payload: Record<string, unknown>) => {
    daemon.store.appendEvent({
      tenant_id: ownerTenant,
      session_id: setupSessionId,
      seq: ++seq,
      type,
      ts,
      payload,
    });
  };
  emit("session.created", { environment: slug, project: slug, provider: "local", kind: "setup" });
  emit("env.setup_started", { environment: slug });
  emit("env.script_updated", { environment: slug, script, script_revision: 1, script_sha256: scriptSha });
  emit("env.approval_requested", { environment: slug, script_revision: 1, script_sha256: scriptSha });
  emit("env.approved", { environment: slug, script_revision: 1, script_sha256: scriptSha });
  emit("env.published", {
    environment: slug,
    version: 1,
    script,
    script_revision: 1,
    script_sha256: scriptSha,
    provider: "local",
    strategy: "clean-room-replay",
  });
}

void test("SESSION_OUTBOX_DIR is a single relative POSIX path segment", () => {
  assert.ok(SESSION_OUTBOX_DIR.length > 0);
  assert.equal(SESSION_OUTBOX_DIR.includes("/"), false);
  assert.equal(SESSION_OUTBOX_DIR.includes("\\"), false);
  assert.notEqual(SESSION_OUTBOX_DIR, ".");
  assert.notEqual(SESSION_OUTBOX_DIR, "..");
});

void test("sessionOutboxPath joins POSIX workdirs and rejects empty input", () => {
  assert.equal(sessionOutboxPath("/workspace/cac-workspace"), `/workspace/cac-workspace/${SESSION_OUTBOX_DIR}`);
  assert.equal(sessionOutboxPath("$HOME/cac-workspace"), `$HOME/cac-workspace/${SESSION_OUTBOX_DIR}`);
  assert.equal(sessionOutboxPath("/tmp/session/workspace/"), `/tmp/session/workspace/${SESSION_OUTBOX_DIR}`);
  assert.throws(() => sessionOutboxPath(""), /non-empty/);
  assert.throws(() => sessionOutboxPath("   "), /non-empty/);
});

void test("buildSessionOutboxGuidance states unconditional transfer and avoids duplication", () => {
  const base = buildSessionOutboxGuidance();
  assert.ok(base.includes(`${SESSION_OUTBOX_DIR}/`));
  assert.match(base, /unconditionally/i);
  assert.match(base, /temporary/i);

  const composed = buildSessionOutboxGuidance({ environmentDescription: "Python environment." });
  assert.ok(composed.startsWith("Python environment. "));
  assert.ok(composed.endsWith(base));

  const idempotent = buildSessionOutboxGuidance({ environmentDescription: `  ${composed}  ` });
  assert.equal(idempotent, composed);
});

void test("curated environment descriptions carry the canonical outbox guidance", () => {
  assert.ok(CURATED_ENVIRONMENTS.length >= 2);
  const base = buildSessionOutboxGuidance();
  for (const env of CURATED_ENVIRONMENTS) {
    const desc = curatedDescription(env.slug);
    assert.equal(desc, env.description);
    assert.ok(desc?.includes(`${SESSION_OUTBOX_DIR}/`), `${env.slug} description references ${SESSION_OUTBOX_DIR}/`);
    assert.ok(desc?.includes(base), `${env.slug} description includes canonical guidance`);
  }
  assert.equal(curatedDescription("custom-unknown-env"), undefined);
});

void test("consumers reference artifact-outbox.ts instead of duplicating the path literal", () => {
  const consumers = [
    "src/curated-envs.ts",
    "src/mcp.ts",
    "src/daemon.ts",
    "src/providers/local.ts",
    "src/providers/sprites.ts",
    "src/providers/fly-machines.ts",
  ];
  const hardcodedLiteral = new RegExp(`["'\`]\\/?${SESSION_OUTBOX_DIR}(?:\\/|["'\`])`);
  for (const file of consumers) {
    const text = repoFileText(file);
    assert.match(text, /artifact-outbox\.js/, `${file} imports from artifact-outbox.js`);
    assert.equal(hardcodedLiteral.test(text), false, `${file} must not hardcode ${SESSION_OUTBOX_DIR} path literal`);
  }
});

void test("MCP initialize, tools/list, env.list/get, and session.create surface outbox guidance", { timeout: 60_000 }, async () => {
  const h = await makeTestHarness({
    dataDirPrefix: "cac-outbox-mcp-",
    tenantId: "owner-tenant",
    tenantA: "tenant-a",
    tenantB: "tenant-b",
  });
  const mcp = new McpServer(h.daemon);
  try {
    for (const env of CURATED_ENVIRONMENTS) {
      seedPublishedCuratedEnv(h.daemon, "owner-tenant", env.slug);
    }
    const tenant = tenantPrincipal("tenant-a");
    const init = (await mcp.handleJsonRpc(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      tenant,
    )) as { result: { instructions: string } };
    assert.equal(init.result.instructions, buildSessionOutboxGuidance());

    const toolsRes = (await mcp.handleJsonRpc(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      tenant,
    )) as { result: { tools: Array<{ name: string; description: string }> } };
    const createTool = toolsRes.result.tools.find((t) => t.name === "session.create");
    const writeTool = toolsRes.result.tools.find((t) => t.name === "session.write");
    assert.ok(createTool?.description.includes(SESSION_OUTBOX_DIR));
    assert.ok(writeTool?.description.includes(`${SESSION_OUTBOX_DIR}/`));

    const envList = parseTool(await mcp.callTool("env.list", {}, tenant)) as unknown as Array<Record<string, unknown>>;
    for (const env of CURATED_ENVIRONMENTS) {
      const listed = envList.find((e) => e.name === env.slug);
      assert.equal(listed?.description, curatedDescription(env.slug));
      const detail = parseTool(await mcp.callTool("env.get", { environment: env.slug }, tenant));
      assert.equal(detail.description, curatedDescription(env.slug));

      const created = parseTool(await mcp.callTool("session.create", { environment: env.slug }, tenant));
      assert.equal(created.outbox_dir, SESSION_OUTBOX_DIR);
      assert.equal(created.guidance, curatedDescription(env.slug));
      assert.equal(existsSync(sessionOutboxPath(String(created.workdir))), true);
      await waitFor(
        `${env.slug} session reaches running`,
        () => h.daemon.getState(String(created.session_id), tenant)?.status === "running",
        10_000,
      );
      await mcp.callTool("session.stop", { session_id: created.session_id }, tenant);
    }

    const defaultCreated = parseTool(await mcp.callTool("session.create", { environment: "default" }, tenant));
    assert.equal(defaultCreated.outbox_dir, SESSION_OUTBOX_DIR);
    assert.equal(defaultCreated.guidance, buildSessionOutboxGuidance());
    assert.equal(existsSync(sessionOutboxPath(String(defaultCreated.workdir))), true);
    await mcp.callTool("session.stop", { session_id: defaultCreated.session_id }, tenant);

    const customEnv = parseTool(await mcp.callTool("env.get", { environment: "default" }, tenant));
    assert.equal(customEnv.description, null);

    // Owner break-glass also receives outbox guidance on default sessions.
    const ownerCreated = parseTool(
      await mcp.callTool("session.create", { environment: "default" }, ownerBreakglassPrincipal("owner-tenant")),
    );
    assert.equal(ownerCreated.outbox_dir, SESSION_OUTBOX_DIR);
    assert.equal(ownerCreated.guidance, buildSessionOutboxGuidance());
    await mcp.callTool("session.stop", { session_id: ownerCreated.session_id }, ownerBreakglassPrincipal("owner-tenant"));
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("LocalProvider creates outbox only when prepareOutbox is true", async () => {
  const root = mkdtempSync(join(tmpdir(), "cac-outbox-local-"));
  const provider = new LocalProvider(root);
  try {
    const withOutbox = await provider.createSession({
      tenant_id: "tenant-a",
      session_id: "sess-with",
      environment: "default",
      project: "p",
      prepareOutbox: true,
    });
    assert.equal(existsSync(sessionOutboxPath(withOutbox.channel.workdir)), true);
    await provider.destroySession(withOutbox);

    const withoutOutbox = await provider.createSession({
      tenant_id: "tenant-a",
      session_id: "sess-without",
      environment: "default",
      project: "p",
      purpose: "verify",
    });
    assert.deepEqual(readdirSync(withoutOutbox.channel.workdir), []);
    await provider.destroySession(withoutOutbox);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("SpritesProvider prepares outbox path in mkdir only when prepareOutbox is true", { timeout: 30_000 }, async () => {
  const mock = await startMockSpritesServer({
    extra: ({ req, res, url }) => {
      if (req.method === "POST" && url.pathname.endsWith("/exec")) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/x-ndjson");
        res.end(ndjsonExec({}, 0));
        return true;
      }
      return false;
    },
  });
  try {
    const withOutbox = await mock.provider.createSession({
      tenant_id: "tenant-a",
      session_id: "11111111-1111-4111-8111-111111111111",
      environment: "default",
      project: "p",
      prepareOutbox: true,
    });
    const firstExec = mock.seen.find((r) => r.url.endsWith("/exec"));
    assert.ok(firstExec);
    assert.ok(execShellFromBody(firstExec.body).includes(`mkdir -p "${withOutbox.channel.workdir}" "${sessionOutboxPath(withOutbox.channel.workdir)}"`));

    mock.seen.length = 0;
    const withoutOutbox = await mock.provider.createSession({
      tenant_id: "tenant-a",
      session_id: "22222222-2222-4222-8222-222222222222",
      environment: "default",
      project: "p",
    });
    const secondExec = mock.seen.find((r) => r.url.endsWith("/exec"));
    assert.ok(secondExec);
    const secondShell = execShellFromBody(secondExec.body);
    assert.equal(secondShell.includes(sessionOutboxPath(withoutOutbox.channel.workdir)), false);
  } finally {
    await mock.close();
  }
});

void test("FlyMachinesProvider prepares outbox path in mkdir only when prepareOutbox is true", { timeout: 30_000 }, async () => {
  const execCommands: string[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as { name?: string; command?: string[] }) : undefined;
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && u.pathname === "/v1/apps/cac-app/machines") {
        res.end(JSON.stringify({ id: "mach_1", name: body?.name, state: "created", region: "iad", instance_id: "inst_1" }));
      } else if (req.method === "GET" && u.pathname.endsWith("/wait")) {
        res.end(JSON.stringify({ ok: true, state: "started" }));
      } else if (req.method === "POST" && u.pathname.endsWith("/exec")) {
        execCommands.push(String(body?.command?.[2] ?? ""));
        res.end(JSON.stringify({ stdout: "", stderr: "", exit_code: 0, exit_signal: 0 }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const provider = new FlyMachinesProvider({
      token: "fly-test-token",
      app: "cac-app",
      region: "iad",
      image: "debian:bookworm-slim",
      baseUrl: `http://127.0.0.1:${port}`,
    });
    const withOutbox = await provider.createSession({
      tenant_id: "tenant-a",
      session_id: "33333333-3333-4333-8333-333333333333",
      environment: "default",
      project: "p",
      prepareOutbox: true,
    });
    assert.ok(
      execCommands[0]?.includes(`mkdir -p "${withOutbox.channel.workdir}" "${sessionOutboxPath(withOutbox.channel.workdir)}"`),
    );

    execCommands.length = 0;
    const withoutOutbox = await provider.createSession({
      tenant_id: "tenant-a",
      session_id: "44444444-4444-4444-8444-444444444444",
      environment: "default",
      project: "p",
    });
    assert.equal(execCommands[0]?.includes(sessionOutboxPath(withoutOutbox.channel.workdir)), false);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
