// CAC-94: single outbox directory convention, curated environment descriptions,
// session guidance, and provider outbox directory preparation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  OUTBOX_MANIFEST_FILENAME,
  SESSION_OUTBOX_DIR,
  buildLivingDocumentGuidance,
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

/**
 * Execute a provider `mkdir -p "a" "b"` shell against a fake guest root
 * and let assertions read fake FS state (CAC-94 review: behaviour over
 * string inclusion). Absolute guest paths map under `fakeRoot`.
 */
function applyProviderMkdir(shell: string, fakeRoot: string): void {
  // Exec channels prepend their own workdir mkdir, so apply every
  // `mkdir -p "..."` segment in the shell, not just the first.
  for (const m of shell.matchAll(/mkdir -p((?:\s+"[^"]+")+)/g)) {
    for (const match of m[1].matchAll(/"([^"]+)"/g)) {
      mkdirSync(join(fakeRoot, match[1]), { recursive: true });
    }
  }
}

function fakeFsPath(fakeRoot: string, guestPath: string): string {
  return join(fakeRoot, guestPath);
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

void test("buildLivingDocumentGuidance states the CAC-101 contract once and plainly", () => {
  const guidance = buildLivingDocumentGuidance();
  assert.ok(guidance.includes("window.CACBridge"), "guidance names the host bridge");
  assert.ok(guidance.includes("CACBridge.getState"), "guidance names getState");
  assert.ok(guidance.includes("CACBridge.setState"), "guidance names setState");
  assert.ok(guidance.includes("await window.CACBridge.getState()"), "guidance shows the getState snippet");
  assert.ok(guidance.includes("await window.CACBridge.setState(state)"), "guidance shows the setState snippet");
  assert.ok(guidance.includes("ENC-1088"), "guidance names the on-device bridge provider");
  for (const forbidden of ["localStorage", "sessionStorage", "IndexedDB"]) {
    assert.ok(guidance.includes(forbidden), `guidance forbids ${forbidden}`);
  }
  assert.match(guidance, /never use/i);
  assert.ok(guidance.includes("self-contained"), "guidance requires one self-contained file");
  assert.ok(guidance.includes("inline"), "guidance requires inline CSS and JS");
  assert.ok(guidance.includes("data URIs"), "guidance allows assets as data URIs");
  assert.ok(guidance.includes("data-cac-state-schema"), "guidance names the schema block marker");
  assert.ok(guidance.includes("application/json"), "guidance names the schema script type");
  assert.ok(guidance.includes('"version":1'), "guidance example carries version 1");
  assert.ok(guidance.includes('"keys"'), "guidance example carries a keys map");
  assert.ok(guidance.includes('"type":"string"'), "guidance example carries a typed key");
  assert.ok(guidance.includes('"default"'), "guidance example carries a default value");
  for (const typeName of ["string", "number", "boolean", "array", "object"]) {
    assert.ok(guidance.includes(typeName), `guidance lists the ${typeName} type`);
  }
  assert.ok(guidance.includes("renames"), "guidance covers renames");
  assert.ok(guidance.includes("drops"), "guidance covers drops");
  assert.ok(guidance.includes("defaults"), "guidance covers defaults");
  assert.ok(guidance.includes("migrations"), "guidance names the migrations object");
  assert.ok(
    guidance.includes("under the migrations object on the same manifest entry as filename and replaces_item_id"),
    "guidance places migrations on the manifest entry",
  );
  assert.ok(guidance.includes("replaces_item_id"), "guidance keeps replaces_item_id stable");
  assert.ok(guidance.includes(OUTBOX_MANIFEST_FILENAME), "guidance interpolates the manifest filename");
  assert.ok(guidance.includes(`${SESSION_OUTBOX_DIR}/`), "guidance interpolates the outbox dir");
  assert.ok(guidance.includes("cac-validate-html"), "guidance names the in-session validator");
  assert.equal(guidance.includes(".preview.pdf"), false, "guidance omits the preview sidecar");
  assert.equal([...guidance].some((ch) => ch.codePointAt(0) === 0x2014), false, "guidance uses no em dash");
});

void test("curated environment descriptions carry the canonical outbox guidance", () => {
  assert.ok(CURATED_ENVIRONMENTS.length >= 2);
  const base = buildSessionOutboxGuidance();
  for (const env of CURATED_ENVIRONMENTS) {
    const desc = curatedDescription(env.slug);
    assert.equal(desc, env.description);
    assert.ok(desc?.includes(`${SESSION_OUTBOX_DIR}/`), `${env.slug} description references ${SESSION_OUTBOX_DIR}/`);
    assert.ok(desc?.includes(base), `${env.slug} description includes canonical guidance`);
    assert.equal(desc?.split(base).length - 1, 1, `${env.slug} description states the guidance once`);
    const living = buildLivingDocumentGuidance();
    assert.ok(desc?.includes(living), `${env.slug} description includes the living contract`);
    assert.equal(desc?.split(living).length - 1, 1, `${env.slug} description states the living contract once`);
  }
  assert.equal(curatedDescription("custom-unknown-env"), undefined);
});

void test("python-documents-data description carries the cac-render-preview convention once", () => {
  const desc = curatedDescription("python-documents-data");
  assert.ok(desc?.includes("cac-render-preview"), "description names the preview helper");
  assert.ok(desc?.includes(".preview.pdf"), "description names the preview suffix");
  assert.ok(desc?.includes(`${SESSION_OUTBOX_DIR}/`), "description ties previews to the outbox");
  assert.ok(desc?.includes("PDF preview"), "description calls it a PDF preview");
  assert.equal(desc?.includes("—"), false, "description uses no em dash");
  assert.equal(desc?.split("cac-render-preview").length - 1, 1, "preview helper appears exactly once");
  const base = buildSessionOutboxGuidance();
  assert.equal(desc?.split(base).length - 1, 1, "outbox guidance appears exactly once");
  const nodeDesc = curatedDescription("node-typescript");
  assert.equal(nodeDesc?.includes("cac-render-preview"), false, "preview guidance stays with python-documents-data");
  assert.equal(nodeDesc?.includes(".preview.pdf"), false, "node-typescript description omits the preview sidecar");
  assert.equal(desc?.includes(".preview.pdf"), true, "python description names the preview sidecar");
});

void test("consumers reference artifact-outbox.ts instead of duplicating the path literal", () => {
  const consumers = [
    "src/curated-envs.ts",
    "src/mcp.ts",
    "src/daemon.ts",
    "src/providers/local.ts",
    "src/providers/sprites.ts",
    "src/providers/fly-machines.ts",
    "src/artifact-capture.ts",
    "src/fold-cache.ts",
    "src/repo-binding.ts",
    "src/working-diff.ts",
  ];
  const hardcodedLiteral = new RegExp(`["'\`]\\/?${SESSION_OUTBOX_DIR}(?:\\/|["'\`])`);
  for (const file of consumers) {
    const text = repoFileText(file);
    assert.match(text, /artifact-outbox\.js/, `${file} imports from artifact-outbox.js`);
    assert.equal(hardcodedLiteral.test(text), false, `${file} must not hardcode ${SESSION_OUTBOX_DIR} path literal`);
  }
});

void test("MCP initialize returns base guidance and tools/list composes guidance", { timeout: 60_000 }, async () => {
  const h = await makeTestHarness({
    dataDirPrefix: "cac-outbox-mcp-init-",
    tenantId: "owner-tenant",
    tenantA: "tenant-a",
    tenantB: "tenant-b",
  });
  const mcp = new McpServer(h.daemon);
  try {
    const tenant = tenantPrincipal("tenant-a");
    const base = buildSessionOutboxGuidance();
    const init = (await mcp.handleJsonRpc(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      tenant,
    )) as { result: { instructions: string } };
    assert.equal(init.result.instructions, base);

    const toolsRes = (await mcp.handleJsonRpc(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      tenant,
    )) as { result: { tools: Array<{ name: string; description: string }> } };
    const createTool = toolsRes.result.tools.find((t) => t.name === "session.create");
    const writeTool = toolsRes.result.tools.find((t) => t.name === "session.write");
    assert.ok(createTool?.description.includes("outbox_guidance"), "session.create description names its outbox_guidance return field");
    assert.ok(createTool?.description.includes(base), "session.create description embeds the composed guidance");
    assert.ok(writeTool?.description.includes(base), "session.write description embeds the composed guidance");
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("MCP env.list/env.get show curated description for tenant and operator", { timeout: 60_000 }, async () => {
  const h = await makeTestHarness({
    dataDirPrefix: "cac-outbox-mcp-env-",
    tenantId: "owner-tenant",
    tenantA: "tenant-a",
    tenantB: "tenant-b",
  });
  const mcp = new McpServer(h.daemon);
  try {
    for (const env of CURATED_ENVIRONMENTS) {
      seedPublishedCuratedEnv(h.daemon, "owner-tenant", env.slug);
    }
    h.daemon.store.upsertEnvironment("tenant-a", "default", "local");
    const tenant = tenantPrincipal("tenant-a");
    const operator = h.owner;

    for (const viewer of [tenant, operator]) {
      const envList = parseTool(await mcp.callTool("env.list", {}, viewer)) as unknown as Array<Record<string, unknown>>;
      for (const env of CURATED_ENVIRONMENTS) {
        const listed = envList.find((e) => e.name === env.slug);
        assert.equal(listed?.description, curatedDescription(env.slug), `env.list description for ${env.slug}`);
        const detail = parseTool(await mcp.callTool("env.get", { environment: env.slug }, viewer));
        assert.equal(detail.description, curatedDescription(env.slug), `env.get description for ${env.slug}`);
        assert.ok(String(listed?.description).includes("CACBridge.getState"), `env.list shows the contract for ${env.slug}`);
        assert.ok(String(detail.description).includes("CACBridge.setState"), `env.get shows the contract for ${env.slug}`);
        assert.ok(String(detail.description).includes("data-cac-state-schema"), `env.get shows the schema marker for ${env.slug}`);
        assert.ok(String(detail.description).includes("cac-validate-html"), `env.get shows the validator for ${env.slug}`);
      }
    }

    const customEnv = parseTool(await mcp.callTool("env.get", { environment: "default" }, tenant));
    assert.equal(customEnv.description, null, "own non-curated environment keeps a null description");
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("session.create returns outbox_guidance and creates the session artifact outbox", { timeout: 60_000 }, async () => {
  const h = await makeTestHarness({
    dataDirPrefix: "cac-outbox-mcp-create-",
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
    for (const env of CURATED_ENVIRONMENTS) {
      const created = parseTool(await mcp.callTool("session.create", { environment: env.slug }, tenant));
      assert.equal(created.outbox_dir, SESSION_OUTBOX_DIR);
      assert.equal(created.outbox_guidance, curatedDescription(env.slug));
      assert.equal("guidance" in created, false, "return field is outbox_guidance, not guidance");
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
    assert.equal(defaultCreated.outbox_guidance, buildSessionOutboxGuidance());
    assert.equal(existsSync(sessionOutboxPath(String(defaultCreated.workdir))), true);
    await mcp.callTool("session.stop", { session_id: defaultCreated.session_id }, tenant);

    // Owner break-glass also receives outbox guidance on default sessions.
    const ownerCreated = parseTool(
      await mcp.callTool("session.create", { environment: "default" }, ownerBreakglassPrincipal("owner-tenant")),
    );
    assert.equal(ownerCreated.outbox_dir, SESSION_OUTBOX_DIR);
    assert.equal(ownerCreated.outbox_guidance, buildSessionOutboxGuidance());
    assert.equal(existsSync(sessionOutboxPath(String(ownerCreated.workdir))), true);
    await mcp.callTool("session.stop", { session_id: ownerCreated.session_id }, ownerBreakglassPrincipal("owner-tenant"));
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("LocalProvider creates outbox when prepareOutbox is true", async () => {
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("LocalProvider leaves workdir empty when prepareOutbox is omitted", async () => {
  const root = mkdtempSync(join(tmpdir(), "cac-outbox-local-"));
  const provider = new LocalProvider(root);
  try {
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

void test("SpritesProvider creates outbox in fake FS only when prepareOutbox is true", { timeout: 30_000 }, async () => {
  const fakeRoot = mkdtempSync(join(tmpdir(), "cac-outbox-sprites-fs-"));
  const mock = await startMockSpritesServer({
    extra: ({ req, res, url, body }) => {
      if (req.method === "POST" && url.pathname.endsWith("/exec")) {
        applyProviderMkdir(execShellFromBody(body), fakeRoot);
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
    assert.equal(
      existsSync(fakeFsPath(fakeRoot, sessionOutboxPath(withOutbox.channel.workdir))),
      true,
      "prepareOutbox creates the outbox directory in the guest FS",
    );

    rmSync(fakeRoot, { recursive: true, force: true });
    mkdirSync(fakeRoot, { recursive: true });
    const withoutOutbox = await mock.provider.createSession({
      tenant_id: "tenant-a",
      session_id: "22222222-2222-4222-8222-222222222222",
      environment: "default",
      project: "p",
    });
    assert.equal(existsSync(fakeFsPath(fakeRoot, withoutOutbox.channel.workdir)), true, "workdir still created");
    assert.equal(
      existsSync(fakeFsPath(fakeRoot, sessionOutboxPath(withoutOutbox.channel.workdir))),
      false,
      "no outbox created without prepareOutbox",
    );
  } finally {
    await mock.close();
    rmSync(fakeRoot, { recursive: true, force: true });
  }
});

void test("FlyMachinesProvider creates outbox in fake FS only when prepareOutbox is true", { timeout: 30_000 }, async () => {
  const fakeRoot = mkdtempSync(join(tmpdir(), "cac-outbox-fly-fs-"));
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
        applyProviderMkdir(String(body?.command?.[2] ?? ""), fakeRoot);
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
    assert.equal(
      existsSync(fakeFsPath(fakeRoot, sessionOutboxPath(withOutbox.channel.workdir))),
      true,
      "prepareOutbox creates the outbox directory in the guest FS",
    );

    rmSync(fakeRoot, { recursive: true, force: true });
    mkdirSync(fakeRoot, { recursive: true });
    const withoutOutbox = await provider.createSession({
      tenant_id: "tenant-a",
      session_id: "44444444-4444-4444-8444-444444444444",
      environment: "default",
      project: "p",
    });
    assert.equal(existsSync(fakeFsPath(fakeRoot, withoutOutbox.channel.workdir)), true, "workdir still created");
    assert.equal(
      existsSync(fakeFsPath(fakeRoot, sessionOutboxPath(withoutOutbox.channel.workdir))),
      false,
      "no outbox created without prepareOutbox",
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(fakeRoot, { recursive: true, force: true });
  }
});
