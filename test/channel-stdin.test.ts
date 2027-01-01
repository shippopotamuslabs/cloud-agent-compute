// CAC-113: remote exec channels shim stdin through a temp file, but the
// provider exec APIs take the whole shell string as one argv element, so a
// document-sized inline payload was rejected (`invalid_argv`). Large stdin
// must travel in bounded chunks (like deliverFileViaExec) while small
// inputs keep the single-exec shape.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverStdinViaExec, LocalExecChannel, STDIN_CHUNK_CHARS } from "../src/channel.js";
import type { ExecResult } from "../src/types.js";
import { SpritesExecChannel } from "../src/providers/sprites.js";
import { FlyMachinesExecChannel } from "../src/providers/fly-machines.js";

const okResult: ExecResult = { stdout: "", stderr: "", exit_code: 0 };

function quotedChunk(command: string): string {
  const m = command.match(/printf '%s' '([^']*)'/);
  assert.ok(m, `expected a printf chunk in: ${command.slice(0, 80)}`);
  return m[1];
}

void test("deliverStdinViaExec round-trips chunked stdin through a real shell", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-stdin-"));
  try {
    const channel = new LocalExecChannel(dir);
    const input = Array.from({ length: 3_000 }, (_, i) => `line-${i} document body padding`).join("\n") + "\n";
    assert.ok(Buffer.byteLength(input, "utf8") > 30_000, "input must span many chunks");

    const failed = await deliverStdinViaExec(
      (command, opts) => channel.run(command, opts),
      input,
    );

    assert.equal(failed, null);
    assert.equal(readFileSync("/tmp/.cac-stdin", "utf8"), input);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    try {
      unlinkSync("/tmp/.cac-stdin");
    } catch {
      // Already gone.
    }
  }
});

void test("deliverStdinViaExec stops at the first failing chunk", async () => {
  const commands: string[] = [];
  const failResult: ExecResult = { stdout: "", stderr: "disk full", exit_code: 1 };
  const exec = (command: string): Promise<ExecResult> => {
    commands.push(command);
    return Promise.resolve(commands.length === 2 ? failResult : okResult);
  };

  const failed = await deliverStdinViaExec(exec, "x".repeat(STDIN_CHUNK_CHARS * 3));

  assert.equal(failed, failResult);
  assert.equal(commands.length, 2);
  assert.match(commands[0], /> \/tmp\/\.cac-stdin$/);
  assert.match(commands[1], />> \/tmp\/\.cac-stdin$/);
});

void test("sprites channel chunks large stdin and keeps every argv bounded", async () => {
  const commands: string[] = [];
  const api = {
    exec: (_name: string, command: string): Promise<ExecResult> => {
      commands.push(command);
      return Promise.resolve(okResult);
    },
  };
  const channel = new SpritesExecChannel("spr_test", api as never);
  const input = "document-body ".repeat(10_000);

  const res = await channel.run("cat", { input });

  assert.equal(res.exit_code, 0);
  assert.ok(commands.length > 2, `expected chunked delivery, got ${commands.length} call(s)`);
  for (const command of commands) {
    assert.ok(command.length < STDIN_CHUNK_CHARS + 512, `argv too large: ${command.length} chars`);
  }
  const final = commands[commands.length - 1];
  assert.match(final, /cat < \/tmp\/\.cac-stdin$/);
  const reassembled = Buffer.concat(
    commands.slice(0, -1).map((command) => Buffer.from(quotedChunk(command), "base64")),
  ).toString("utf8");
  assert.equal(reassembled, input);
});

void test("sprites channel keeps small stdin on the single-exec path", async () => {
  const commands: string[] = [];
  const api = {
    exec: (_name: string, command: string): Promise<ExecResult> => {
      commands.push(command);
      return Promise.resolve(okResult);
    },
  };
  const channel = new SpritesExecChannel("spr_test", api as never);

  await channel.run("cat", { input: "from-stdin\n" });

  assert.equal(commands.length, 1);
  assert.match(commands[0], /printf '%s' '[A-Za-z0-9+/=]+' \| base64 -d > \/tmp\/\.cac-stdin && .*cat < \/tmp\/\.cac-stdin$/);
});

void test("fly channel chunks large stdin the same way", async () => {
  const commands: string[] = [];
  const api = {
    exec: (_machineId: string, command: string): Promise<ExecResult> => {
      commands.push(command);
      return Promise.resolve(okResult);
    },
  };
  const channel = new FlyMachinesExecChannel("mach_123", api as never);
  const input = "document-body ".repeat(10_000);

  const res = await channel.run("cat", { input });

  assert.equal(res.exit_code, 0);
  assert.ok(commands.length > 2, `expected chunked delivery, got ${commands.length} call(s)`);
  for (const command of commands) {
    assert.ok(command.length < STDIN_CHUNK_CHARS + 512, `argv too large: ${command.length} chars`);
  }
  assert.match(commands[commands.length - 1], /cat < \/tmp\/\.cac-stdin$/);
});
