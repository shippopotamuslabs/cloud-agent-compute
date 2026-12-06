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
  run(command: string, opts?: { input?: string; timeout_ms?: number }): Promise<ExecResult>;
}

const MAX_OUTPUT = 1_000_000; // cap captured output at ~1 MB per stream

/** ExecChannel backed by child processes on this machine (local provider). */
export class LocalExecChannel implements ExecChannel {
  constructor(readonly workdir: string) {}

  run(command: string, opts: { input?: string; timeout_ms?: number } = {}): Promise<ExecResult> {
    return new Promise((resolve) => {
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
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill("SIGKILL");
          resolve({ stdout, stderr: stderr + "\n[ cac: command timed out ]", exit_code: 124 });
        }
      }, opts.timeout_ms ?? 120_000);
      child.stdout.on("data", (d: Buffer) => {
        if (stdout.length < MAX_OUTPUT) stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d: Buffer) => {
        if (stderr.length < MAX_OUTPUT) stderr += d.toString("utf8");
      });
      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ stdout, stderr: stderr + String(err), exit_code: 127 });
        }
      });
      child.on("close", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ stdout, stderr, exit_code: code ?? 1 });
        }
      });
      if (opts.input !== undefined) child.stdin.write(opts.input);
      child.stdin.end();
    });
  }
}
