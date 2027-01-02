import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalExecChannel, runWithStdinViaTempFile, type ExecChannel } from "../src/channel.js";
import { LocalBroker } from "../src/broker.js";
import { Outbox } from "../src/outbox.js";
import { SESSION_BINARY_MAX_BYTES, SessionAgent, SessionPayloadError } from "../src/agent.js";
import { McpServer } from "../src/mcp.js";
import { tenantPrincipal } from "../src/principal.js";
import { TENANT_A, startRig } from "./helpers/artifact-harness.js";

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function docxShapedBytes(length: number): Buffer {
  const bytes = Buffer.alloc(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + 7) % 256;
  bytes.set([0x50, 0x4b, 0x03, 0x04], 0);
  return bytes;
}

interface AgentRig {
  dir: string;
  broker: LocalBroker;
  agent: SessionAgent;
  close: () => Promise<void>;
}

function startAgentRig(): AgentRig {
  const dir = mkdtempSync(join(tmpdir(), "cac-binary-"));
  const broker = new LocalBroker(join(dir, "broker.db"));
  const outbox = new Outbox(broker, "t1", "s-binary");
  const local = new LocalExecChannel(dir);
  const channel: ExecChannel = {
    workdir: dir,
    run: (command, opts) =>
      runWithStdinViaTempFile(
        (cmd, chunkOpts) => local.run(cmd, { timeout_ms: chunkOpts?.timeout_ms, signal: chunkOpts?.signal }),
        command,
        opts,
      ),
  };
  const agent = new SessionAgent(channel, outbox, "s-binary");
  return {
    dir,
    broker,
    agent,
    close: async () => {
      await agent.close();
      broker.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function assertPayloadError(err: unknown): boolean {
  assert.ok(err instanceof SessionPayloadError, `expected SessionPayloadError, got ${String(err)}`);
  const message = err.message;
  assert.match(message, /cannot be carried whole/);
  assert.ok(message.includes(`${SESSION_BINARY_MAX_BYTES} bytes`), `message names the limit: ${message}`);
  assert.match(message, /session\.exec/, "message names the working alternative");
  return true;
}

void test("binary write and base64 read-back round-trip a docx-shaped payload with matching SHA-256", async () => {
  const rig = startAgentRig();
  try {
    const original = docxShapedBytes(16_384);
    await rig.agent.write("report.docx", original.toString("base64"), { content_encoding: "base64" });

    assert.deepEqual(readFileSync(join(rig.dir, "report.docx")), original, "bytes on disk match the supplied bytes");

    const readBack = Buffer.from(await rig.agent.read("report.docx", { content_encoding: "base64" }), "base64");
    assert.equal(sha256Hex(readBack), sha256Hex(original), "SHA-256 of the read-back matches the written bytes");
    assert.deepEqual(readBack, original);
  } finally {
    await rig.close();
  }
});

void test("binary payload at the old failure size round-trips whole", { timeout: 120_000 }, async () => {
  // 140,000 bytes: the payload size CAC-113 (PR #182) chunked delivery
  // was built for ("document-body ".repeat(10_000) in
  // test/channel-stdin.test.ts). Pre-chunking, the whole payload rode
  // as one exec argv element and the provider rejected it.
  const rig = startAgentRig();
  try {
    const original = docxShapedBytes(140_000);
    await rig.agent.write("big.docx", original.toString("base64"), { content_encoding: "base64" });

    const readBack = Buffer.from(await rig.agent.read("big.docx", { content_encoding: "base64" }), "base64");
    assert.equal(readBack.length, original.length);
    assert.equal(sha256Hex(readBack), sha256Hex(original), "SHA-256 matches at the old failure size");
  } finally {
    await rig.close();
  }
});

void test("text write and read without an encoding stay unchanged", async () => {
  const rig = startAgentRig();
  try {
    const text = "plain text deliverable\nsecond line\n";
    await rig.agent.write("notes.txt", text);
    assert.equal(await rig.agent.read("notes.txt"), text);
    assert.equal(readFileSync(join(rig.dir, "notes.txt"), "utf8"), text);
  } finally {
    await rig.close();
  }
});

void test("invalid base64 fails with the one typed payload error and writes nothing", async () => {
  const rig = startAgentRig();
  try {
    for (const bad of ["not!base64", "ABC", "AB=CDEFG", "QUJD RA=="]) {
      await assert.rejects(
        rig.agent.write("bad.bin", bad, { content_encoding: "base64" }),
        assertPayloadError,
        `rejects: ${bad}`,
      );
    }
    assert.equal(existsSync(join(rig.dir, "bad.bin")), false, "no file lands for a rejected payload");
  } finally {
    await rig.close();
  }
});

void test("unsupported content_encoding fails with the same typed payload error", async () => {
  const rig = startAgentRig();
  try {
    await rig.agent.write("notes.txt", "text\n");
    await assert.rejects(
      rig.agent.write("notes.txt", "aGVsbG8=", { content_encoding: "hex" }),
      assertPayloadError,
    );
    await assert.rejects(rig.agent.read("notes.txt", { content_encoding: "hex" }), assertPayloadError);
    assert.equal(await rig.agent.read("notes.txt"), "text\n", "the text path still reads after the refusals");
  } finally {
    await rig.close();
  }
});

void test("oversize binary write and read-back fail with the same typed payload error", async () => {
  const rig = startAgentRig();
  try {
    const oversize = docxShapedBytes(SESSION_BINARY_MAX_BYTES + 1);
    await assert.rejects(
      rig.agent.write("oversize.bin", oversize.toString("base64"), { content_encoding: "base64" }),
      (err: unknown) => {
        assertPayloadError(err);
        assert.match((err as Error).message, /decoded payload is/);
        return true;
      },
    );
    assert.equal(existsSync(join(rig.dir, "oversize.bin")), false);

    writeFileSync(join(rig.dir, "planted.bin"), oversize);
    await assert.rejects(rig.agent.read("planted.bin", { content_encoding: "base64" }), (err: unknown) => {
      assertPayloadError(err);
      assert.match((err as Error).message, /read-back limit/);
      return true;
    });
  } finally {
    await rig.close();
  }
});

void test("binary read rejects truncated-mid-group base64 stdout with the typed payload error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-binary-read-"));
  const broker = new LocalBroker(join(dir, "broker.db"));
  const outbox = new Outbox(broker, "t1", "s-binary-read-strict");
  const channel: ExecChannel = {
    workdir: dir,
    run: () => Promise.resolve({ stdout: "QUJDRA\n", stderr: "", exit_code: 0 }),
  };
  const agent = new SessionAgent(channel, outbox, "s-binary-read-strict");
  try {
    await assert.rejects(agent.read("report.docx", { content_encoding: "base64" }), assertPayloadError);
  } finally {
    await agent.close();
    broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("tools/list exposes content_encoding on session.write and session.read schemas", async () => {
  const rig = await startRig();
  try {
    const mcp = new McpServer(rig.daemon);
    const listed = (await mcp.handleJsonRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    })) as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> } };
    for (const toolName of ["session.write", "session.read"]) {
      const tool = listed.result.tools.find((t) => t.name === toolName);
      assert.ok(tool, `tools/list carries ${toolName}`);
      assert.ok(tool.inputSchema.properties.content_encoding, `${toolName} schema carries content_encoding`);
    }
  } finally {
    await rig.close();
    rmSync(rig.dataDir, { recursive: true, force: true });
  }
});

void test("MCP binary write and read round-trip whole bytes with content_encoding base64", { timeout: 120_000 }, async () => {
  const rig = await startRig();
  try {
    const principal = tenantPrincipal(TENANT_A);
    const created = await rig.daemon.createSession({ environment: "default", principal });
    const mcp = new McpServer(rig.daemon);
    const original = docxShapedBytes(8_192);
    const written = await mcp.callTool(
      "session.write",
      { session_id: created.session_id, path: "deliverable.docx", content: original.toString("base64"), content_encoding: "base64" },
      principal,
    );
    assert.notEqual(written.isError, true, JSON.stringify(written));

    const read = await mcp.callTool(
      "session.read",
      { session_id: created.session_id, path: "deliverable.docx", content_encoding: "base64" },
      principal,
    );
    assert.notEqual(read.isError, true, JSON.stringify(read));
    const encoded = (read.content as Array<{ text: string }>)[0].text;
    assert.equal(sha256Hex(Buffer.from(encoded, "base64")), sha256Hex(original));
  } finally {
    await rig.close();
    rmSync(rig.dataDir, { recursive: true, force: true });
  }
});

void test("MCP binary write rejects invalid base64 with the typed payload error", async () => {
  const rig = await startRig();
  try {
    const principal = tenantPrincipal(TENANT_A);
    const created = await rig.daemon.createSession({ environment: "default", principal });
    const mcp = new McpServer(rig.daemon);
    const rejected = await mcp.callTool(
      "session.write",
      { session_id: created.session_id, path: "deliverable.docx", content: "%%%", content_encoding: "base64" },
      principal,
    );
    assert.equal(rejected.isError, true);
    assert.match((rejected.content as Array<{ text: string }>)[0].text, /cannot be carried whole/);
  } finally {
    await rig.close();
    rmSync(rig.dataDir, { recursive: true, force: true });
  }
});
