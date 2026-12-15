// Phase 2 read side: after a scripted session, the folded state must expose
// todos (normalized, with per-item status), the message feed, and the
// tool-call timeline purely from the event log — via the store fold, the
// session.get_state / session.list MCP tools, and intent notes appended to
// both live (via the agent outbox) and stopped (via the daemon) sessions.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal } from "../src/firebase-auth.js";
import { McpServer } from "../src/mcp.js";

function parseToolResult(result: any): any {
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(`tool failed: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

test("folded state exposes todos/messages/timeline; get_state + list tools; intent notes", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-harness-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  const mcp = new McpServer(daemon);
  const call = async (name: string, args: Record<string, unknown>) =>
    parseToolResult(await mcp.callTool(name, args));
  try {
    const created = await call("session.create", { environment: "default", project: "harness" });
    const sid: string = created.session_id;

    await call("session.set_todos", {
      session_id: sid,
      todos: [
        { text: "write the thing", status: "done" },
        { text: "test the thing", status: "in_progress" },
        "a bare string todo",
      ],
    });
    await call("session.post_message", { session_id: sid, text: "starting work" });
    const okExec = await call("session.exec", { session_id: sid, command: "echo hello" });
    assert.equal(okExec.exit_code, 0);
    const badExec = await call("session.exec", { session_id: sid, command: "exit 3" });
    assert.equal(badExec.exit_code, 3);
    await call("session.post_message", { session_id: sid, text: "one failure seen" });

    // Intent note on a LIVE session (must travel the agent's outbox so the
    // seq numbers stay contiguous).
    const liveNote = await daemon.addIntentNote(sid, "note while live", ownerBreakglassPrincipal(daemon.tenantId));
    assert.equal(liveNote.type, "intent.note_left");

    // ---- session.get_state over MCP ----
    const state = await call("session.get_state", { session_id: sid });
    assert.equal(state.status, "running");
    assert.equal(state.environment, "default");
    assert.equal(state.project, "harness");

    assert.deepEqual(state.todos, [
      { text: "write the thing", status: "done" },
      { text: "test the thing", status: "in_progress" },
      { text: "a bare string todo", status: "pending" },
    ]);
    assert.deepEqual(
      state.messages.map((m: any) => m.text),
      ["starting work", "one failure seen"],
    );

    const execCalls = state.tool_calls.filter((c: any) => c.tool === "session.exec");
    assert.equal(execCalls.length, 2, "two exec calls on the timeline");
    for (const c of execCalls) {
      assert.ok(c.started_at && c.finished_at, "timeline pair has start + finish");
      assert.equal(typeof c.duration_ms, "number", "timeline pair has duration_ms");
    }
    assert.deepEqual(
      execCalls.map((c: any) => c.exit_status).sort(),
      [0, 3],
      "timeline records exit status per call",
    );

    assert.deepEqual(
      state.intent_notes.map((n: any) => n.text),
      ["note while live"],
    );

    const events = daemon.store.getEvents("test-tenant", sid);
    events.forEach((ev, i) => assert.equal(ev.seq, i + 1, "seq contiguous even with a live note"));
    assert.equal(state.event_count, events.length);
    assert.equal(state.last_seq, events.length);
    assert.equal(state.last_activity_at, events[events.length - 1].ts);

    // ---- session.list over MCP ----
    const list = await call("session.list", {});
    assert.equal(list.length, 1);
    assert.equal(list[0].session_id, sid);
    assert.equal(list[0].status, "running");
    assert.equal(list[0].project, "harness");
    assert.equal(list[0].last_activity_at, state.last_activity_at);

    // ---- intent note on a STOPPED session (daemon publishes directly) ----
    await call("session.stop", { session_id: sid });
    const before = daemon.store.getEvents("test-tenant", sid).length;
    const note = await daemon.addIntentNote(sid, "note after stop", ownerBreakglassPrincipal(daemon.tenantId));
    assert.equal(note.seq, before + 1);
    const after = daemon.getState(sid, ownerBreakglassPrincipal(daemon.tenantId));
    assert.ok(after);
    assert.equal(after.status, "stopped");
    assert.deepEqual(
      after.intent_notes.map((n) => n.text),
      ["note while live", "note after stop"],
    );
    assert.equal(after.event_count, before + 1, "note appended exactly one event");
    assert.equal(after.last_activity_at, note.ts);

    // Unknown sessions are rejected on both surfaces.
    await assert.rejects(() => daemon.addIntentNote("no-such-session", "x", ownerBreakglassPrincipal(daemon.tenantId)), /unknown session/);
    const badState = await mcp.callTool("session.get_state", { session_id: "no-such-session" });
    assert.equal((badState as any).isError, true);
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
