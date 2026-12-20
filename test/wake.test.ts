// Phase 4 wake loop:
//  (a) completing a session produces exactly one wake record, and
//      redelivering the triggering event produces no second record;
//  (b) entering waiting and leaving an intent note each produce one wake
//      record with the right condition (and the fold exposes the waiting
//      question; clear_waiting resumes explicitly and does not wake);
//  (c) ordinary tool calls, todos, messages, and heartbeats produce zero
//      wake records;
//  (d) the hook CLI in --once mode prints the pending records and marks
//      them delivered; a second run prints nothing;
//  (e) the DLQ data is exposed by the dashboard API and requires the token.
//  Plus: session.fail wakes, and a background process exiting nonzero in a
//  live session wakes exactly once (a clean exit does not).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal } from "../src/principal.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import type { SessionEvent } from "../src/types.js";

const execFileAsync = promisify(execFile);
const TOKEN = "test-dashboard-token";
const HOOK_CLI = fileURLToPath(new URL("../src/hook-cli.js", import.meta.url));

function parseToolResult(result: any): any {
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(`tool failed: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function makeDaemon(dataDir: string): { daemon: Daemon; call: (n: string, a: Record<string, unknown>) => Promise<any> } {
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  const mcp = new McpServer(daemon);
  const call = async (name: string, args: Record<string, unknown>) =>
    parseToolResult(await mcp.callTool(name, args));
  return { daemon, call };
}

test("wake: waiting/note/complete each wake exactly once; ordinary events never wake; redelivery dedupes", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-wake-"));
  const { daemon, call } = makeDaemon(dataDir);
  try {
    const created = await call("session.create", { environment: "default", project: "wake-proj" });
    const sid: string = created.session_id;
    const wakes = () => daemon.store.listWakeRecords("test-tenant");

    // ---- (c) ordinary activity produces zero wake records ----
    await call("session.exec", { session_id: sid, command: "echo working" });
    await call("session.set_todos", { session_id: sid, todos: [{ text: "t", status: "in_progress" }] });
    await call("session.post_message", { session_id: sid, text: "narrating" });
    const agent = await daemon.agentFor(sid, ownerBreakglassPrincipal(daemon.tenantId));
    agent.emitEvent("session.heartbeat", {});
    await agent.flushEvents();
    await daemon.flushEvents();
    assert.equal(wakes().length, 0, "tool calls / todos / messages / heartbeats never wake");

    // ---- (b) waiting: fold exposes the question, one wake record ----
    const waitingRes = await call("session.set_waiting", {
      session_id: sid,
      question: "Deploy the share-page fix to prod?",
    });
    assert.equal(waitingRes.type, "session.waiting");
    let state = await call("session.get_state", { session_id: sid });
    assert.equal(state.status, "waiting");
    assert.equal(state.waiting.question, "Deploy the share-page fix to prod?");
    const waitingEvent = daemon.store.getEvents("test-tenant", sid).find((e) => e.type === "session.waiting")!;
    assert.equal(state.waiting.since, waitingEvent.ts, "waiting.since is the event timestamp");
    assert.equal(wakes().length, 1);
    assert.equal(wakes()[0].condition, "session.waiting");
    assert.equal(wakes()[0].event_seq, waitingEvent.seq);
    assert.equal(wakes()[0].detail.question, "Deploy the share-page fix to prod?");
    assert.equal(wakes()[0].delivered, false);

    // ---- clear_waiting: explicit resume, no wake ----
    await call("session.clear_waiting", { session_id: sid });
    state = await call("session.get_state", { session_id: sid });
    assert.equal(state.status, "running");
    assert.equal(state.waiting, null);
    assert.equal(wakes().length, 1, "resuming does not wake");

    // ---- (b) intent note: one wake record ----
    await daemon.addIntentNote(sid, "heads up: freeze at 5pm", ownerBreakglassPrincipal(daemon.tenantId));
    assert.equal(wakes().length, 2);
    assert.equal(wakes()[1].condition, "intent.note_left");
    assert.equal(wakes()[1].detail.text, "heads up: freeze at 5pm");

    // ---- (a) complete: exactly one wake record; outcome survives stop ----
    await call("session.complete", { session_id: sid, summary: "all checks green" });
    state = await call("session.get_state", { session_id: sid });
    assert.equal(state.status, "done");
    assert.equal(state.completion.summary, "all checks green");
    assert.equal(wakes().length, 3);
    assert.equal(wakes()[2].condition, "session.completed");
    assert.equal(wakes()[2].detail.summary, "all checks green");

    await call("session.stop", { session_id: sid });
    state = await call("session.get_state", { session_id: sid });
    assert.equal(state.status, "done", "teardown stop does not erase the completion outcome");
    assert.equal(wakes().length, 3, "stopping a completed session does not wake again");

    // ---- (a) redelivery of the triggering event: no second record ----
    const completedEvent = daemon.store.getEvents("test-tenant", sid).find((e) => e.type === "session.completed")!;
    const eventCount = daemon.store.countEvents("test-tenant", sid);
    await daemon.broker.publish(completedEvent); // same tenant/session/seq, delivered again
    await daemon.pump.drain();
    assert.equal(daemon.store.countEvents("test-tenant", sid), eventCount, "redelivery folds as a duplicate");
    assert.equal(wakes().length, 3, "redelivery produced no second wake record");
    // ...and the store-level dedupe itself refuses a hand-built duplicate:
    assert.equal(
      daemon.store.insertWakeRecord({
        tenant_id: "test-tenant",
        session_id: sid,
        condition: "session.completed",
        event_seq: completedEvent.seq,
        detail: {},
        created_at: completedEvent.ts,
      }),
      false,
      "insertWakeRecord dedupes on (tenant, session, seq)",
    );
    assert.equal(wakes().length, 3);
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("wake: session.fail wakes; nonzero background exit wakes once; clean exit does not", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-wake-fail-"));
  const { daemon, call } = makeDaemon(dataDir);
  try {
    const created = await call("session.create", { environment: "default", project: "wake-fail" });
    const sid: string = created.session_id;
    const agent = await daemon.agentFor(sid, ownerBreakglassPrincipal(daemon.tenantId));
    const wakes = () => daemon.store.listWakeRecords("test-tenant");

    const waitForExit = async (processId: string): Promise<void> => {
      for (let i = 0; i < 50; i++) {
        await agent.processList();
        await daemon.flushEvents();
        const st = daemon.getState(sid, ownerBreakglassPrincipal(daemon.tenantId))!;
        if (st.processes.find((p) => p.process_id === processId)?.exited_at) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`process ${processId} never recorded an exit`);
    };

    // Background process dies with exit 7 -> exactly one process.failed wake.
    const bg = await agent.exec("exit 7", { background: true });
    await daemon.flushEvents();
    await waitForExit(bg.process_id!);
    assert.equal(wakes().length, 1);
    assert.equal(wakes()[0].condition, "process.failed");
    assert.equal(wakes()[0].detail.exit_code, 7);
    assert.equal(wakes()[0].detail.process_id, bg.process_id);

    // Clean background exit -> no wake.
    const ok = await agent.exec("true", { background: true });
    await daemon.flushEvents();
    await waitForExit(ok.process_id!);
    assert.equal(wakes().length, 1, "exit 0 does not wake");

    // Explicit failure marker -> session.failed wake + folded failure.
    await call("session.fail", { session_id: sid, error: "boom: it broke" });
    const state = await call("session.get_state", { session_id: sid });
    assert.equal(state.status, "failed");
    assert.equal(state.failure.error, "boom: it broke");
    assert.equal(wakes().length, 2);
    assert.equal(wakes()[1].condition, "session.failed");
    assert.equal(wakes()[1].detail.error, "boom: it broke");
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("hook feed + CLI --once delivers exactly once; DLQ exposed by /api/system behind the token", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-hook-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const created = await daemon.createSession({ principal: ownerBreakglassPrincipal(daemon.tenantId), environment: "default", project: "hook-proj" });
    const sid = created.session_id;
    await daemon.setWaiting(sid, "Ship it?", ownerBreakglassPrincipal(daemon.tenantId));
    await daemon.addIntentNote(sid, "note for the hook", ownerBreakglassPrincipal(daemon.tenantId));

    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const authed = { authorization: `Bearer ${TOKEN}` };

    // ---- wake feed requires the token ----
    const noTok = await fetch(`${base}/api/wake`);
    assert.equal(noTok.status, 401);
    await noTok.text();

    const feed = (await (await fetch(`${base}/api/wake`, { headers: authed })).json()) as any[];
    assert.equal(feed.length, 2);
    assert.deepEqual(
      feed.map((r) => r.condition),
      ["session.waiting", "intent.note_left"],
    );
    assert.equal(feed[0].detail.question, "Ship it?");

    // delivered-marking an unknown id -> 404; without token -> 401
    const unknown = await fetch(`${base}/api/wake/99999/delivered`, { method: "POST", headers: authed });
    assert.equal(unknown.status, 404);
    await unknown.text();
    const markNoTok = await fetch(`${base}/api/wake/${feed[0].id}/delivered`, { method: "POST" });
    assert.equal(markNoTok.status, 401);
    await markNoTok.text();

    // ---- (e) DLQ: poison an event, then read it back via /api/system ----
    const poison: SessionEvent = {
      tenant_id: "test-tenant",
      session_id: sid,
      seq: 999001,
      type: "bogus.type" as SessionEvent["type"],
      ts: new Date().toISOString(),
      payload: { junk: true },
    };
    await daemon.broker.publish(poison);
    await daemon.pump.drain();
    assert.equal((await daemon.broker.listDlq("test-tenant")).length, 1);

    const sysNoTok = await fetch(`${base}/api/system`);
    assert.equal(sysNoTok.status, 401, "/api/system requires the token");
    await sysNoTok.text();
    const sys = (await (await fetch(`${base}/api/system`, { headers: authed })).json());
    assert.equal(sys.dlq_count, 1);
    assert.equal(sys.dlq[0].session_id, sid);
    assert.equal(sys.dlq[0].seq, 999001);
    assert.equal(sys.dlq[0].attempts, 3);
    assert.match(sys.dlq[0].last_error, /unknown event type/);

    // ---- (d) hook CLI --once: prints pending records, marks delivered ----
    const runCli = async (): Promise<string> => {
      const { stdout } = await execFileAsync(process.execPath, [HOOK_CLI, "--once"], {
        env: { ...process.env, CAC_DASHBOARD_URL: base, CAC_DASHBOARD_TOKEN: TOKEN },
      });
      return stdout;
    };
    const out1 = await runCli();
    const lines = out1.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lines.length, 2, "CLI printed both pending wake records");
    assert.deepEqual(
      lines.map((r: any) => r.condition),
      ["session.waiting", "intent.note_left"],
    );
    assert.equal(lines[0].detail.question, "Ship it?");

    const feedAfter = (await (await fetch(`${base}/api/wake`, { headers: authed })).json()) as any[];
    assert.equal(feedAfter.length, 0, "CLI marked the records delivered");

    const out2 = await runCli();
    assert.equal(out2.trim(), "", "second CLI run prints nothing");
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
