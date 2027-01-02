// Tests for Workstream 3: Clean-room verification at env.publish across
// local, mock Sprites, and mock Fly Machines providers, plus failure/timeout
// handling with zero leaked VMs and transient retry.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { sha256Hex } from "../src/store.js";
import { parseCheckpointSpriteName } from "../src/providers/sprites.js";
import { applyExecFileDelivery, execShellFromBody, ndjsonExec } from "./helpers/mock-sprites.js";

const TOKEN = "pub-verify-token";

function parseTool(result: any): any {
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}



// The one polling policy for this file: check, then sleep 25ms, until the
// deadline. Returns whether the condition held in time; callers keep
// their own timeout errors and messages.
async function pollUntil(check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

async function waitForPublishSettled(mcp: McpServer, environment: string, timeoutMs = 15_000): Promise<any> {
  const ok = await pollUntil(async () => {
    const st = parseTool(await mcp.callTool("env.get", { environment }));
    return st.status !== "publishing";
  }, timeoutMs);
  if (!ok) throw new Error(`environment ${environment} stayed in publishing past ${timeoutMs}ms`);
  return parseTool(await mcp.callTool("env.get", { environment }));
}

// The superseded-checkpoint reap lands AFTER env.published settles: the
// daemon emits env.published first, then destroys the prior source and
// emits env.checkpoint_reaped. Asserting the reap at settle time races
// that ordering, so wait on both reap conditions themselves.
async function waitForCheckpointReaped(opts: {
  daemon: Daemon;
  tenantId: string;
  liveSprites: ReadonlyMap<string, unknown>;
  spriteName: string;
  environment: string;
  checkpointRef: string;
  timeoutMs?: number;
}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const reaped = await pollUntil(
    () =>
      !opts.liveSprites.has(opts.spriteName) &&
      opts.daemon.store
        .getEnvironmentEvents(opts.tenantId)
        .some(
          (e) =>
            e.type === "env.checkpoint_reaped" &&
            e.payload.environment === opts.environment &&
            e.payload.checkpoint_ref === opts.checkpointRef,
        ),
    timeoutMs,
  );
  if (!reaped) throw new Error(`checkpoint ${opts.checkpointRef} for ${opts.environment} not reaped within ${timeoutMs}ms`);
}

test("local clean-room publish verifies in scrubbed fresh session, cleans up VM, and handles transient failure + timeout", { timeout: 60_000 }, async () => {
  process.env.CAC_VERIFY_HOST_LEAK_GUARD = "must-not-appear-in-verify";
  const dataDir = mkdtempSync(join(tmpdir(), "cac-pub-local-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    bootstrapTimeoutMs: 1_500,
    bootstrapPollIntervalMs: 50,
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

    // 1. Transient failure (nonzero exit + secret in stderr tail) leaves status approved and leaks zero VMs, then retry succeeds
    const s1 = parseTool(await mcp.callTool("env.setup_start", { environment: "retry-env" }));
    const flagFile = join(dataDir, "transient-pass-flag");
    const transientScript = [
      "#!/bin/bash",
      `if [ ! -f '${flagFile}' ]; then`,
      '  printf "fatal: ghp_%s failed\\n" "FakeStderrLeakToken0123456789abcdef" >&2',
      "  exit 17",
      "fi",
      'test "$DEBIAN_FRONTEND" = "noninteractive"',
      'test -z "${CAC_VERIFY_HOST_LEAK_GUARD:-}"',
      "echo verified > verified.txt",
    ].join("\n");
    const set1 = parseTool(await mcp.callTool("env.set_script", { session_id: s1.session_id, script: transientScript }));
    await mcp.callTool("env.request_approval", { session_id: s1.session_id });
    const app1 = await fetch(`${base}/api/environments/retry-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: set1.script_revision, script_sha256: set1.script_sha256 }),
    });
    assert.equal(app1.status, 201);
    await app1.text();

    const failPub = parseTool(await mcp.callTool("env.publish", { session_id: s1.session_id }));
    assert.equal(failPub.status, "publishing", "env.publish returns promptly in publishing state");

    const afterFail = await waitForPublishSettled(mcp, "retry-env");
    assert.equal(afterFail.status, "approved", "status returns to approved after transient failure");
    assert.equal(afterFail.version, 0, "failed verification leaves env unpublished");
    assert.ok(afterFail.last_publish_error);
    assert.match(afterFail.last_publish_error.message, /exited 17/);
    assert.equal(afterFail.last_publish_error.exit_code, 17);
    assert.equal(
      afterFail.last_publish_error.message.includes("ghp_FakeStderrLeakToken0123456789abcdef"),
      false,
      "persisted error redacts secrets",
    );

    // Only the live setup session directory exists under sessions/ (zero leaked verify dirs)
    const sessionsDir = join(dataDir, "workspaces", "tenants", "test-tenant", "sessions");
    assert.deepEqual(readdirSync(sessionsDir), [s1.session_id]);

    // Retry succeeds once transient condition clears
    const { writeFileSync } = await import("node:fs");
    writeFileSync(flagFile, "ok", "utf8");
    const okPub = parseTool(await mcp.callTool("env.publish", { session_id: s1.session_id }));
    assert.equal(okPub.target_version, 1);
    assert.equal(okPub.status, "publishing");
    assert.equal(okPub.strategy, "clean-room-replay");
    assert.equal(okPub.provider, "local");
    assert.equal(okPub.script_revision, 1);
    assert.equal(okPub.script_sha256, sha256Hex(transientScript));

    const afterOk = await waitForPublishSettled(mcp, "retry-env");
    assert.equal(afterOk.status, "published");
    assert.equal(afterOk.version, 1);
    assert.equal(afterOk.last_publish_error, null);
    assert.equal(afterOk.published_strategy, "clean-room-replay");
    assert.ok((afterOk.published_verification_duration_ms ?? -1) >= 0);
    assert.deepEqual(readdirSync(sessionsDir), [s1.session_id], "verification VM destroyed after success");
    await mcp.callTool("session.stop", { session_id: s1.session_id });
    assert.deepEqual(readdirSync(sessionsDir), []);

    // 2. Timeout failure destroys verification VM and leaves env unpublished
    const s2 = parseTool(await mcp.callTool("env.setup_start", { environment: "timeout-env" }));
    const slowScript = "#!/bin/bash\nsleep 10\n";
    const set2 = parseTool(await mcp.callTool("env.set_script", { session_id: s2.session_id, script: slowScript }));
    await mcp.callTool("env.request_approval", { session_id: s2.session_id });
    const app2 = await fetch(`${base}/api/environments/timeout-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: set2.script_revision, script_sha256: set2.script_sha256 }),
    });
    assert.equal(app2.status, 201);
    await app2.text();

    const timeoutPub = parseTool(await mcp.callTool("env.publish", { session_id: s2.session_id }));
    assert.equal(timeoutPub.status, "publishing");
    const afterTimeout = await waitForPublishSettled(mcp, "timeout-env");
    assert.equal(afterTimeout.status, "approved");
    assert.equal(afterTimeout.version, 0);
    assert.match(afterTimeout.last_publish_error?.message ?? "", /timed out/i);
    assert.deepEqual(readdirSync(sessionsDir), [s2.session_id], "timed-out verification VM destroyed");
    await mcp.callTool("session.stop", { session_id: s2.session_id });
    assert.equal(existsSync(join(dataDir, "checkpoints")), false, "no checkpoint directory used");
  } finally {
    delete process.env.CAC_VERIFY_HOST_LEAK_GUARD;
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("mock sprites and fly-machines clean-room publish verification delivers script and destroys verification VM", { timeout: 60_000 }, async () => {
  const liveSprites = new Map<string, { files: Map<string, string>; cleaned: boolean }>();
  const checkpointsBySprite = new Map<string, string[]>();
  const liveMachines = new Map<string, { files: Map<string, string>; cleaned: boolean }>();
  let failSpriteVerify = false;
  const checkpointCalls: { name: string; id: string; comment: string; version: string | undefined }[] = [];
  let checkpointFailMode: "off" | "http500" | "empty" = "off";
  let checkpointSeq = 0;

  const spriteServer: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const u = new URL(req.url!, "http://127.0.0.1");
      if (req.method === "POST" && u.pathname === "/v1/sprites") {
        const name = (JSON.parse(body) as { name: string }).name;
        liveSprites.set(name, { files: new Map(), cleaned: false });
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ name, status: "running", backend: "sprites_2" }));
      } else if (req.method === "GET" && u.pathname === "/v1/sprites") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ sprites: [...liveSprites.keys()].map((name) => ({ name })), org: null }));
      } else if (req.method === "POST" && u.pathname.endsWith("/checkpoint")) {
        const name = decodeURIComponent(u.pathname.split("/")[3]);
        const parsed = JSON.parse(body) as { id: string; comment: string };
        const isSessionCheckpoint = typeof parsed.id === "string" && parsed.id.startsWith("cac-s-");
        if (isSessionCheckpoint) {
          const list = checkpointsBySprite.get(name) ?? [];
          list.push(parsed.id);
          checkpointsBySprite.set(name, list);
          res.setHeader("Content-Type", "application/x-ndjson");
          res.end(`${JSON.stringify({ data: `ID: ${parsed.id}` })}\n`);
          return;
        }
        const versionHeader = req.headers["sprites-api-version"];
        checkpointCalls.push({
          name,
          id: parsed.id,
          comment: parsed.comment,
          version: Array.isArray(versionHeader) ? versionHeader[0] : versionHeader,
        });
        if (checkpointFailMode === "http500") {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: "checkpoint exploded" }));
        } else if (checkpointFailMode === "empty") {
          res.setHeader("Content-Type", "application/x-ndjson");
          res.end(`${JSON.stringify({ checkpoint_id: "   " })}\n`);
        } else {
          // The live provider issues its own checkpoint id, distinct
          // from the requested label (ENC-1080 follow-up).
          const providerId = `provider-issued-ckpt-${++checkpointSeq}`;
          const list = checkpointsBySprite.get(name) ?? [];
          list.push(providerId);
          checkpointsBySprite.set(name, list);
          res.setHeader("Content-Type", "application/x-ndjson");
          res.end(`${JSON.stringify({ data: `ID: ${providerId}` })}\n`);
        }
      } else if (req.method === "GET" && u.pathname.endsWith("/checkpoints")) {
        const name = decodeURIComponent(u.pathname.split("/")[3]);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ checkpoints: checkpointsBySprite.get(name) ?? [] }));
      } else if (req.method === "POST" && u.pathname.endsWith("/exec")) {
        const name = decodeURIComponent(u.pathname.split("/")[3]);
        const shell = execShellFromBody(body);
        const sprite = liveSprites.get(name);
        res.setHeader("Content-Type", "application/x-ndjson");
        if (sprite && applyExecFileDelivery(sprite.files, shell)) {
          res.end(ndjsonExec({}, 0));
        } else if (shell.includes("bash -euo pipefail") && !shell.includes("setsid")) {
          res.end(ndjsonExec({}, failSpriteVerify ? 22 : 0));
        } else if (shell.includes("setsid bash -c")) {
          res.end(ndjsonExec({ stdout: "4321\n" }, 0));
        } else if (shell.includes('echo "EXIT')) {
          res.end(ndjsonExec({ stdout: `EXIT ${failSpriteVerify ? 22 : 0}\n` }, 0));
        } else if (shell.includes("tail -c")) {
          res.end(ndjsonExec({ stdout: failSpriteVerify ? "mock sprite stderr failure\n" : "" }, 0));
        } else if (shell.includes("rm -rf --")) {
          if (sprite) sprite.cleaned = true;
          res.end(ndjsonExec({}, 0));
        } else {
          res.end(ndjsonExec({}, 0));
        }
      } else if (req.method === "DELETE" && u.pathname.startsWith("/v1/sprites/")) {
        const name = decodeURIComponent(u.pathname.split("/")[3]);
        liveSprites.delete(name);
        res.statusCode = 204;
        res.end();
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
  });

  let machineSeq = 0;
  const flyServer: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : undefined;
      const u = new URL(req.url!, "http://127.0.0.1");
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && u.pathname === "/v1/apps/cac-app/machines") {
        const id = `mach_${++machineSeq}`;
        const files = new Map<string, string>();
        for (const f of (body).config?.files ?? []) {
          files.set(f.guest_path, Buffer.from(f.raw_value, "base64").toString("utf8"));
        }
        liveMachines.set(id, { files, cleaned: false });
        res.end(JSON.stringify({ id, instance_id: `inst_${machineSeq}`, state: "created" }));
      } else if (req.method === "GET" && u.pathname === "/v1/apps/cac-app/machines") {
        res.end(JSON.stringify([...liveMachines.keys()].map((id) => ({ id, state: "started" }))));
      } else if (req.method === "GET" && u.pathname.endsWith("/wait")) {
        res.end(JSON.stringify({ ok: true, state: "started" }));
      } else if (req.method === "POST" && u.pathname.endsWith("/exec")) {
        const id = decodeURIComponent(u.pathname.split("/")[4]);
        const cmd = ((body).command ?? [])[2] ?? "";
        const mach = liveMachines.get(id);
        if (cmd.includes("setsid bash -c")) {
          res.end(JSON.stringify({ stdout: "5555\n", stderr: "", exit_code: 0 }));
        } else if (cmd.includes('echo "EXIT')) {
          res.end(JSON.stringify({ stdout: "EXIT 0\n", stderr: "", exit_code: 0 }));
        } else if (cmd.includes("rm -rf --")) {
          if (mach) mach.cleaned = true;
          res.end(JSON.stringify({ stdout: "", stderr: "", exit_code: 0 }));
        } else {
          res.end(JSON.stringify({ stdout: "", stderr: "", exit_code: 0 }));
        }
      } else if (req.method === "DELETE" && u.pathname.startsWith("/v1/apps/cac-app/machines/")) {
        const id = decodeURIComponent(u.pathname.split("/")[5]);
        liveMachines.delete(id);
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
  });

  await new Promise<void>((r) => spriteServer.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => flyServer.listen(0, "127.0.0.1", r));
  const spritePort = (spriteServer.address() as { port: number }).port;
  const flyPort = (flyServer.address() as { port: number }).port;

  const dataDir = mkdtempSync(join(tmpdir(), "cac-pub-cloud-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    localProviderEnabled: false,
    sprites: { token: "sp-tok", baseUrl: `http://127.0.0.1:${spritePort}` },
    flyMachines: { token: "fl-tok", app: "cac-app", baseUrl: `http://127.0.0.1:${flyPort}` },
    bootstrapPollIntervalMs: 25,
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

    // Sprites failure + retry success
    const spSetup = parseTool(await mcp.callTool("env.setup_start", { environment: "sp-env", provider: "sprites" }));
    const spScript = "#!/bin/bash\napt-get update\n";
    const spSet = parseTool(await mcp.callTool("env.set_script", { session_id: spSetup.session_id, script: spScript }));
    await mcp.callTool("env.request_approval", { session_id: spSetup.session_id });
    const spApp = await fetch(`${base}/api/environments/sp-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: spSet.script_revision, script_sha256: spSet.script_sha256 }),
    });
    assert.equal(spApp.status, 201);
    await spApp.text();

    failSpriteVerify = true;
    const spFail = parseTool(await mcp.callTool("env.publish", { session_id: spSetup.session_id }));
    assert.equal(spFail.status, "publishing");
    const spAfterFail = await waitForPublishSettled(mcp, "sp-env");
    assert.equal(spAfterFail.status, "approved");
    assert.ok(spAfterFail.last_publish_error);
    assert.equal(liveSprites.size, 1, "only setup sprite remains; verify sprite destroyed on failure");

    failSpriteVerify = false;
    const spOk = parseTool(await mcp.callTool("env.publish", { session_id: spSetup.session_id }));
    assert.equal(spOk.status, "publishing");
    assert.equal(spOk.target_version, 1);
    assert.equal(spOk.provider, "sprites");
    const spAfterOk = (await waitForPublishSettled(mcp, "sp-env")) as {
      status: string;
      version: number;
      published_checkpoint_ref: string | null;
      published_checkpoint_source_ref: string | null;
      published_checkpoint_sha256: string | null;
      published_checkpoint_revision: number | null;
      checkpoint_ref: string | null;
      last_checkpoint_error: unknown;
    };
    assert.equal(spAfterOk.status, "published");
    assert.equal(spAfterOk.version, 1);
    assert.equal(spAfterOk.last_checkpoint_error, null, "clean checkpointed publish carries no checkpoint error");
    // ENC-1080 (a): checkpoint captured; source retained, no verify sprite.
    const spCkptName = [...liveSprites.keys()].find((n) => parseCheckpointSpriteName(n) !== null);
    assert.ok(spCkptName, "checkpoint source sprite retained after publish");
    assert.equal(liveSprites.size, 2, "setup sprite + retained checkpoint source");
    assert.equal([...liveSprites.keys()].filter((n) => n.includes("-verify-")).length, 0, "no verify-named sprite");
    assert.equal(checkpointCalls.length, 1);
    assert.equal(checkpointCalls[0].name, spCkptName);
    assert.equal(checkpointCalls[0].id, `cac-r1-${sha256Hex(spScript)}`);
    assert.ok(checkpointCalls[0].version, "Sprites-Api-Version header sent");
    assert.equal(spAfterOk.published_checkpoint_ref, "provider-issued-ckpt-1", "provider-issued id stored, not the requested label");
    assert.equal(spAfterOk.published_checkpoint_source_ref, spCkptName);
    assert.equal(spAfterOk.published_checkpoint_sha256, sha256Hex(spScript));
    assert.equal(spAfterOk.published_checkpoint_revision, 1);
    assert.equal(spAfterOk.checkpoint_ref, "provider-issued-ckpt-1");
    await mcp.callTool("session.stop", { session_id: spSetup.session_id });
    assert.equal(liveSprites.size, 1, "only retained checkpoint source remains");

    // ENC-1080 (d): republish captures a new checkpoint and reaps the prior.
    const spSetup2 = parseTool(await mcp.callTool("env.setup_start", { environment: "sp-env", provider: "sprites" })) as {
      session_id: string;
    };
    const spScript2 = "#!/bin/bash\napt-get update && apt-get install -y jq\n";
    const spSet2 = parseTool(await mcp.callTool("env.set_script", { session_id: spSetup2.session_id, script: spScript2 })) as {
      script_revision: number;
      script_sha256: string;
    };
    await mcp.callTool("env.request_approval", { session_id: spSetup2.session_id });
    const spApp2 = await fetch(`${base}/api/environments/sp-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: spSet2.script_revision, script_sha256: spSet2.script_sha256 }),
    });
    assert.equal(spApp2.status, 201);
    await spApp2.text();
    const spOk2 = parseTool(await mcp.callTool("env.publish", { session_id: spSetup2.session_id })) as { status: string };
    assert.equal(spOk2.status, "publishing");
    const spAfterOk2 = (await waitForPublishSettled(mcp, "sp-env")) as {
      status: string;
      version: number;
      published_checkpoint_ref: string | null;
      published_checkpoint_revision: number | null;
    };
    assert.equal(spAfterOk2.status, "published");
    assert.equal(spAfterOk2.version, 2);
    assert.equal(checkpointCalls.length, 2);
    assert.equal(checkpointCalls[1].id, `cac-r2-${sha256Hex(spScript2)}`);
    // The reap lands after env.published settles; the wait throws if
    // the prior source and its checkpoint_reaped event never land.
    await waitForCheckpointReaped({
      daemon,
      tenantId: "test-tenant",
      liveSprites,
      spriteName: spCkptName,
      environment: "sp-env",
      checkpointRef: "provider-issued-ckpt-1",
    });
    assert.equal(liveSprites.size, 2, "second setup sprite + new checkpoint source");
    assert.equal([...liveSprites.keys()].filter((n) => parseCheckpointSpriteName(n) !== null).length, 1);
    assert.equal(spAfterOk2.published_checkpoint_ref, "provider-issued-ckpt-2", "stale reap leaves new fields intact");
    assert.equal(spAfterOk2.published_checkpoint_revision, 2);
    await mcp.callTool("session.stop", { session_id: spSetup2.session_id });
    assert.equal(liveSprites.size, 1);

    // ENC-1080 (b) + ENC-1093: checkpoint-create failure publishes
    // checkpoint-less, records last_checkpoint_error, source destroyed.
    checkpointFailMode = "http500";
    const fbSetup = parseTool(await mcp.callTool("env.setup_start", { environment: "sp-fail-env", provider: "sprites" })) as {
      session_id: string;
    };
    const fbScript = "#!/bin/bash\necho fail-env\n";
    const fbSet = parseTool(await mcp.callTool("env.set_script", { session_id: fbSetup.session_id, script: fbScript })) as {
      script_revision: number;
      script_sha256: string;
    };
    await mcp.callTool("env.request_approval", { session_id: fbSetup.session_id });
    const fbApp = await fetch(`${base}/api/environments/sp-fail-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: fbSet.script_revision, script_sha256: fbSet.script_sha256 }),
    });
    assert.equal(fbApp.status, 201);
    await fbApp.text();
    const fbBefore = liveSprites.size;
    const fbPub = parseTool(await mcp.callTool("env.publish", { session_id: fbSetup.session_id })) as { status: string };
    assert.equal(fbPub.status, "publishing");
    const fbAfter = (await waitForPublishSettled(mcp, "sp-fail-env")) as {
      status: string;
      version: number;
      last_publish_error: unknown;
      last_checkpoint_error: { message: string; script_revision: number | null; script_sha256: string | null } | null;
      published_checkpoint_ref: string | null;
      checkpoint_ref: string | null;
    };
    assert.equal(fbAfter.status, "published", "checkpoint failure still publishes (ENC-1093)");
    assert.equal(fbAfter.version, 1, "checkpoint failure bumps the published version");
    assert.equal(fbAfter.last_publish_error, null, "checkpoint failure is not a publish failure");
    assert.ok(fbAfter.last_checkpoint_error, "checkpoint capture failure recorded");
    assert.match(fbAfter.last_checkpoint_error.message, /checkpoint/i);
    assert.equal(fbAfter.last_checkpoint_error.script_revision, 1);
    assert.equal(fbAfter.last_checkpoint_error.script_sha256, sha256Hex(fbScript));
    assert.equal(fbAfter.published_checkpoint_ref, null, "no checkpoint ref recorded on capture failure");
    assert.equal(fbAfter.checkpoint_ref, null, "no legacy checkpoint ref recorded on capture failure");
    assert.equal(liveSprites.size, fbBefore, "verify sprite destroyed on checkpoint failure");
    assert.equal([...liveSprites.keys()].filter((n) => parseCheckpointSpriteName(n) !== null).length, 1, "no new checkpoint source retained");
    checkpointFailMode = "off";
    await mcp.callTool("session.stop", { session_id: fbSetup.session_id });

    // ENC-1093: a whitespace checkpoint id from the provider publishes
    // checkpoint-less: no checkpoint fields, error recorded, source
    // destroyed, and session.create takes the replay path.
    checkpointFailMode = "empty";
    const emSetup = parseTool(await mcp.callTool("env.setup_start", { environment: "sp-empty-env", provider: "sprites" })) as {
      session_id: string;
    };
    const emScript = "#!/bin/bash\necho empty-ckpt\n";
    const emSet = parseTool(await mcp.callTool("env.set_script", { session_id: emSetup.session_id, script: emScript })) as {
      script_revision: number;
      script_sha256: string;
    };
    await mcp.callTool("env.request_approval", { session_id: emSetup.session_id });
    const emApp = await fetch(`${base}/api/environments/sp-empty-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: emSet.script_revision, script_sha256: emSet.script_sha256 }),
    });
    assert.equal(emApp.status, 201);
    await emApp.text();
    const emBefore: number = liveSprites.size;
    const emReplaySize = emBefore + 1;
    const emPub = parseTool(await mcp.callTool("env.publish", { session_id: emSetup.session_id })) as { status: string };
    assert.equal(emPub.status, "publishing");
    const emAfter = (await waitForPublishSettled(mcp, "sp-empty-env")) as {
      status: string;
      version: number;
      last_publish_error: unknown;
      last_checkpoint_error: { message: string } | null;
      published_checkpoint_ref: string | null;
      checkpoint_ref: string | null;
    };
    assert.equal(emAfter.status, "published", "empty checkpoint id still publishes (ENC-1093)");
    assert.equal(emAfter.version, 1, "empty checkpoint id bumps the published version");
    assert.equal(emAfter.last_publish_error, null, "empty checkpoint id is not a publish failure");
    assert.ok(emAfter.last_checkpoint_error, "empty checkpoint id recorded as checkpoint error");
    assert.match(emAfter.last_checkpoint_error.message, /checkpoint/i);
    assert.equal(emAfter.published_checkpoint_ref, null, "no checkpoint ref recorded on empty id");
    assert.equal(emAfter.checkpoint_ref, null, "no legacy checkpoint ref recorded on empty id");
    assert.equal(liveSprites.size, emBefore, "verify sprite destroyed, not retained, on empty id");
    assert.equal([...liveSprites.keys()].filter((n) => parseCheckpointSpriteName(n) !== null).length, 1, "no new checkpoint source retained on empty id");
    checkpointFailMode = "off";

    // Session create replays the script (no checkpoint to fork from).
    const emRun = parseTool(await mcp.callTool("session.create", { environment: "sp-empty-env" })) as { session_id: string };
    let emReady: { status?: string } = {};
    await pollUntil(async () => {
      emReady = parseTool(await mcp.callTool("session.get_state", { session_id: emRun.session_id })) as { status?: string };
      return emReady.status !== "provisioning";
    });
    assert.equal(emReady.status, "running", "checkpoint-less publish replays on session.create");
    assert.equal(liveSprites.size, emReplaySize, "replayed session sprite is live");
    assert.ok(
      [...liveSprites.values()].some((s) => [...s.files.values()].includes(emScript)),
      "bootstrap script delivered via replay",
    );
    await mcp.callTool("session.stop", { session_id: emRun.session_id });
    // Option A (CAC-118/CAC-119): stopping a checkpointed run session parks its source sprite until 30d expiry.
    assert.equal(liveSprites.size, emBefore + 1);
    await mcp.callTool("session.stop", { session_id: emSetup.session_id });

    // ENC-1093 review: a checkpoint-less republish (capture failure)
    // publishes checkpoint-less AND reaps the superseded prior source.
    const priorCkptName = [...liveSprites.keys()].find((n) => parseCheckpointSpriteName(n) !== null);
    assert.ok(priorCkptName, "prior checkpoint source present before capture-failure republish");
    assert.equal(liveSprites.size, 2, "prior env checkpoint source + parked run session sprite remain");
    checkpointFailMode = "http500";
    const rpSetup = parseTool(await mcp.callTool("env.setup_start", { environment: "sp-env", provider: "sprites" })) as {
      session_id: string;
    };
    const rpScript = "#!/bin/bash\necho capture-fail-republish\n";
    const rpSet = parseTool(await mcp.callTool("env.set_script", { session_id: rpSetup.session_id, script: rpScript })) as {
      script_revision: number;
      script_sha256: string;
    };
    await mcp.callTool("env.request_approval", { session_id: rpSetup.session_id });
    const rpApp = await fetch(`${base}/api/environments/sp-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: rpSet.script_revision, script_sha256: rpSet.script_sha256 }),
    });
    assert.equal(rpApp.status, 201);
    await rpApp.text();
    const rpPub = parseTool(await mcp.callTool("env.publish", { session_id: rpSetup.session_id })) as { status: string };
    assert.equal(rpPub.status, "publishing");
    const rpAfter = (await waitForPublishSettled(mcp, "sp-env")) as {
      status: string;
      version: number;
      last_publish_error: unknown;
      last_checkpoint_error: { message: string } | null;
      published_checkpoint_ref: string | null;
      published_checkpoint_source_ref: string | null;
      checkpoint_ref: string | null;
    };
    assert.equal(rpAfter.status, "published", "capture-failure republish still publishes");
    assert.equal(rpAfter.version, 3, "capture-failure republish bumps the version");
    assert.equal(rpAfter.last_publish_error, null);
    assert.ok(rpAfter.last_checkpoint_error, "capture failure recorded on republish");
    assert.equal(rpAfter.published_checkpoint_ref, null, "checkpoint ref cleared on capture-failure republish");
    assert.equal(rpAfter.published_checkpoint_source_ref, null, "checkpoint source ref cleared on capture-failure republish");
    assert.equal(rpAfter.checkpoint_ref, null, "legacy checkpoint ref cleared on capture-failure republish");
    // The reap lands after env.published settles; the wait throws if
    // the prior source and its checkpoint_reaped event never land.
    await waitForCheckpointReaped({
      daemon,
      tenantId: "test-tenant",
      liveSprites,
      spriteName: priorCkptName,
      environment: "sp-env",
      checkpointRef: "provider-issued-ckpt-2",
    });
    assert.equal([...liveSprites.keys()].filter((n) => parseCheckpointSpriteName(n) !== null).length, 0, "no checkpoint source retained after capture-failure republish");
    assert.equal(liveSprites.size, 2, "republish setup sprite + parked run session sprite remain");
    checkpointFailMode = "off";
    await mcp.callTool("session.stop", { session_id: rpSetup.session_id });
    assert.equal(liveSprites.size, 1, "only parked run session sprite remains");

    // Fly Machines success (script delivered via config.files)
    const flSetup = parseTool(await mcp.callTool("env.setup_start", { environment: "fl-env", provider: "fly-machines" }));
    const flScript = "#!/bin/bash\necho fly-ok\n";
    const flSet = parseTool(await mcp.callTool("env.set_script", { session_id: flSetup.session_id, script: flScript }));
    await mcp.callTool("env.request_approval", { session_id: flSetup.session_id });
    const flApp = await fetch(`${base}/api/environments/fl-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: flSet.script_revision, script_sha256: flSet.script_sha256 }),
    });
    assert.equal(flApp.status, 201);
    await flApp.text();

    const flOk = parseTool(await mcp.callTool("env.publish", { session_id: flSetup.session_id }));
    assert.equal(flOk.status, "publishing");
    assert.equal(flOk.provider, "fly-machines");
    const flAfterOk = await waitForPublishSettled(mcp, "fl-env");
    assert.equal(flAfterOk.status, "published");
    assert.equal(flAfterOk.version, 1);
    assert.equal(liveMachines.size, 1, "only setup machine remains; verify machine destroyed");
    await mcp.callTool("session.stop", { session_id: flSetup.session_id });
    assert.equal(liveMachines.size, 0);

    // ENC-1080 (c): kill-switch off keeps the exact legacy publish path.
    const legacyDataDir = mkdtempSync(join(tmpdir(), "cac-pub-legacy-"));
    const legacyDaemon = new Daemon({
      dataDir: legacyDataDir,
      tenantId: "test-tenant",
      localProviderEnabled: false,
      spriteCheckpointEnabled: false,
      sprites: { token: "sp-tok", baseUrl: `http://127.0.0.1:${spritePort}` },
      bootstrapPollIntervalMs: 25,
    });
    legacyDaemon.start();
    const legacyMcp = new McpServer(legacyDaemon);
    let legacyDash: RunningDashboard | null = null;
    try {
      legacyDash = await startDashboard(legacyDaemon, { token: TOKEN, port: 0 });
      const legacyBase = `http://127.0.0.1:${legacyDash.port}`;
      const lgSetup = parseTool(await legacyMcp.callTool("env.setup_start", { environment: "sp-legacy-env", provider: "sprites" })) as {
        session_id: string;
      };
      const lgScript = "#!/bin/bash\necho legacy\n";
      const lgSet = parseTool(await legacyMcp.callTool("env.set_script", { session_id: lgSetup.session_id, script: lgScript })) as {
        script_revision: number;
        script_sha256: string;
      };
      await legacyMcp.callTool("env.request_approval", { session_id: lgSetup.session_id });
      const lgApp = await fetch(`${legacyBase}/api/environments/sp-legacy-env/approve`, {
        method: "POST",
        headers,
        body: JSON.stringify({ script_revision: lgSet.script_revision, script_sha256: lgSet.script_sha256 }),
      });
      assert.equal(lgApp.status, 201);
      await lgApp.text();
      const callsBefore = checkpointCalls.length;
      const spritesBefore = liveSprites.size;
      const lgPub = parseTool(await legacyMcp.callTool("env.publish", { session_id: lgSetup.session_id })) as { status: string };
      assert.equal(lgPub.status, "publishing");
      const lgAfter = (await waitForPublishSettled(legacyMcp, "sp-legacy-env")) as {
        status: string;
        version: number;
        published_checkpoint_ref: string | null;
        checkpoint_ref: string | null;
      };
      assert.equal(lgAfter.status, "published");
      assert.equal(lgAfter.version, 1);
      assert.equal(checkpointCalls.length, callsBefore, "no checkpoint call with kill-switch off");
      assert.equal(liveSprites.size, spritesBefore, "verify sprite destroyed on legacy path");
      assert.equal(lgAfter.published_checkpoint_ref, null);
      assert.equal(lgAfter.checkpoint_ref, null);
      await legacyMcp.callTool("session.stop", { session_id: lgSetup.session_id });
      assert.equal(liveSprites.size, spritesBefore - 1);
    } finally {
      if (legacyDash) await legacyDash.close();
      await legacyDaemon.shutdown();
      rmSync(legacyDataDir, { recursive: true, force: true });
    }
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    spriteServer.close();
    flyServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
