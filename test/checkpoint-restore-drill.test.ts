// Unit tests for the CAC-118 Sprites 2 checkpoint restore drill against a
// local mock server covering both GO and NO_GO_SOURCE_DELETE_REMOVES_CHECKPOINTS.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  formatRestoreDrillMarkdown,
  runRestoreDrill,
} from "../src/checkpoint-restore-drill.js";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function sendNdjson(res: ServerResponse, events: Record<string, unknown>[]): void {
  res.writeHead(200, { "Content-Type": "application/x-ndjson" });
  res.end(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

function execEvents(stdout: string, exitStatus = 0): Record<string, unknown>[] {
  return [
    { type: "exec_status", status: "started" },
    ...(stdout
      ? [{ type: "stdout", data: Buffer.from(stdout, "utf8").toString("base64"), encoding: "base64" }]
      : []),
    { type: "exec", exit_status: exitStatus },
  ];
}

async function startDrillMock(opts: {
  deleteRemovesCheckpoints: boolean;
  coldDeleteNeedsWake: boolean;
  malformedCheckpointCreate?: boolean;
  failSourceDelete?: boolean;
  transientForkFailure?: boolean;
  controlForkFails?: boolean;
  failRestoredDelete?: boolean;
}): Promise<{ server: Server; baseUrl: string; liveSprites: Set<string> }> {
  const liveSprites = new Set<string>();
  const checkpoints = new Map<string, Set<string>>();
  const awake = new Set<string>();
  const deletedSprites = new Set<string>();

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      const bodyText = await readBody(req);
      const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};

      if (req.method === "GET" && path === "/v1/sprites") {
        sendJson(res, 200, {
          sprites: [...liveSprites].map((name) => ({ name, backend: "sprites_2" })),
          org: { plan: "free", sprite_limit: 3 },
        });
        return;
      }

      if (req.method === "POST" && path === "/v1/sprites") {
        const name = String(body.name);
        liveSprites.add(name);
        checkpoints.set(name, new Set());
        awake.add(name);
        sendJson(res, 201, { name, backend: "sprites_2" });
        return;
      }

      const spriteMatch = path.match(/^\/v1\/sprites\/([^/]+)$/);
      if (spriteMatch) {
        const name = decodeURIComponent(spriteMatch[1]);
        if (req.method === "GET") {
          if (!liveSprites.has(name)) {
            sendJson(res, 404, { error: "not_found" });
            return;
          }
          sendJson(res, 200, { name, backend: "sprites_2", status: awake.has(name) ? "running" : "cold" });
          return;
        }
        if (req.method === "DELETE") {
          if (opts.failSourceDelete && name.startsWith("cac-drill-src-")) {
            sendJson(res, 500, { error: "delete_failed" });
            return;
          }
          if (opts.failRestoredDelete && name.startsWith("cac-drill-restored")) {
            sendJson(res, 500, { error: "delete_failed" });
            return;
          }
          deletedSprites.add(name);
          liveSprites.delete(name);
          awake.delete(name);
          if (opts.deleteRemovesCheckpoints) checkpoints.delete(name);
          res.writeHead(204);
          res.end();
          return;
        }
      }

      const cpCreate = path.match(/^\/v1\/sprites\/([^/]+)\/checkpoint$/);
      if (req.method === "POST" && cpCreate) {
        const name = decodeURIComponent(cpCreate[1]);
        if (opts.malformedCheckpointCreate) {
          res.writeHead(200, { "Content-Type": "application/x-ndjson" });
          res.end("this is not ndjson {{{\n");
          return;
        }
        const id = typeof body.id === "string" ? body.id : "ckpt-1";
        const set = checkpoints.get(name) ?? new Set();
        set.add(id);
        checkpoints.set(name, set);
        if (opts.coldDeleteNeedsWake && id === "cac-drill-ckpt-cold") {
          awake.delete(name);
        }
        sendNdjson(res, [{ type: "info", data: `ID: ${id}` }]);
        return;
      }

      const cpList = path.match(/^\/v1\/sprites\/([^/]+)\/checkpoints$/);
      if (req.method === "GET" && cpList) {
        const name = decodeURIComponent(cpList[1]);
        const set = checkpoints.get(name);
        if (!set) {
          sendJson(res, 404, { error: "sprite_not_found" });
          return;
        }
        sendJson(
          res,
          200,
          [...set].map((id) => ({
            id,
            comment: "mock",
            create_time: "2027-01-02T00:00:00.000Z",
            is_auto: false,
          })),
        );
        return;
      }

      const cpDel = path.match(/^\/v1\/sprites\/([^/]+)\/checkpoints\/([^/]+)$/);
      if (req.method === "DELETE" && cpDel) {
        const name = decodeURIComponent(cpDel[1]);
        const id = decodeURIComponent(cpDel[2]);
        if (opts.coldDeleteNeedsWake && !awake.has(name)) {
          sendJson(res, 409, { code: "vm_not_running", error: "sprite must be running to delete checkpoint" });
          return;
        }
        checkpoints.get(name)?.delete(id);
        res.writeHead(204);
        res.end();
        return;
      }

      const forkMatch = path.match(/^\/v1\/sprites\/([^/]+)\/fork$/);
      if (req.method === "POST" && forkMatch) {
        const name = decodeURIComponent(forkMatch[1]);
        const id = String(body.id);
        const target = String(body.new_sprite_name);
        if (opts.transientForkFailure && deletedSprites.has(name)) {
          sendJson(res, 500, { error: "internal_error", message: "transient fork failure" });
          return;
        }
        if (opts.controlForkFails && target.startsWith("cac-drill-ctrl-fork")) {
          sendJson(res, 500, { error: "internal_error", message: "control fork failure" });
          return;
        }
        if (!checkpoints.get(name)?.has(id)) {
          if (opts.deleteRemovesCheckpoints && deletedSprites.has(name)) {
            sendJson(res, 409, { code: "sprite_deleted", error: "sprite_deleted: source sprite was deleted" });
            return;
          }
          sendJson(res, 404, { error: "checkpoint_not_found" });
          return;
        }
        liveSprites.add(target);
        awake.add(target);
        sendNdjson(res, [{ type: "fork", sprite_name: target }]);
        return;
      }

      const execMatch = path.match(/^\/v1\/sprites\/([^/]+)\/exec$/);
      if (req.method === "POST" && execMatch) {
        const name = decodeURIComponent(execMatch[1]);
        awake.add(name);
        assert.equal(body.output_encoding, "base64", "exec must use output_encoding: base64");
        const argv = Array.isArray(body.argv) ? body.argv.map(String) : [];
        const cmd = argv[argv.length - 1] ?? "";
        if (cmd.includes("SETUP_OK") || cmd.includes("DIRTY=PASS")) {
          assert.ok(
            cmd.includes("$HOME/cac-workspace/drill-repo"),
            "drill must target $HOME/cac-workspace/drill-repo",
          );
        }
        if (cmd.includes("DIRTY=PASS")) {
          sendNdjson(res, execEvents("DIRTY=PASS\nUNPUSHED=PASS\nUNTRACKED=PASS\n", 0));
          return;
        }
        sendNdjson(res, execEvents("SETUP_OK\n", 0));
        return;
      }

      sendJson(res, 404, { error: `unexpected ${req.method} ${path}` });
    })().catch((err) => {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return { server, baseUrl: `http://127.0.0.1:${addr.port}`, liveSprites };
}

void test("runRestoreDrill: GO when checkpoints survive source sprite delete", async () => {
  const mock = await startDrillMock({ deleteRemovesCheckpoints: false, coldDeleteNeedsWake: false });
  try {
    const report = await runRestoreDrill({
      token: "fake-sprites-token",
      baseUrl: mock.baseUrl,
      skipColdWait: true,
    });
    assert.equal(report.verdict, "GO");
    assert.equal(report.checkpoint_survived_source_delete, true);
    assert.equal(report.post_delete_filesystem?.all_survived, true);
    assert.equal(report.cold_delete_probe.tested, true);
    assert.equal(report.cold_delete_probe.initial_status, 204);
    assert.equal(report.cold_delete_probe.required_wake, false);
    assert.equal(report.cold_delete_probe.source_status, 200);
    assert.equal(report.preflight.existing_sprite_count, 0);
    assert.equal(mock.liveSprites.size, 0, "all throwaway sprites cleaned up");

    const md = formatRestoreDrillMarkdown(report);
    assert.match(md, /Verdict: GO/);
    assert.match(md, /source_status=200/);
    assert.equal(md.includes("- **"), false, "report header uses plain lines");
  } finally {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
  }
});

void test("runRestoreDrill: NO_GO when source delete removes checkpoints and cold-delete requires wake", async () => {
  const mock = await startDrillMock({ deleteRemovesCheckpoints: true, coldDeleteNeedsWake: true });
  try {
    const report = await runRestoreDrill({
      token: "fake-sprites-token",
      baseUrl: mock.baseUrl,
      skipColdWait: true,
    });
    assert.equal(report.verdict, "NO_GO_SOURCE_DELETE_REMOVES_CHECKPOINTS");
    assert.equal(report.checkpoint_survived_source_delete, false);
    assert.equal(report.post_delete_filesystem, null);
    assert.equal(report.live_source_control_filesystem?.all_survived, true);
    assert.equal(report.cold_delete_probe.tested, true);
    assert.equal(report.cold_delete_probe.initial_status, 409);
    assert.equal(report.cold_delete_probe.required_wake, true);
    assert.equal(report.cold_delete_probe.after_wake_status, 204);
    assert.equal(mock.liveSprites.size, 0, "all throwaway sprites cleaned up");

    const md = formatRestoreDrillMarkdown(report);
    assert.match(md, /NO_GO_SOURCE_DELETE_REMOVES_CHECKPOINTS/);
    assert.match(md, /fork\.after_delete/);
    assert.match(md, /sprite_deleted/);
    assert.match(md, /404/);
    assert.equal(md.includes("- **"), false, "report header uses plain lines");
  } finally {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
  }
});

void test("runRestoreDrill: malformed checkpoint response yields an ERROR report instead of throwing", async () => {
  const mock = await startDrillMock({
    deleteRemovesCheckpoints: false,
    coldDeleteNeedsWake: false,
    malformedCheckpointCreate: true,
  });
  try {
    const report = await runRestoreDrill({
      token: "fake-sprites-token",
      baseUrl: mock.baseUrl,
      skipColdWait: true,
    });
    assert.equal(report.verdict, "ERROR");
    assert.equal(typeof report.error, "string");
    assert.ok((report.error ?? "").length > 0);
    assert.equal(mock.liveSprites.size, 0, "finally cleanup still runs after the parse failure");
    const md = formatRestoreDrillMarkdown(report);
    assert.match(md, /Verdict: ERROR/);
    assert.match(md, /Error:/);
  } finally {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
  }
});

void test("runRestoreDrill: transient post-delete fork failure is ERROR, not NO_GO", async () => {
  const mock = await startDrillMock({
    deleteRemovesCheckpoints: true,
    coldDeleteNeedsWake: false,
    transientForkFailure: true,
  });
  try {
    const report = await runRestoreDrill({
      token: "fake-sprites-token",
      baseUrl: mock.baseUrl,
      skipColdWait: true,
    });
    assert.equal(report.verdict, "ERROR");
    assert.equal(report.checkpoint_survived_source_delete, false);
    assert.equal(report.live_source_control_filesystem?.all_survived, true);
    assert.equal(mock.liveSprites.size, 0, "all throwaway sprites cleaned up");
  } finally {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
  }
});

void test("runRestoreDrill: NO_GO downgrades to ERROR when the live-source control fails", async () => {
  const mock = await startDrillMock({
    deleteRemovesCheckpoints: true,
    coldDeleteNeedsWake: false,
    controlForkFails: true,
  });
  try {
    const report = await runRestoreDrill({
      token: "fake-sprites-token",
      baseUrl: mock.baseUrl,
      skipColdWait: true,
    });
    assert.equal(report.verdict, "ERROR");
    assert.match(report.error ?? "", /control/);
    assert.equal(mock.liveSprites.size, 0, "all throwaway sprites cleaned up");
  } finally {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
  }
});

void test("runRestoreDrill: cleanup claims a sprite only when its delete succeeds", async () => {
  const mock = await startDrillMock({
    deleteRemovesCheckpoints: false,
    coldDeleteNeedsWake: false,
    failRestoredDelete: true,
  });
  try {
    const report = await runRestoreDrill({
      token: "fake-sprites-token",
      baseUrl: mock.baseUrl,
      skipColdWait: true,
    });
    assert.equal(report.verdict, "GO");
    assert.deepEqual(report.cleaned_up_sprites, []);
    assert.equal(mock.liveSprites.size, 1, "the undeleted restored sprite stays live");
  } finally {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
  }
});

void test("runRestoreDrill: failed source delete stays in the cleanup set for the finally retry", async () => {
  const mock = await startDrillMock({
    deleteRemovesCheckpoints: false,
    coldDeleteNeedsWake: false,
    failSourceDelete: true,
  });
  try {
    const report = await runRestoreDrill({
      token: "fake-sprites-token",
      baseUrl: mock.baseUrl,
      skipColdWait: true,
    });
    assert.equal(report.verdict, "GO");
    assert.equal(report.cleaned_up_sprites.includes(report.source_sprite), false);
    assert.equal(mock.liveSprites.has(report.source_sprite), true, "source sprite kept for cleanup retry");
    assert.equal(mock.liveSprites.size, 1);
  } finally {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
  }
});

void test("runRestoreDrill: transport failure yields an ERROR report with a status-0 log entry", async () => {
  const mock = await startDrillMock({ deleteRemovesCheckpoints: false, coldDeleteNeedsWake: false });
  const baseUrl = mock.baseUrl;
  await new Promise<void>((resolve) => mock.server.close(() => resolve()));
  const report = await runRestoreDrill({
    token: "fake-sprites-token",
    baseUrl,
    skipColdWait: true,
  });
  assert.equal(report.verdict, "ERROR");
  assert.equal(typeof report.error, "string");
  assert.equal(report.http_log.length > 0, true);
  assert.equal(report.http_log[0].status, 0);
  assert.equal(report.http_log[0].ok, false);
});
