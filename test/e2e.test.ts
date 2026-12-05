// End-to-end test: spawn the real daemon as a subprocess, drive it over the
// MCP stdio protocol (initialize / tools/list / tools/call), then open the
// event store directly and assert the persisted events and the folded
// session state are correct.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { EventStore } from "../src/store.js";

const here = dirname(fileURLToPath(import.meta.url));
const daemonEntry = join(here, "..", "src", "index.js");

class McpClient {
  private child: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  constructor(env: Record<string, string>) {
    this.child = spawn(process.execPath, [daemonEntry], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = createInterface({ input: this.child.stdout!, crlfDelay: Infinity });
    rl.on("line", (line) => {
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<any> {
    const result = await this.request("tools/call", { name, arguments: args });
    const text = result.content?.[0]?.text ?? "";
    if (result.isError) throw new Error(`tool ${name} failed: ${text}`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async close(): Promise<void> {
    this.child.stdin!.end();
    await new Promise<void>((resolve) => {
      this.child.once("exit", () => resolve());
      setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 5_000).unref();
    });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("e2e: session lifecycle over MCP, events persisted, folded state correct", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-e2e-"));
  const client = new McpClient({ CAC_DATA_DIR: dataDir, CAC_TENANT_ID: "test-tenant" });
  try {
    const init = await client.request("initialize", { protocolVersion: "2024-11-05" });
    assert.equal(init.serverInfo.name, "cloud-agent-compute");

    const { tools } = await client.request("tools/list");
    const names = tools.map((t: any) => t.name);
    for (const expected of [
      "session.create",
      "session.exec",
      "session.read",
      "session.write",
      "session.edit",
      "session.process_list",
      "session.process_log",
      "session.process_kill",
      "session.set_todos",
      "session.post_message",
      "session.stop",
    ]) {
      assert.ok(names.includes(expected), `tools/list missing ${expected}`);
    }

    const created = await client.callTool("session.create", { environment: "default", project: "e2e" });
    const sid: string = created.session_id;
    assert.ok(sid, "session_id returned");
    assert.equal(created.provider, "local");

    await client.callTool("session.write", { session_id: sid, path: "hello.txt", content: "hello cac\n" });
    const readBack = await client.callTool("session.read", { session_id: sid, path: "hello.txt" });
    assert.equal(readBack, "hello cac\n");

    const execRes = await client.callTool("session.exec", { session_id: sid, command: "cat hello.txt && echo $((6*7))" });
    assert.equal(execRes.exit_code, 0);
    assert.match(execRes.stdout, /hello cac/);
    assert.match(execRes.stdout, /42/);

    await client.callTool("session.edit", { session_id: sid, path: "hello.txt", old_text: "cac", new_text: "cloud" });
    const edited = await client.callTool("session.read", { session_id: sid, path: "hello.txt" });
    assert.equal(edited, "hello cloud\n");

    await client.callTool("session.set_todos", {
      session_id: sid,
      todos: [
        { text: "write file", status: "done" },
        { text: "run it", status: "pending" },
      ],
    });
    await client.callTool("session.post_message", { session_id: sid, text: "e2e is running" });

    // Background process lifecycle: start, observe running, read log, kill.
    const bg = await client.callTool("session.exec", {
      session_id: sid,
      command: "echo bg-started; sleep 30",
      background: true,
    });
    assert.ok(bg.process_id, "background process_id returned");
    let list = await client.callTool("session.process_list", { session_id: sid });
    assert.equal(list.length, 1);
    assert.equal(list[0].running, true);
    const log = await client.callTool("session.process_log", { session_id: sid, process_id: bg.process_id });
    assert.match(log, /bg-started/);
    await client.callTool("session.process_kill", { session_id: sid, process_id: bg.process_id });
    let running = true;
    for (let i = 0; i < 30 && running; i++) {
      list = await client.callTool("session.process_list", { session_id: sid });
      running = list[0].running;
      if (running) await sleep(100);
    }
    assert.equal(running, false, "process should report not-running after kill");

    await client.callTool("session.stop", { session_id: sid });
  } finally {
    await client.close();
  }

  // ---- verify the persisted record and the fold ----
  const store = new EventStore(join(dataDir, "events.db"));
  try {
    const sessions = store.listSessions("test-tenant");
    assert.equal(sessions.length, 1);
    const sid = sessions[0];
    const events = store.getEvents("test-tenant", sid);
    assert.ok(events.length >= 15, `expected many events, got ${events.length}`);
    events.forEach((ev, i) => assert.equal(ev.seq, i + 1, "seq is contiguous from 1"));
    assert.equal(events[0].type, "session.created");

    const types = events.map((e) => e.type);
    for (const t of ["todos.updated", "message.posted", "process.started", "process.exited", "tool_call.started", "tool_call.finished"]) {
      assert.ok(types.includes(t as any), `event log missing ${t}`);
    }

    const state = store.foldSessionState("test-tenant", sid);
    assert.ok(state);
    assert.equal(state.tenant_id, "test-tenant");
    assert.equal(state.status, "stopped");
    assert.equal(state.environment, "default");
    assert.equal(state.project, "e2e");
    assert.equal(state.provider, "local");
    assert.equal(state.todos.length, 2);
    assert.deepEqual(state.messages.map((m) => m.text), ["e2e is running"]);

    const finishedTools = state.tool_calls.filter((c) => c.finished_at !== undefined);
    assert.ok(finishedTools.length >= 6, `expected >=6 finished tool calls, got ${finishedTools.length}`);
    for (const c of finishedTools) {
      assert.equal(typeof c.duration_ms, "number", `tool call ${c.tool} has duration_ms`);
    }
    const toolNames = state.tool_calls.map((c) => c.tool);
    for (const t of ["session.exec", "session.write", "session.read", "session.edit"]) {
      assert.ok(toolNames.includes(t), `folded tool calls missing ${t}`);
    }
    assert.equal(state.processes.length, 1);
    assert.notEqual(state.processes[0].exit_code, undefined, "background process exit recorded in fold");
    assert.equal(state.event_count, events.length);
    assert.equal(state.last_seq, events.length);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
