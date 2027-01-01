import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalExecChannel,
  runWithStdinViaTempFile,
  STDIN_CHUNK_CHARS,
  type ExecChannel,
  type ExecFn,
} from "../src/channel.js";
import type { ExecResult } from "../src/types.js";
import { SpritesExecChannel } from "../src/providers/sprites.js";
import { FlyMachinesExecChannel } from "../src/providers/fly-machines.js";

const okResult: ExecResult = { stdout: "", stderr: "", exit_code: 0 };

function quotedChunk(command: string): string {
  const m = command.match(/printf '%s' '([^']*)'/);
  assert.ok(m, `expected a printf chunk in: ${command.slice(0, 80)}`);
  return m[1];
}

function capturingApi(commands: string[]): { exec: (id: string, command: string) => Promise<ExecResult> } {
  return {
    exec: (_id: string, command: string): Promise<ExecResult> => {
      commands.push(command);
      return Promise.resolve(okResult);
    },
  };
}

const providers: Array<{ name: string; make: (api: unknown) => ExecChannel }> = [
  {
    name: "sprites",
    make: (api) => new SpritesExecChannel("spr_test", api as never),
  },
  {
    name: "fly",
    make: (api) => new FlyMachinesExecChannel("mach_123", api as never),
  },
];

for (const provider of providers) {
  void test(`${provider.name} channel chunks large stdin with bounded argv`, async () => {
    const commands: string[] = [];
    const channel = provider.make(capturingApi(commands));
    const input = "document-body ".repeat(10_000);

    const res = await channel.run("cat", { input });

    assert.equal(res.exit_code, 0);
    assert.ok(commands.length > 3, `expected chunked delivery plus cleanup, got ${commands.length} call(s)`);
    for (const command of commands) {
      assert.ok(command.length < STDIN_CHUNK_CHARS + 512, `argv too large: ${command.length} chars`);
    }
    const stdinPath = commands[0].match(/\/tmp\/\.cac-stdin-[0-9a-f-]+/)?.[0];
    assert.ok(stdinPath, "chunk commands name a unique temp path");
    const chunkCommands = commands.filter((command) => command.startsWith("printf"));
    const final = commands.find((command) => command.includes("cat <"));
    assert.ok(final, "final command redirects stdin");
    assert.ok(final.endsWith(`cat < ${stdinPath}`), final);
    assert.equal(commands[commands.length - 1], `rm -f ${stdinPath}`);
    const reassembled = Buffer.concat(
      chunkCommands.map((command) => Buffer.from(quotedChunk(command), "base64")),
    ).toString("utf8");
    assert.equal(reassembled, input);
  });

  void test(`${provider.name} channel keeps small stdin on the single-write path`, async () => {
    const commands: string[] = [];
    const channel = provider.make(capturingApi(commands));

    await channel.run("cat", { input: "from-stdin\n" });

    // One stdin write, the command, and cleanup — never appended chunks.
    assert.equal(commands.length, 3);
    assert.match(commands[0], /^printf '%s' '[A-Za-z0-9+/=]+' \| base64 -d > \/tmp\/\.cac-stdin-[0-9a-f-]+$/);
    assert.match(commands[1], /cat < \/tmp\/\.cac-stdin-[0-9a-f-]+$/);
    assert.match(commands[2], /^rm -f \/tmp\/\.cac-stdin-[0-9a-f-]+$/);
    assert.equal(commands[0].match(/\/tmp\/\.cac-stdin-[0-9a-f-]+/)?.[0], commands[1].match(/\/tmp\/\.cac-stdin-[0-9a-f-]+/)?.[0]);
  });
}

void test("runWithStdinViaTempFile round-trips chunked stdin through a real shell and cleans up", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-stdin-"));
  try {
    const channel = new LocalExecChannel(dir);
    const recorded: string[] = [];
    const exec: ExecFn = (command, opts) => {
      recorded.push(command);
      return channel.run(command, { timeout_ms: opts?.timeout_ms, signal: opts?.signal });
    };
    const input = Array.from({ length: 3_000 }, (_, i) => `line-${i} document body padding`).join("\n") + "\n";
    assert.ok(Buffer.byteLength(input, "utf8") > 30_000, "input must span many chunks");

    const res = await runWithStdinViaTempFile(exec, "cat > out.txt", { input });

    assert.equal(res.exit_code, 0, res.stderr);
    assert.equal(readFileSync(join(dir, "out.txt"), "utf8"), input);
    const stdinPath = recorded[0].match(/\/tmp\/\.cac-stdin-[0-9a-f-]+/)?.[0];
    assert.ok(stdinPath, "chunk commands name a unique temp path");
    assert.equal(existsSync(stdinPath), false, "temp stdin file is removed afterward");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("runWithStdinViaTempFile stops at the first failing chunk and cleans up", async () => {
  const commands: string[] = [];
  const failResult: ExecResult = { stdout: "", stderr: "disk full", exit_code: 1 };
  const exec: ExecFn = (command) => {
    commands.push(command);
    return Promise.resolve(commands.length === 2 ? failResult : okResult);
  };

  const res = await runWithStdinViaTempFile(exec, "cat", { input: "x".repeat(STDIN_CHUNK_CHARS * 3) });

  assert.equal(res, failResult);
  assert.equal(commands.length, 3);
  assert.match(commands[0], /> \/tmp\/\.cac-stdin-[0-9a-f-]+$/);
  assert.match(commands[1], />> \/tmp\/\.cac-stdin-[0-9a-f-]+$/);
  assert.match(commands[2], /^rm -f \/tmp\/\.cac-stdin-[0-9a-f-]+$/);
});

void test("runWithStdinViaTempFile enforces timeout_ms as one overall budget", async () => {
  const commands: string[] = [];
  const exec: ExecFn = async (command) => {
    commands.push(command);
    await new Promise((resolve) => setTimeout(resolve, 25));
    return okResult;
  };

  const res = await runWithStdinViaTempFile(exec, "cat", {
    input: "x".repeat(STDIN_CHUNK_CHARS * 8),
    timeout_ms: 60,
  });

  assert.equal(res.exit_code, 124);
  assert.ok(commands.length < 10, `budget must stop chunking early, got ${commands.length} calls`);
});
