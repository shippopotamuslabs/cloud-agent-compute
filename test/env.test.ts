// Phase 3 setup flow, end to end over MCP + the dashboard:
//  (a) a run session cannot call the setup tools (enforced by session kind)
//  (b) env.publish is refused before approval and succeeds after a
//      DASHBOARD approval (Tensor cannot approve its own setup)
//  (c) a run session created from a published environment sees the
//      checkpoint's files (and not the setup session's .cac-runtime)
//  (d) session.create against a draft/pending environment fails
//  (e) dashboard approve/reject endpoints append exactly one event each
//      and require the token
//  plus: the reject path returns the environment to draft, script history
//  is versioned, and env.* events reach the dashboard SSE stream.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";

const TOKEN = "test-dashboard-token";

function parseToolResult(result: any): any {
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(`tool failed: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

test("phase 3: setup sessions, dashboard approval gate, publish, checkpoint restore", { timeout: 90_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-env-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  const mcp = new McpServer(daemon);
  const call = async (name: string, args: Record<string, unknown>) =>
    parseToolResult(await mcp.callTool(name, args));
  const callErr = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const r: any = await mcp.callTool(name, args);
    assert.equal(r.isError, true, `${name} should fail`);
    return String(r.content?.[0]?.text ?? "");
  };
  const envEvents = (name: string, type: string) =>
    daemon.store
      .getEnvironmentEvents("test-tenant")
      .filter((e) => e.payload.environment === name && e.type === type);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const authed = { authorization: `Bearer ${TOKEN}` };

    // ---- (a) a run session cannot call the setup tools ----
    const run = await call("session.create", { environment: "default", project: "plain-run" });
    for (const [tool, extra] of [
      ["env.set_script", { script: "#!/bin/sh\ntrue\n" }],
      ["env.request_approval", {}],
      ["env.publish", {}],
    ] as const) {
      const msg = await callErr(tool, { session_id: run.session_id, ...extra });
      assert.match(msg, /setup session/, `${tool} from a run session is refused by kind`);
    }
    await call("session.stop", { session_id: run.session_id });

    // ---- setup session for a new environment ----
    const setup = await call("env.setup_start", { environment: "test-env" });
    const setupSid: string = setup.session_id;
    const setupState = await call("session.get_state", { session_id: setupSid });
    assert.equal(setupState.kind, "setup", "setup session carries kind=setup");
    assert.equal(setupState.environment, "test-env");

    // Write an untracked file in the setup workspace to prove it does NOT
    // leak into published run sessions (clean-room script replay only).
    await call("session.write", { session_id: setupSid, path: "setup-only-untracked.txt", content: "untracked\n" });

    // Script revisions are versioned.
    const rev1 = await call("env.set_script", { session_id: setupSid, script: "#!/bin/sh\n# v1: placeholder\n" });
    assert.equal(rev1.script_revision, 1);
    const v2Script = [
      "#!/bin/bash",
      "printf 'installed\\n' > tool-marker.txt",
      "mkdir -p bin",
      "printf '#!/bin/sh\\necho fake-tool\\n' > bin/faketool",
      "chmod +x bin/faketool",
      "",
    ].join("\n");
    const rev2 = await call("env.set_script", { session_id: setupSid, script: v2Script });
    assert.equal(rev2.script_revision, 2);

    // ---- (d) session.create against a draft environment fails ----
    const draftMsg = await callErr("session.create", { environment: "test-env" });
    assert.match(draftMsg, /not published/);

    // ---- (b, part 1) publish is refused before approval ----
    const pubMsg = await callErr("env.publish", { session_id: setupSid });
    assert.match(pubMsg, /not approved/);

    // Request approval: pending, with the current (rev 2) script attached.
    const req = await call("env.request_approval", { session_id: setupSid });
    assert.equal(req.status, "pending_approval");
    const pending = await call("env.get", { environment: "test-env" });
    assert.equal(pending.status, "pending_approval");
    assert.equal(pending.current_script, v2Script);
    assert.equal(pending.script_history.length, 2);
    assert.equal(envEvents("test-env", "env.approval_requested").length, 1);
    assert.equal(
      envEvents("test-env", "env.approval_requested")[0].payload.script,
      v2Script,
      "approval request carries the current script",
    );

    // ---- (d) session.create against a pending environment also fails ----
    const pendMsg = await callErr("session.create", { environment: "test-env" });
    assert.match(pendMsg, /not published/);

    // ---- (e) dashboard approval: token required, exactly one event ----
    const envListNoTok = await fetch(`${base}/api/environments`);
    assert.equal(envListNoTok.status, 401);
    await envListNoTok.text();

    const approveNoTok = await fetch(`${base}/api/environments/test-env/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ script_revision: req.script_revision, script_sha256: req.script_sha256 }),
    });
    assert.equal(approveNoTok.status, 401);
    await approveNoTok.text();
    assert.equal(envEvents("test-env", "env.approved").length, 0, "unauthorized approve appended nothing");

    const approveRes = await fetch(`${base}/api/environments/test-env/approve`, {
      method: "POST",
      headers: { ...authed, "content-type": "application/json" },
      body: JSON.stringify({ script_revision: req.script_revision, script_sha256: req.script_sha256 }),
    });
    assert.equal(approveRes.status, 201);
    const approveBody = (await approveRes.json()) as any;
    assert.equal(approveBody.type, "env.approved");
    assert.equal(approveBody.script_revision, req.script_revision);
    assert.equal(approveBody.script_sha256, req.script_sha256);
    assert.equal(envEvents("test-env", "env.approved").length, 1, "approve appended exactly one event");
    assert.equal(envEvents("test-env", "env.approval_requested")[0].payload.script_sha256, req.script_sha256);
    assert.equal(envEvents("test-env", "env.approved")[0].payload.script_sha256, req.script_sha256);

    // A second decision while not pending is refused and appends nothing.
    const rejectLate = await fetch(`${base}/api/environments/test-env/reject`, { method: "POST", headers: authed });
    assert.equal(rejectLate.status, 400);
    await rejectLate.text();
    assert.equal(envEvents("test-env", "env.rejected").length, 0, "late reject appended nothing");

    const approved = await call("env.get", { environment: "test-env" });
    assert.equal(approved.status, "approved");

    // ---- (b, part 2) publish starts asynchronously and finishes via clean-room verification ----
    const pub = await call("env.publish", { session_id: setupSid });
    assert.equal(pub.target_version, 1);
    assert.equal(pub.status, "publishing");
    assert.equal(pub.strategy, "clean-room-replay");
    assert.equal(pub.script_revision, 2);
    assert.equal(pub.script_sha256, req.script_sha256);
    let published: any = null;
    for (let i = 0; i < 200; i++) {
      published = await call("env.get", { environment: "test-env" });
      if (published.status !== "publishing") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(published.status, "published");
    assert.equal(published.version, 1);
    assert.equal(typeof published.published_verification_duration_ms, "number");
    assert.equal(published.published_script, v2Script);
    assert.equal(published.published_script_sha256, req.script_sha256);
    assert.equal(published.script_history[0].published_as_version, null, "rev 1 was never published");
    assert.equal(published.script_history[1].published_as_version, 1, "rev 2 published as v1");

    // Stop the setup session: its workspace is destroyed, published script survives in event log.
    await call("session.stop", { session_id: setupSid });

    // ---- (c) a run session from the published environment replays the exact script ----
    const consumer = await call("session.create", { environment: "test-env", project: "consumer" });
    assert.equal(consumer.status, "provisioning");
    for (let i = 0; i < 100; i++) {
      const st = await call("session.get_state", { session_id: consumer.session_id });
      if (st.status === "running") break;
      if (st.status === "failed") throw new Error(`consumer replay failed: ${st.failure?.error}`);
      await new Promise((r) => setTimeout(r, 30));
    }
    const marker = await call("session.read", { session_id: consumer.session_id, path: "tool-marker.txt" });
    assert.equal(marker, "installed\n");
    const toolOut = await call("session.exec", { session_id: consumer.session_id, command: "./bin/faketool" });
    assert.equal(toolOut.exit_code, 0);
    assert.match(toolOut.stdout, /fake-tool/);
    const leakCheck = await call("session.exec", {
      session_id: consumer.session_id,
      command: "test ! -e setup-only-untracked.txt",
    });
    assert.equal(leakCheck.exit_code, 0, "untracked setup workspace files never leak into run sessions");
    await call("session.stop", { session_id: consumer.session_id });

    // ---- reject path: back to draft, publish refused, env events reach SSE ----
    const setup2 = await call("env.setup_start", { environment: "reject-env" });
    await call("env.set_script", { session_id: setup2.session_id, script: "#!/bin/sh\n# will be rejected\n" });
    await call("env.request_approval", { session_id: setup2.session_id });

    const sseController = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, { headers: authed, signal: sseController.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = "";
    const readUntil = (async () => {
      while (!sseText.includes("env.script_updated")) {
        const { done, value } = await reader.read();
        if (done) break;
        sseText += decoder.decode(value, { stream: true });
      }
    })();

    const rejectRes = await fetch(`${base}/api/environments/reject-env/reject`, { method: "POST", headers: authed });
    assert.equal(rejectRes.status, 201);
    assert.equal(((await rejectRes.json()) as any).type, "env.rejected");
    assert.equal(envEvents("reject-env", "env.rejected").length, 1, "reject appended exactly one event");
    const rejected = await call("env.get", { environment: "reject-env" });
    assert.equal(rejected.status, "draft", "rejection returns the environment to draft");
    const rejPubMsg = await callErr("env.publish", { session_id: setup2.session_id });
    assert.match(rejPubMsg, /not approved/);

    // A fresh script edit on the rejected env flows through the same
    // pipeline and is pushed to the dashboard's SSE stream.
    await call("env.set_script", { session_id: setup2.session_id, script: "#!/bin/sh\n# revised after rejection\n" });
    await Promise.race([
      readUntil,
      new Promise((_, reject) => setTimeout(() => reject(new Error("SSE frame for env event not received")), 5_000)),
    ]);
    assert.match(sseText, /env\.script_updated/);
    sseController.abort();
    await call("session.stop", { session_id: setup2.session_id });

    // ---- env.list reflects both environments ----
    const list = await call("env.list", {});
    const byName = new Map<string, any>(list.map((e: any) => [e.name, e] as [string, any]));
    assert.equal(byName.get("test-env")?.status, "published");
    assert.equal(byName.get("test-env")?.version, 1);
    assert.equal(byName.get("reject-env")?.status, "draft");

    // Unknown environment handling on both surfaces.
    const noEnv = await mcp.callTool("env.get", { environment: "nope-env" });
    assert.equal((noEnv as any).isError, true);
    const noEnvDash = await fetch(`${base}/api/environments/nope-env`, { headers: authed });
    assert.equal(noEnvDash.status, 404);
    await noEnvDash.text();
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
