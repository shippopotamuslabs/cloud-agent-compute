// ExecChannel: the single low-level capability every provider offers —
// "run this shell command in the session's workspace and give me the result".
// The in-session agent builds file operations and process management on top
// of this one primitive, so that logic exists exactly once and works
// identically on a local directory and inside a Sprite.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { posix as pathPosix } from "node:path";
import type { ExecResult } from "./types.js";

export interface ExecRunOptions {
  input?: string;
  timeout_ms?: number;
  signal?: AbortSignal;
}

export interface ExecChannel {
  /** Absolute path of the session workspace inside the environment. */
  readonly workdir: string;
  run(command: string, opts?: ExecRunOptions): Promise<ExecResult>;
}

/** Single-quote a string for safe embedding in a bash command. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Base64 chars per exec argv chunk; each command travels as one argv element (CAC-113). */
export const STDIN_CHUNK_CHARS = 4096;

/** Cleanup may spend up to this long past the caller's budget or abort. */
export const STDIN_CLEANUP_GRACE_MS = 2000;

/** Slice base64 into independently decodable chunks on 4-char boundaries. */
function chunkEncodedBase64(b64: string): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += STDIN_CHUNK_CHARS) chunks.push(b64.slice(i, i + STDIN_CHUNK_CHARS));
  if (chunks.length === 0) chunks.push("");
  return chunks;
}

/**
 * Deliver a file into a guest through its exec channel: base64
 * chunks decoded by the guest shell, created under umask 077 and
 * finished with a chmod of the exact mode. The file belongs to the
 * exec user with exactly the requested mode, which is the property
 * provider file APIs do not guarantee (on Sprites 2 the file API
 * writes root-owned files — ENC-1125). Chunking is transport
 * knowledge and lives here with the channel: chunks stay on 4-char
 * base64 boundaries so each decodes independently, and each chunk
 * travels as its own exec call so no single command grows with the
 * file. `mode` must already be canonical (see
 * normalizeBootstrapMode in providers/index.ts); it is interpolated
 * unquoted. Returns null on success, or the first failing exec
 * result so the caller can throw with its own context.
 */
export async function deliverFileViaExec(
  channel: ExecChannel,
  file: { path: string; content: string; mode: string },
): Promise<ExecResult | null> {
  const dir = pathPosix.dirname(file.path);
  const chunks = chunkEncodedBase64(Buffer.from(file.content, "utf8").toString("base64"));
  for (const [idx, chunk] of chunks.entries()) {
    const create = idx === 0 ? `mkdir -p ${shq(dir)} && umask 077 && ` : "";
    const redirect = idx === 0 ? ">" : ">>";
    const res = await channel.run(
      `${create}printf '%s' ${shq(chunk)} | base64 -d ${redirect} ${shq(file.path)}`,
      { timeout_ms: 30_000 },
    );
    if (res.exit_code !== 0) return res;
  }
  const chmodRes = await channel.run(`chmod ${file.mode} ${shq(file.path)}`, { timeout_ms: 30_000 });
  return chmodRes.exit_code === 0 ? null : chmodRes;
}

/** One provider exec call: run a shell command, optionally with stdin/timeout. */
export type ExecFn = (
  command: string,
  opts?: { timeout_ms?: number; signal?: AbortSignal },
) => Promise<ExecResult>;

/** Timeout-shaped result for an exhausted stdin-delivery budget. */
function stdinTimeoutResult(): ExecResult {
  return { stdout: "", stderr: "[ cac: command timed out ]", exit_code: 124 };
}

/**
 * Write base64 chunks to the stdin temp file: first truncates, later
 * chunks append. Returns null on success, or the first failure (a chunk
 * exec failure, or the timeout result once the budget is exhausted).
 */
async function deliverEncodedStdinViaExec(
  exec: ExecFn,
  b64: string,
  stdinPath: string,
  remainingMs: () => number | undefined,
  signal?: AbortSignal,
): Promise<ExecResult | null> {
  for (const [idx, chunk] of chunkEncodedBase64(b64).entries()) {
    const remaining = remainingMs();
    if (remaining !== undefined && remaining <= 0) return stdinTimeoutResult();
    const redirect = idx === 0 ? ">" : ">>";
    const create = idx === 0 ? "umask 077 && " : "";
    const res = await exec(`${create}printf '%s' ${shq(chunk)} | base64 -d ${redirect} ${stdinPath}`, {
      timeout_ms: remaining,
      signal,
    });
    if (res.exit_code !== 0) return res;
  }
  return null;
}

/**
 * Run `fullCommand` with stdin delivered through a unique temp file.
 * Remote exec shapes have no stdin field and take the whole shell string
 * as one argv element, so the payload travels base64-encoded in chunks
 * of [STDIN_CHUNK_CHARS]. The temp path is unique per call (concurrent
 * runs on one guest cannot interleave), and the file is removed
 * afterward. Each delivery and final exec receives the remaining budget
 * (`timeout_ms`, or the AbortSignal when supplied); cleanup `rm` may
 * exceed it up to the [STDIN_CLEANUP_GRACE_MS] floor plus one retry.
 */
export async function runWithStdinViaTempFile(
  exec: ExecFn,
  fullCommand: string,
  opts: ExecRunOptions = {},
): Promise<ExecResult> {
  if (opts.input === undefined) return exec(fullCommand, opts);
  const stdinPath = `/tmp/.cac-stdin-${randomUUID()}`;
  const deadlineMs = opts.timeout_ms !== undefined ? Date.now() + opts.timeout_ms : null;
  const remainingMs = (): number | undefined =>
    deadlineMs === null ? opts.timeout_ms : Math.max(0, deadlineMs - Date.now());
  const cleanup = async (): Promise<void> => {
    const remaining = remainingMs();
    const command = `rm -f ${stdinPath}`;
    const graceOnly = Boolean(opts.signal?.aborted) || (remaining !== undefined && remaining <= 0);
    const firstOpts = graceOnly
      ? { timeout_ms: STDIN_CLEANUP_GRACE_MS }
      : {
          timeout_ms: remaining === undefined ? undefined : Math.max(remaining, STDIN_CLEANUP_GRACE_MS),
          signal: opts.signal,
        };
    let failed: boolean;
    try {
      failed = (await exec(command, firstOpts)).exit_code !== 0;
    } catch {
      failed = true;
    }
    if (!failed || graceOnly) return;
    try {
      await exec(command, { timeout_ms: STDIN_CLEANUP_GRACE_MS });
    } catch {
      return;
    }
  };

  const b64 = Buffer.from(opts.input, "utf8").toString("base64");
  try {
    const failed = await deliverEncodedStdinViaExec(exec, b64, stdinPath, remainingMs, opts.signal);
    if (failed) return failed;

    const remaining = remainingMs();
    if (remaining !== undefined && remaining <= 0) return stdinTimeoutResult();
    const result = await exec(`${fullCommand} < ${stdinPath}`, {
      timeout_ms: remaining,
      signal: opts.signal,
    });
    return result;
  } finally {
    await cleanup();
  }
}

export const CHANNEL_MAX_OUTPUT_CHARS = 1_000_000; // cap captured output at ~1 MB per stream

/** ExecChannel backed by child processes on this machine (local provider). */
export class LocalExecChannel implements ExecChannel {
  constructor(readonly workdir: string) {}

  run(command: string, opts: ExecRunOptions = {}): Promise<ExecResult> {
    if (opts.signal?.aborted) {
      return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
    }
    return new Promise((resolve, reject) => {
      // Scrubbed environment: a local session must never inherit the
      // daemon's own env, which carries every provider/dashboard
      // credential. Only the handful of vars a shell session needs.
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: this.workdir,
        TERM: process.env.TERM ?? "xterm",
        LANG: process.env.LANG ?? "C.UTF-8",
      };
      const child = spawn("bash", ["-lc", command], { cwd: this.workdir, env });
      let stdout = "";
      let stderr = "";
      let truncated = false;
      let settled = false;
      const append = (current: string, chunk: Buffer): string => {
        if (current.length >= CHANNEL_MAX_OUTPUT_CHARS) {
          truncated = true;
          return current;
        }
        const next = current + chunk.toString("utf8");
        if (next.length > CHANNEL_MAX_OUTPUT_CHARS) {
          truncated = true;
          return next.slice(0, CHANNEL_MAX_OUTPUT_CHARS);
        }
        return next;
      };
      const onAbort = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          child.kill("SIGKILL");
          reject(new DOMException("The operation was aborted.", "AbortError"));
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          opts.signal?.removeEventListener("abort", onAbort);
          child.kill("SIGKILL");
          resolve({ stdout, stderr: stderr + "\n[ cac: command timed out ]", exit_code: 124, truncated });
        }
      }, opts.timeout_ms ?? 120_000);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (d: Buffer) => {
        stdout = append(stdout, d);
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr = append(stderr, d);
      });
      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          cleanup();
          resolve({ stdout, stderr: stderr + String(err), exit_code: 127, truncated });
        }
      });
      child.on("close", (code) => {
        if (!settled) {
          settled = true;
          cleanup();
          resolve({ stdout, stderr, exit_code: code ?? 1, truncated });
        }
      });
      if (opts.input !== undefined) child.stdin.write(opts.input);
      child.stdin.end();
    });
  }
}
