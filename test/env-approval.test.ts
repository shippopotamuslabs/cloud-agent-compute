// Tests for Workstream 1:
//  - Approval hash binding across env.script_updated, env.approval_requested, env.approved, env.published
//  - 409 Conflict race protection on stale/mismatched approve & reject
//  - Draft-after-publish isolation (published_script* vs current_script)
//  - env.publish_failed keeps status approved and surfaces last_publish_error
//  - Dashboard UI renders published vs draft distinction, last_publish_error, and sends bound hash on Approve
//  - startSetupSession ordering & provider default regression (no leaked env rows on failure)

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { sha256Hex } from "../src/store.js";

const TOKEN = "approval-test-token";

function parseTool(result: any): any {
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}

test("approval binds to script_revision and script_sha256 and rejects stale approvals with 409", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-approval-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

    const setup = parseTool(await mcp.callTool("env.setup_start", { environment: "bind-env" }));
    const sid = setup.session_id as string;

    const scriptV1 = "#!/bin/bash\necho v1\n";
    const shaV1 = sha256Hex(scriptV1);
    const set1 = parseTool(await mcp.callTool("env.set_script", { session_id: sid, script: scriptV1 }));
    assert.equal(set1.script_revision, 1);
    assert.equal(set1.script_sha256, shaV1);

    const req1 = parseTool(await mcp.callTool("env.request_approval", { session_id: sid }));
    assert.equal(req1.script_revision, 1);
    assert.equal(req1.script_sha256, shaV1);

    // Missing revision/hash in /approve -> 400
    const missingBody = await fetch(`${base}/api/environments/bind-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(missingBody.status, 400);
    await missingBody.text();

    // Tampered hash -> 409 Conflict
    const wrongHash = await fetch(`${base}/api/environments/bind-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: 1, script_sha256: "0".repeat(64) }),
    });
    assert.equal(wrongHash.status, 409);
    await wrongHash.text();

    // Race 1: agent updates script to rev 2 (now draft) before Sean clicks Approve on rev 1 -> 409
    const scriptV2 = "#!/bin/bash\necho v2\n";
    const shaV2 = sha256Hex(scriptV2);
    await mcp.callTool("env.set_script", { session_id: sid, script: scriptV2 });
    const staleWhileDraft = await fetch(`${base}/api/environments/bind-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: 1, script_sha256: shaV1 }),
    });
    assert.equal(staleWhileDraft.status, 409);
    await staleWhileDraft.text();

    // Race 2: agent re-requests approval at rev 2; stale rev 1 approve still gets 409
    const req2 = parseTool(await mcp.callTool("env.request_approval", { session_id: sid }));
    assert.equal(req2.script_revision, 2);
    assert.equal(req2.script_sha256, shaV2);

    const staleRev1 = await fetch(`${base}/api/environments/bind-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: 1, script_sha256: shaV1 }),
    });
    assert.equal(staleRev1.status, 409);
    await staleRev1.text();

    // Valid rev 2 approve succeeds
    const okApprove = await fetch(`${base}/api/environments/bind-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: 2, script_sha256: shaV2 }),
    });
    assert.equal(okApprove.status, 201);
    await okApprove.text();

    const stateApproved = parseTool(await mcp.callTool("env.get", { environment: "bind-env" }));
    assert.equal(stateApproved.status, "approved");
    assert.equal(stateApproved.approved_script_revision, 2);
    assert.equal(stateApproved.approved_script_sha256, shaV2);

    const pub = parseTool(await mcp.callTool("env.publish", { session_id: sid }));
    assert.equal(pub.status, "publishing");
    assert.equal(pub.target_version, 1);
    for (let i = 0; i < 200; i++) {
      const st = parseTool(await mcp.callTool("env.get", { environment: "bind-env" }));
      if (st.status === "published") break;
      if (st.status !== "publishing") throw new Error(`unexpected publish status: ${st.status}`);
      await new Promise((r) => setTimeout(r, 25));
    }

    // Draft-after-publish isolation: drafting rev 3 keeps published_script* on rev 2
    const scriptV3 = "#!/bin/bash\necho v3-draft\n";
    const shaV3 = sha256Hex(scriptV3);
    await mcp.callTool("env.set_script", { session_id: sid, script: scriptV3 });

    const isolated = parseTool(await mcp.callTool("env.get", { environment: "bind-env" }));
    assert.equal(isolated.status, "draft");
    assert.equal(isolated.version, 1);
    assert.equal(isolated.current_script, scriptV3);
    assert.equal(isolated.script_revision, 3);
    assert.equal(isolated.script_sha256, shaV3);
    assert.equal(isolated.published_script, scriptV2);
    assert.equal(isolated.published_script_revision, 2);
    assert.equal(isolated.published_script_sha256, shaV2);

    await mcp.callTool("session.stop", { session_id: sid });
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("env.publish_failed keeps environment approved and exposes last_publish_error in fold and dashboard", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-pubfail-fold-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

    const setup = parseTool(await mcp.callTool("env.setup_start", { environment: "err-env" }));
    const sid = setup.session_id as string;
    const script = "#!/bin/bash\necho hi\n";
    const setRes = parseTool(await mcp.callTool("env.set_script", { session_id: sid, script }));
    await mcp.callTool("env.request_approval", { session_id: sid });
    const appRes = await fetch(`${base}/api/environments/err-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: setRes.script_revision, script_sha256: setRes.script_sha256 }),
    });
    assert.equal(appRes.status, 201);
    await appRes.text();

    // Simulate a persisted env.publish_failed event on the setup session
    const agent = daemon.agentFor(sid);
    agent.emitEvent("env.publish_failed", {
      environment: "err-env",
      provider: "local",
      script_revision: setRes.script_revision,
      script_sha256: setRes.script_sha256,
      error: "apt-get update exited 100",
      exit_code: 100,
      duration_ms: 1450,
    });
    await agent.flushEvents();
    await daemon.flushEvents();

    const st = daemon.getEnvironmentState("err-env")!;
    assert.equal(st.status, "approved", "publish_failed leaves status approved for retry");
    assert.equal(st.version, 0);
    assert.equal(st.last_publish_error?.message, "apt-get update exited 100");
    assert.equal(st.last_publish_error?.exit_code, 100);
    assert.equal(st.last_publish_error?.duration_ms, 1450);

    // Dashboard HTML + client render check for published vs draft, error box, and Approve payload
    const html = await (await fetch(`${base}/`, { headers: { authorization: `Bearer ${TOKEN}` } })).text();
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch);

    const makeStubEl = (tag: string, id = "") => {
      const attrs = new Map<string, string>();
      const classes = new Set<string>();
      const listeners: Record<string, Array<() => Promise<void> | void>> = {};
      const node: any = {
        tag,
        tagName: tag.toUpperCase(),
        id,
        dataset: {},
        children: [],
        parentElement: null,
        _textContent: "",
        get textContent() { return this._textContent; },
        set textContent(v: string) { this._textContent = v; },
        set className(v: string) {
          classes.clear();
          for (const c of String(v || "").split(/\s+/).filter(Boolean)) classes.add(c);
        },
        get className() { return [...classes].join(" "); },
        classList: {
          toggle(c: string, force?: boolean) {
            if (force === undefined) classes.has(c) ? classes.delete(c) : classes.add(c);
            else if (force) classes.add(c);
            else classes.delete(c);
          },
          add(c: string) { classes.add(c); },
          contains(c: string) { return classes.has(c); },
        },
        appendChild(c: any) { if (c && typeof c === "object") c.parentElement = this; this.children.push(c); return c; },
        replaceChildren(...args: any[]) { this.children = []; for (const a of args) this.appendChild(a); },
        addEventListener(type: string, fn: () => Promise<void> | void) { (listeners[type] ||= []).push(fn); },
        listeners,
        setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
        removeAttribute(k: string) { attrs.delete(k); },
        getAttribute(k: string) { return k === "href" ? this.href ?? null : k === "datetime" ? this.dateTime : attrs.get(k) ?? null; },
        hasAttribute(k: string) { return attrs.has(k); },
      };
      return node;
    };
    const collectText = (n: any): string =>
      !n ? "" : typeof n.text === "string" ? n.text : [n.textContent || "", ...(n.children || []).map(collectText)].join(" ");
    const findButtons = (n: any): any[] =>
      !n || typeof n !== "object" ? [] : [...(n.tag === "button" ? [n] : []), ...(n.children || []).flatMap(findButtons)];

    const mainNode = makeStubEl("main", "main");
    const elementsById: Record<string, any> = {
      main: mainNode,
      live: makeStubEl("span", "live"),
      "live-text": makeStubEl("span", "live-text"),
      "nav-sessions": makeStubEl("a", "nav-sessions"),
      "nav-envs": makeStubEl("a", "nav-envs"),
      "nav-system": makeStubEl("a", "nav-system"),
    };
    const postedApprovals: Array<{ url: string; body: unknown }> = [];
    const ctx: Record<string, unknown> = {
      Intl, Date, Math, Number, String, Array, Map, Set, URL, Error, JSON,
      document: {
        title: "",
        getElementById: (id: string) => elementsById[id] || makeStubEl("div", id),
        createElement: (tag: string) => makeStubEl(tag),
        createTextNode: (text: string) => ({ text }),
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
      window: { addEventListener: () => {} },
      location: { origin: "http://localhost", pathname: "/environments", href: "http://localhost/environments" },
      history: { pushState() {} },
      fetch: (url: string, opts?: any) => {
        if (opts?.method === "POST") {
          postedApprovals.push({ url, body: JSON.parse(opts.body) });
          return Promise.resolve({ ok: false, status: 409, json: async () => ({ error: "conflict" }) });
        }
        return Promise.resolve({
          ok: true,
          json: async () => [
            {
              name: "dual-env",
              provider: "sprites",
              status: "pending_approval",
              version: 1,
              published_script: "echo v1",
              published_script_revision: 1,
              published_script_sha256: "a".repeat(64),
              current_script: "echo v2",
              script_revision: 2,
              script_sha256: "b".repeat(64),
              pending_script_revision: 2,
              pending_script_sha256: "b".repeat(64),
              last_publish_error: st.last_publish_error,
              script_history: [
                { script_revision: 1, script: "echo v1", script_sha256: "a".repeat(64), ts: "2026-12-06T01:00:00Z", published_as_version: 1 },
                { script_revision: 2, script: "echo v2", script_sha256: "b".repeat(64), ts: "2026-12-06T02:00:00Z", published_as_version: null },
              ],
              created_at: "2026-12-06T01:00:00Z",
              updated_at: "2026-12-06T02:00:00Z",
            },
          ],
        });
      },
      EventSource: class { onopen() {} onerror() {} onmessage() {} },
      setInterval: () => 0,
      setTimeout: () => 0,
      encodeURIComponent,
      decodeURIComponent,
    };
    vm.runInNewContext(scriptMatch[1], ctx);
    for (let i = 0; i < 10; i++) await Promise.resolve();

    const rendered = collectText(mainNode);
    assert.ok(rendered.includes("Published script (v1"), "renders published script label");
    assert.ok(rendered.includes("Pending approval script"), "renders pending draft script label");
    assert.ok(rendered.includes("apt-get update exited 100"), "renders last_publish_error");

    const approveBtn = findButtons(mainNode).find((b) => b.textContent === "Approve");
    assert.ok(approveBtn);
    await approveBtn.listeners.click[0]();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.equal(postedApprovals.length, 1);
    assert.deepEqual(postedApprovals[0].body, {
      script_revision: 2,
      script_sha256: "b".repeat(64),
    });

    await mcp.callTool("session.stop", { session_id: sid });
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("startSetupSession validates provider before writing any environment row and defaults cleanly", { timeout: 30_000 }, async () => {
  // 1. Local disabled, no cloud provider -> fails and writes NO environment row
  const dir1 = mkdtempSync(join(tmpdir(), "cac-setup-order-1-"));
  const d1 = new Daemon({ dataDir: dir1, tenantId: "t", localProviderEnabled: false });
  d1.start();
  try {
    await assert.rejects(() => d1.startSetupSession({ environment: "orphan-env" }), /no compute provider is available/);
    assert.equal(d1.store.getEnvironment("t", "orphan-env"), null, "no row written when no provider available");

    await assert.rejects(() => d1.startSetupSession({ environment: "orphan-explicit", provider: "sprites" }), /unavailable/);
    assert.equal(d1.store.getEnvironment("t", "orphan-explicit"), null, "no row written for unavailable explicit provider");

    await assert.rejects(() => d1.startSetupSession({ environment: "orphan-unknown", provider: "bogus" }), /unknown provider/);
    assert.equal(d1.store.getEnvironment("t", "orphan-unknown"), null, "no row written for unknown provider");
  } finally {
    await d1.shutdown();
    rmSync(dir1, { recursive: true, force: true });
  }

  // 2. Local disabled + ONLY sprites available -> defaults to sprites; if createSession fails, still no row
  let failCreate = true;
  const server: Server = createServer((req, res) => {
    const u = new URL(req.url!, "http://127.0.0.1");
    if (req.method === "POST" && u.pathname === "/v1/sprites") {
      if (failCreate) {
        res.statusCode = 500;
        res.end("boom");
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ name: "mock-sprite" }));
    } else if (req.method === "POST" && u.pathname.endsWith("/exec")) {
      res.setHeader("Content-Type", "application/octet-stream");
      res.end(Buffer.from([0x03, 0]));
    } else if (req.method === "DELETE") {
      res.statusCode = 204;
      res.end();
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const dir2 = mkdtempSync(join(tmpdir(), "cac-setup-order-2-"));
  const d2 = new Daemon({
    dataDir: dir2,
    tenantId: "t",
    localProviderEnabled: false,
    sprites: { token: "tok", baseUrl: `http://127.0.0.1:${port}` },
  });
  d2.start();
  try {
    await assert.rejects(() => d2.startSetupSession({ environment: "sprite-env" }), /HTTP 500/);
    assert.equal(d2.store.getEnvironment("t", "sprite-env"), null, "no row written when provider.createSession fails");

    failCreate = false;
    const ok = await d2.startSetupSession({ environment: "sprite-env" });
    assert.equal(ok.provider, "sprites");
    assert.equal(d2.store.getEnvironment("t", "sprite-env")?.provider, "sprites");
    await d2.stopSession(ok.session_id);
  } finally {
    await d2.shutdown();
    server.close();
    rmSync(dir2, { recursive: true, force: true });
  }

  // 3. Local disabled + multiple cloud providers available -> requires explicit provider, leaves no row
  const dir3 = mkdtempSync(join(tmpdir(), "cac-setup-order-3-"));
  const d3 = new Daemon({
    dataDir: dir3,
    tenantId: "t",
    localProviderEnabled: false,
    sprites: { token: "tok", baseUrl: `http://127.0.0.1:${port}` },
    flyMachines: { token: "flytok", app: "app", baseUrl: `http://127.0.0.1:${port}` },
  });
  d3.start();
  try {
    await assert.rejects(() => d3.startSetupSession({ environment: "ambiguous-env" }), /multiple providers are available/);
    assert.equal(d3.store.getEnvironment("t", "ambiguous-env"), null, "no row written when provider is ambiguous");
  } finally {
    await d3.shutdown();
    rmSync(dir3, { recursive: true, force: true });
  }
});
