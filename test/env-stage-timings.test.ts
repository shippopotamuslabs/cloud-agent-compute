// ENC-1079 acceptance: per-stage replay timings land on the
// environment record at publish (env.get) and on the session record
// at create (session.get_state), and their durations sum to the
// recorded total. Runs the real replay on the local provider.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { waitFor } from "./helpers/dashboard-harness.js";

const TOKEN = "stage-timings-token";

function rec(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("expected an object payload");
  }
  return value as Record<string, unknown>;
}

function toolText(result: Record<string, unknown>): string {
  const content = Array.isArray(result.content) ? result.content : [];
  const first: unknown = content[0];
  return first && typeof first === "object" && "text" in first && typeof first.text === "string"
    ? first.text
    : "";
}

function parseTool(result: Record<string, unknown>): Record<string, unknown> {
  const text = toolText(result);
  if (result.isError === true) throw new Error(text);
  const parsed: unknown = JSON.parse(text);
  return rec(parsed);
}

function reqStr(r: Record<string, unknown>, key: string): string {
  const v = r[key];
  if (typeof v !== "string") throw new Error(`expected string field ${key}`);
  return v;
}

function optNum(r: Record<string, unknown>, key: string): number | null {
  const v = r[key];
  return typeof v === "number" ? v : null;
}

function reqNum(r: Record<string, unknown>, key: string): number {
  const v = r[key];
  if (typeof v !== "number") throw new Error(`expected numeric field ${key}`);
  return v;
}

interface StageView {
  stage: string;
  duration_ms: number;
  exit_code: number | null;
}

function stageViews(value: unknown): StageView[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) throw new Error("expected a stage timing array");
  return value.map((item) => {
    const r = rec(item);
    return { stage: reqStr(r, "stage"), duration_ms: reqNum(r, "duration_ms"), exit_code: optNum(r, "exit_code") };
  });
}

function assertStagesSumToTotal(
  stages: StageView[] | null,
  totalMs: number | null,
  expectedNames: string[],
): StageView[] {
  assert.ok(Array.isArray(stages), "stage timings recorded");
  assert.deepEqual(
    stages.map((s) => s.stage),
    expectedNames,
  );
  assert.equal(typeof totalMs, "number");
  const sum = stages.reduce((acc, s) => acc + s.duration_ms, 0);
  assert.ok(sum <= totalMs!, `stage sum ${sum}ms must not exceed recorded total ${totalMs}ms`);
  assert.ok(
    totalMs! - sum < 3_000,
    `stage sum ${sum}ms must land within a few seconds of recorded total ${totalMs}ms`,
  );
  return stages;
}

void test("publish and session create record per-stage timings that sum to the total (ENC-1079)", { timeout: 90_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-stage-timings-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    bootstrapPollIntervalMs: 25,
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

    const publishEnv = async (environment: string, script: string): Promise<string> => {
      const setup = parseTool(await mcp.callTool("env.setup_start", { environment }));
      const setupId = reqStr(setup, "session_id");
      const set = parseTool(await mcp.callTool("env.set_script", { session_id: setupId, script }));
      await mcp.callTool("env.request_approval", { session_id: setupId });
      const approve = await fetch(`${base}/api/environments/${environment}/approve`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          script_revision: reqNum(set, "script_revision"),
          script_sha256: reqStr(set, "script_sha256"),
        }),
      });
      assert.equal(approve.status, 201);
      await approve.text();
      await mcp.callTool("env.publish", { session_id: setupId });
      return setupId;
    };

    const envGet = async (environment: string): Promise<Record<string, unknown>> =>
      parseTool(await mcp.callTool("env.get", { environment }));

    // 1. Marked script: publish records both stages on the env record.
    const stagedScript = [
      "#!/bin/bash",
      "# cac-stage: first",
      "sleep 0.3",
      "echo one > stage-one.txt",
      "# cac-stage: second",
      "sleep 0.2",
      "echo two > stage-two.txt",
    ].join("\n");
    const setupId = await publishEnv("staged-env", stagedScript);
    await waitFor("staged-env published", async () => reqStr(await envGet("staged-env"), "status") === "published", 15_000);
    const envState = await envGet("staged-env");
    const pubStages = assertStagesSumToTotal(
      stageViews(envState.published_verification_stages),
      optNum(envState, "published_verification_duration_ms"),
      ["first", "second"],
    );
    assert.ok(pubStages[0].duration_ms >= 250, "first stage covers its 300ms sleep");
    assert.ok(pubStages[1].duration_ms >= 150, "second stage covers its 200ms sleep");
    assert.deepEqual(
      pubStages.map((s) => s.exit_code),
      [0, 0],
    );
    await mcp.callTool("session.stop", { session_id: setupId });

    // 2. Session create records the same stages on the session record.
    const created = parseTool(await mcp.callTool("session.create", { environment: "staged-env", project: "p1" }));
    const createdId = reqStr(created, "session_id");
    const sessionGet = async (): Promise<Record<string, unknown>> =>
      parseTool(await mcp.callTool("session.get_state", { session_id: createdId }));
    await waitFor("session running", async () => reqStr(await sessionGet(), "status") === "running", 15_000);
    const sessionState = await sessionGet();
    assertStagesSumToTotal(stageViews(sessionState.bootstrap_stages), optNum(sessionState, "bootstrap_duration_ms"), [
      "first",
      "second",
    ]);
    await mcp.callTool("session.stop", { session_id: createdId });

    // 3. Unmarked script replays as a single "script" stage.
    const plainSetupId = await publishEnv("plain-env", "#!/bin/bash\nsleep 0.1\necho hi > hi.txt\n");
    await waitFor("plain-env published", async () => reqStr(await envGet("plain-env"), "status") === "published", 15_000);
    const plainState = await envGet("plain-env");
    assertStagesSumToTotal(
      stageViews(plainState.published_verification_stages),
      optNum(plainState, "published_verification_duration_ms"),
      ["script"],
    );
    await mcp.callTool("session.stop", { session_id: plainSetupId });

    // 4. A failing stage is attributed on the publish error record.
    const failingScript = ["#!/bin/bash", "# cac-stage: good", "true", "# cac-stage: bad", "exit 7"].join("\n");
    const failSetupId = await publishEnv("failing-env", failingScript);
    await waitFor("failing-env publish failure recorded", async () => {
      const st = await envGet("failing-env");
      return reqStr(st, "status") === "approved" && st.last_publish_error !== null;
    }, 15_000);
    const failState = await envGet("failing-env");
    const publishError = rec(failState.last_publish_error);
    assert.equal(optNum(publishError, "exit_code"), 7);
    assert.deepEqual(
      (stageViews(publishError.stages) ?? []).map((s) => [s.stage, s.exit_code]),
      [
        ["good", 0],
        ["bad", 7],
      ],
    );
    await mcp.callTool("session.stop", { session_id: failSetupId });
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

void test("a stage opening on a pipeline, subshell, or substitution records exactly one entry (ENC-1079)", { timeout: 90_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-stage-pipes-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    bootstrapPollIntervalMs: 25,
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

    const script = [
      "#!/bin/bash",
      "# cac-stage: pipe",
      "echo hello | tr a-z A-Z > shout.txt",
      "( echo sub > sub.txt )",
      "STAMP=$(echo subst)",
      'echo "$STAMP" > stamp.txt',
      "# cac-stage: after",
      "echo done > done.txt",
    ].join("\n");
    const setup = parseTool(await mcp.callTool("env.setup_start", { environment: "pipe-env" }));
    const setupId = reqStr(setup, "session_id");
    const set = parseTool(await mcp.callTool("env.set_script", { session_id: setupId, script }));
    await mcp.callTool("env.request_approval", { session_id: setupId });
    const approve = await fetch(`${base}/api/environments/pipe-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        script_revision: reqNum(set, "script_revision"),
        script_sha256: reqStr(set, "script_sha256"),
      }),
    });
    assert.equal(approve.status, 201);
    await approve.text();
    await mcp.callTool("env.publish", { session_id: setupId });
    const envGet = async (): Promise<Record<string, unknown>> =>
      parseTool(await mcp.callTool("env.get", { environment: "pipe-env" }));
    await waitFor("pipe-env published", async () => reqStr(await envGet(), "status") === "published", 15_000);
    const envState = await envGet();
    const stages = stageViews(envState.published_verification_stages) ?? [];
    assert.deepEqual(
      stages.map((s) => s.stage),
      ["pipe", "after"],
      "exactly one entry per stage even when a stage opens on a pipeline",
    );
    assert.deepEqual(
      stages.map((s) => s.exit_code),
      [0, 0],
    );
    await mcp.callTool("session.stop", { session_id: setupId });

    // The constructs themselves still ran with normal shell semantics.
    const created = parseTool(await mcp.callTool("session.create", { environment: "pipe-env", project: "p1" }));
    const createdId = reqStr(created, "session_id");
    await waitFor("pipe session running", async () => {
      const st = parseTool(await mcp.callTool("session.get_state", { session_id: createdId }));
      return reqStr(st, "status") === "running";
    }, 15_000);
    const shout = await mcp.callTool("session.read", { session_id: createdId, path: "shout.txt" });
    assert.equal(toolText(shout), "HELLO\n");
    await mcp.callTool("session.stop", { session_id: createdId });
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
