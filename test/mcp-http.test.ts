// MCP over Streamable HTTP (step 3): the connector-facing transport.
//  - POST /mcp requires the MCP bearer credential (401 without / wrong)
//  - the dashboard password does NOT authenticate /mcp, and the MCP
//    credential does NOT unlock the dashboard (separate domains)
//  - initialize negotiates the client's protocol version
//  - notifications are answered 202 with no body
//  - tools/list and tools/call dispatch through the same McpServer the
//    stdio transport uses, end to end (create -> exec -> stop)

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";

const DASH = "test-dashboard-password";
const MCP = "test-mcp-credential";

test("mcp http: auth domains, initialize, notification 202, tools round-trip", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-mcp-http-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, {
      token: DASH,
      port: 0,
      mcp: { server: new McpServer(daemon), token: MCP },
    });
    const base = `http://127.0.0.1:${dash.port}`;
    const rpc = (body: unknown, credential?: string) =>
      fetch(base + "/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        },
        body: JSON.stringify(body),
      });

    // ---- credential domains stay separate ----
    const noAuth = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(noAuth.status, 401);
    await noAuth.text();
    const dashOnMcp = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, DASH);
    assert.equal(dashOnMcp.status, 401, "dashboard password must not drive MCP");
    await dashOnMcp.text();
    const mcpOnDash = await fetch(base + "/api/sessions", { headers: { authorization: `Bearer ${MCP}` } });
    assert.equal(mcpOnDash.status, 401, "MCP credential must not unlock the dashboard");
    await mcpOnDash.text();

    // ---- initialize negotiates the requested protocol ----
    const init = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      },
      MCP,
    );
    assert.equal(init.status, 200);
    const initBody = (await init.json()) as { id: number; result: { protocolVersion: string; serverInfo: { name: string } } };
    assert.equal(initBody.id, 1);
    assert.equal(initBody.result.protocolVersion, "2025-03-26");
    assert.equal(initBody.result.serverInfo.name, "cloud-agent-compute");

    // ---- notification: 202, empty body ----
    const note = await rpc({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }, MCP);
    assert.equal(note.status, 202);
    assert.equal(await note.text(), "");

    // ---- tools/list carries the session surface ----
    const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, MCP);
    assert.equal(list.status, 200);
    const listBody = (await list.json()) as { result: { tools: { name: string }[] } };
    const names = listBody.result.tools.map((t) => t.name);
    assert.ok(names.includes("session.create") && names.includes("session.exec") && names.includes("env.list"));

    // ---- tools/call end to end on the local provider ----
    const call = async (id: number, name: string, args: Record<string, unknown>) => {
      const r = await rpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, MCP);
      assert.equal(r.status, 200, `${name} http 200`);
      const b = (await r.json()) as { result: { content: { text: string }[]; isError?: boolean } };
      assert.ok(!b.result.isError, `${name} not an error: ${b.result.content?.[0]?.text}`);
      return JSON.parse(b.result.content[0].text) as Record<string, unknown>;
    };
    const created = await call(3, "session.create", { environment: "default", project: "http-proof" });
    const sid = String(created.session_id);
    assert.ok(sid.length > 0);
    const execd = await call(4, "session.exec", { session_id: sid, command: "echo over-http" });
    assert.equal(execd.exit_code, 0);
    assert.match(String(execd.stdout), /over-http/);
    await call(5, "session.set_todos", { session_id: sid, todos: [{ text: "prove http transport", status: "done" }] });
    const state = await call(6, "session.get_state", { session_id: sid });
    assert.equal(state.project, "http-proof");
    await call(7, "session.stop", { session_id: sid });

    // ---- non-POST and bad bodies ----
    const get = await fetch(base + "/mcp", { headers: { authorization: `Bearer ${MCP}` } });
    assert.equal(get.status, 405);
    await get.text();
    const bad = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${MCP}` },
      body: "not json",
    });
    const badBody = (await bad.json()) as { error: { code: number } };
    assert.equal(badBody.error.code, -32700);
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
