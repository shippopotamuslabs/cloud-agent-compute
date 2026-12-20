// ExecChannel: the single low-level capability every provider offers —
// "run this shell command in the session's workspace and give me the result".
// The in-session agent builds file operations and process management on top
// of this one primitive, so that logic exists exactly once and works
// identically on a local directory and inside a Sprite.

import { spawn } from "node:child_process";
import type { ExecResult } from "./types.js";

export interface ExecChannel {
  /** Absolute path of the session workspace inside the environment. */
  readonly workdir: string;
  run(command: string, opts?: { input?: string; timeout_ms?: number; signal?: AbortSignal }): Promise<ExecResult>;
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
