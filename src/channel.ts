// ExecChannel: the single low-level capability every provider offers —
// "run this shell command in the session's workspace and give me the result".
// The in-session agent builds file operations and process management on top
// of this one primitive, so that logic exists exactly once and works
// identically on a local directory and inside a Sprite.

import { spawn } from "node:child_process";
import { posix as pathPosix } from "node:path";
import type { ExecResult } from "./types.js";

export interface ExecChannel {
  /** Absolute path of the session workspace inside the environment. */
  readonly workdir: string;
  run(command: string, opts?: { input?: string; timeout_ms?: number; signal?: AbortSignal }): Promise<ExecResult>;
}

/** Single-quote a string for safe embedding in a bash command. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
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
  const b64 = Buffer.from(file.content, "utf8").toString("base64");
  const CHUNK_CHARS = 4096;
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += CHUNK_CHARS) chunks.push(b64.slice(i, i + CHUNK_CHARS));
  if (chunks.length === 0) chunks.push("");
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

/**
 * Chars of base64 stdin per exec call when a remote provider shims stdin
 * through the `/tmp/.cac-stdin` temp file (CAC-113). The exec APIs take the
 * whole shell string as one argv element, so inlining a document-sized
 * payload into a single command gets the exec rejected (`invalid_argv`).
 * Chunking keeps every argv bounded, like [deliverFileViaExec].
 */
export const STDIN_CHUNK_CHARS = 4096;

/** One provider exec call: run a shell command, optionally with stdin/timeout. */
export type ExecFn = (
  command: string,
  opts?: { timeout_ms?: number; signal?: AbortSignal },
) => Promise<ExecResult>;

/**
 * Deliver stdin to a guest temp file in bounded chunks through `exec`:
 * the first chunk truncates, later chunks append, each decoding
 * independently on 4-char base64 boundaries. Returns null on success, or
 * the first failing exec result. The caller then runs its command with
 * `< /tmp/.cac-stdin` appended.
 */
export async function deliverStdinViaExec(
  exec: ExecFn,
  input: string,
  opts?: { timeout_ms?: number; signal?: AbortSignal },
): Promise<ExecResult | null> {
  const b64 = Buffer.from(input, "utf8").toString("base64");
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += STDIN_CHUNK_CHARS) chunks.push(b64.slice(i, i + STDIN_CHUNK_CHARS));
  if (chunks.length === 0) chunks.push("");
  for (const [idx, chunk] of chunks.entries()) {
    const redirect = idx === 0 ? ">" : ">>";
    const res = await exec(`printf '%s' ${shq(chunk)} | base64 -d ${redirect} /tmp/.cac-stdin`, opts);
    if (res.exit_code !== 0) return res;
  }
  return null;
}

export const CHANNEL_MAX_OUTPUT_CHARS = 1_000_000; // cap captured output at ~1 MB per stream

/** ExecChannel backed by child processes on this machine (local provider). */
export class LocalExecChannel implements ExecChannel {
  constructor(readonly workdir: string) {}

  run(command: string, opts: { input?: string; timeout_ms?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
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
