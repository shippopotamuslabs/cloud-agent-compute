// SessionAgent: the in-session agent.
//
// It executes tool calls inside one session (over the provider's
// ExecChannel) and emits events for everything it does:
//  - every tool call is wrapped in tool_call.started / tool_call.finished
//    (name, target, duration, exit status) automatically — the driver never
//    narrates mechanics;
//  - background processes emit process.started / process.exited;
//  - set_todos / post_message emit todos.updated / message.posted and are
//    deliberately NOT wrapped in tool-call events (design doc §4).
//
// File operations and process management are built on the single
// ExecChannel.run primitive, so this one implementation serves every
// provider. Background processes are detached (setsid) with pid/log/exit
// files under .cac-runtime/ in the workspace, so they are owned by the
// session, not by any connection.

import { randomUUID } from "node:crypto";
import { posix as pathPosix } from "node:path";
import type { ExecChannel } from "./channel.js";
import type { Outbox } from "./outbox.js";
import { redactSecrets } from "./script-safety.js";
import type { EventType, ExecResult, SessionEvent, SessionStatus } from "./types.js";

export { redactSecrets };

/** Single-quote a string for safe embedding in a bash command. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

interface TrackedProcess {
  process_id: string;
  command: string;
  pid: number;
  exitEmitted: boolean;
}

const RUNTIME_DIR = ".cac-runtime/proc";

export class SessionAgent {
  private processes = new Map<string, TrackedProcess>();

  constructor(
    private channel: ExecChannel,
    private outbox: Outbox,
    readonly sessionId: string,
  ) {}

  // ---- lifecycle events (called by the daemon) ----

  emitCreated(meta: {
    environment: string;
    project: string;
    provider: string;
    kind?: string;
    initialStatus?: SessionStatus;
    published_script_revision?: number;
    published_script_sha256?: string;
  }): void {
    const initial = meta.initialStatus ?? "running";
    this.outbox.emit("session.created", {
      environment: meta.environment,
      project: meta.project,
      provider: meta.provider,
      ...(meta.kind ? { kind: meta.kind } : {}),
      ...(meta.initialStatus ? { initial_status: meta.initialStatus } : {}),
      ...(meta.published_script_revision !== undefined ? { published_script_revision: meta.published_script_revision } : {}),
      ...(meta.published_script_sha256 !== undefined ? { published_script_sha256: meta.published_script_sha256 } : {}),
    });
    this.outbox.emit("session.state_changed", { status: initial });
  }

  emitState(status: string): void {
    this.outbox.emit("session.state_changed", { status });
  }

  /**
   * Emit an environment lifecycle event (Phase 3) through this session's
   * outbox. Setup sessions carry the env.* events for the environment they
   * are building; going through the outbox keeps the session's seq numbers
   * owned by exactly one writer, like intent notes on live sessions.
   */
  emitEvent(type: EventType, payload: Record<string, unknown>): SessionEvent {
    return this.outbox.emit(type, payload);
  }

  async flushEvents(): Promise<void> {
    await this.outbox.flush();
  }

  // ---- tool-call wrapper ----

  private async invoke<T>(
    tool: string,
    target: string | undefined,
    fn: () => Promise<{ result: T; exit_status?: number | string }>,
  ): Promise<T> {
    const call_id = randomUUID();
    const started = Date.now();
    // The target (for exec: the full command line) is persisted in the
    // event log, so redact credential-shaped substrings from the STORED
    // copy. The command itself executes exactly as given.
    const storedTarget = target !== undefined ? redactSecrets(target) : undefined;
    this.outbox.emit("tool_call.started", { call_id, tool, ...(storedTarget !== undefined ? { target: storedTarget } : {}) });
    try {
      const { result, exit_status } = await fn();
      this.outbox.emit("tool_call.finished", {
        call_id,
        tool,
        duration_ms: Date.now() - started,
        ...(exit_status !== undefined ? { exit_status } : {}),
      });
      return result;
    } catch (err) {
      this.outbox.emit("tool_call.finished", {
        call_id,
        tool,
        duration_ms: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  // ---- path safety: file ops are scoped to the session workspace ----

  private resolvePath(rel: string): string {
    if (typeof rel !== "string" || rel.length === 0) throw new Error("path must be a non-empty string");
    if (pathPosix.isAbsolute(rel)) throw new Error(`path must be relative to the session workspace: ${rel}`);
    const norm = pathPosix.normalize(rel);
    if (norm === ".." || norm.startsWith("../")) throw new Error(`path escapes the session workspace: ${rel}`);
    return norm;
  }

  // ---- tools ----

  async exec(command: string, opts: { timeout_ms?: number; background?: boolean } = {}): Promise<ExecResult & { process_id?: string; pid?: number }> {
    if (opts.background) {
      return this.invoke("session.exec", command, async () => {
        const process_id = randomUUID().slice(0, 8);
        const dir = `${RUNTIME_DIR}`;
        const log = `${dir}/${process_id}.log`;
        const pidFile = `${dir}/${process_id}.pid`;
        const exitFile = `${dir}/${process_id}.exit`;
        // The wrapper records the command's real exit code immediately; an
        // EXIT trap backstops it for the case where the wrapper itself is
        // killed by a signal before reaching the echo (bash skips the rest
        // of the script then, but still runs the EXIT trap).
        const trapCmd = `[ -f ${shq(exitFile)} ] || echo $? > ${shq(exitFile)}`;
        const inner =
          `trap ${shq(trapCmd)} EXIT; bash -lc ${shq(command)}; echo $? > ${shq(exitFile)}`;
        const spawnCmd =
          `mkdir -p ${shq(dir)}; setsid bash -c ${shq(inner)} > ${shq(log)} 2>&1 < /dev/null & ` +
          `echo $! > ${shq(pidFile)}; cat ${shq(pidFile)}`;
        const res = await this.channel.run(spawnCmd, { timeout_ms: 15_000 });
        if (res.exit_code !== 0) throw new Error(`failed to start background process: ${res.stderr}`);
        const pid = Number.parseInt(res.stdout.trim(), 10);
        this.processes.set(process_id, { process_id, command, pid, exitEmitted: false });
        this.outbox.emit("process.started", { process_id, command, pid });
        return { result: { stdout: "", stderr: "", exit_code: 0, process_id, pid }, exit_status: 0 };
      });
    }
    return this.invoke("session.exec", command, async () => {
      const res = await this.channel.run(command, { timeout_ms: opts.timeout_ms });
      return { result: res, exit_status: res.exit_code };
    });
  }

  async read(relPath: string): Promise<string> {
    const p = this.resolvePath(relPath);
    return this.invoke("session.read", p, async () => {
      const res = await this.channel.run(`base64 -w0 -- ${shq(p)}`);
      if (res.exit_code !== 0) throw new Error(`read failed (${res.exit_code}): ${res.stderr.trim()}`);
      return { result: Buffer.from(res.stdout.trim(), "base64").toString("utf8"), exit_status: 0 };
    });
  }

  async write(relPath: string, content: string): Promise<void> {
    const p = this.resolvePath(relPath);
    await this.invoke("session.write", p, async () => {
      const dir = pathPosix.dirname(p);
      const b64 = Buffer.from(content, "utf8").toString("base64");
      const cmd = (dir === "." ? "" : `mkdir -p ${shq(dir)} && `) + `base64 -d > ${shq(p)}`;
      const res = await this.channel.run(cmd, { input: b64 });
      if (res.exit_code !== 0) throw new Error(`write failed (${res.exit_code}): ${res.stderr.trim()}`);
      return { result: undefined, exit_status: 0 };
    });
  }

  async edit(relPath: string, oldText: string, newText: string): Promise<void> {
    const p = this.resolvePath(relPath);
    await this.invoke("session.edit", p, async () => {
      const current = Buffer.from(
        await this.channel
          .run(`base64 -w0 -- ${shq(p)}`)
          .then((r) => {
            if (r.exit_code !== 0) throw new Error(`edit: read failed: ${r.stderr.trim()}`);
            return r.stdout.trim();
          }),
        "base64",
      ).toString("utf8");
      const idx = current.indexOf(oldText);
      if (idx === -1) throw new Error(`edit: old_text not found in ${p}`);
      const next = current.slice(0, idx) + newText + current.slice(idx + oldText.length);
      const dir = pathPosix.dirname(p);
      const b64 = Buffer.from(next, "utf8").toString("base64");
      const cmd = (dir === "." ? "" : `mkdir -p ${shq(dir)} && `) + `base64 -d > ${shq(p)}`;
      const res = await this.channel.run(cmd, { input: b64 });
      if (res.exit_code !== 0) throw new Error(`edit: write failed: ${res.stderr.trim()}`);
      return { result: undefined, exit_status: 0 };
    });
  }

  /** Refresh exit state for tracked processes; emits process.exited once per process. */
  private async refreshProcesses(): Promise<TrackedProcess[]> {
    const out: TrackedProcess[] = [];
    for (const proc of this.processes.values()) {
      if (!proc.exitEmitted) {
        const exitFile = `${RUNTIME_DIR}/${proc.process_id}.exit`;
        const res = await this.channel.run(
          `if [ -f ${shq(exitFile)} ]; then echo "EXIT $(cat ${shq(exitFile)})"; ` +
            `elif kill -0 ${proc.pid} 2>/dev/null; then echo RUNNING; else echo GONE; fi`,
        );
        const txt = res.stdout.trim();
        if (txt.startsWith("EXIT")) {
          proc.exitEmitted = true;
          this.outbox.emit("process.exited", {
            process_id: proc.process_id,
            exit_code: Number.parseInt(txt.slice(5).trim(), 10),
          });
        } else if (txt === "GONE") {
          // No exit file and the pid is gone: the wrapper died without
          // recording a code (hard kill / crash). Converge the state anyway.
          proc.exitEmitted = true;
          this.outbox.emit("process.exited", {
            process_id: proc.process_id,
            exit_code: null,
            note: "process vanished without recording an exit code",
          });
        }
      }
      out.push(proc);
    }
    return out;
  }

  async processList(): Promise<{ process_id: string; command: string; pid: number; running: boolean }[]> {
    return this.invoke("session.process_list", undefined, async () => {
      const procs = await this.refreshProcesses();
      const result = procs.map((p) => ({
        process_id: p.process_id,
        command: p.command,
        pid: p.pid,
        running: !p.exitEmitted,
      }));
      return { result, exit_status: 0 };
    });
  }

  async processLog(processId: string, lines = 200): Promise<string> {
    return this.invoke("session.process_log", processId, async () => {
      await this.refreshProcesses();
      const log = `${RUNTIME_DIR}/${processId}.log`;
      const res = await this.channel.run(`tail -n ${Math.max(1, Math.floor(lines))} -- ${shq(log)}`);
      if (res.exit_code !== 0) throw new Error(`process_log failed: ${res.stderr.trim()}`);
      return { result: res.stdout, exit_status: 0 };
    });
  }

  async processKill(processId: string): Promise<void> {
    await this.invoke("session.process_kill", processId, async () => {
      const proc = this.processes.get(processId);
      if (!proc) throw new Error(`unknown process ${processId}`);
      // Negative pid: kill the whole setsid process group; fall back to the pid.
      await this.channel.run(
        `kill -TERM -${proc.pid} 2>/dev/null || kill -TERM ${proc.pid} 2>/dev/null; true`,
      );
      return { result: undefined, exit_status: 0 };
    });
  }

  // ---- intent-level tools (events only, no tool-call wrapper; design §4) ----

  /**
   * Emit an intent note through this session's outbox. Used when a note is
   * left on a LIVE session: the outbox owns the session's seq numbers, so
   * the note must go through it to avoid a seq collision with the agent's
   * own events. (For stopped sessions the daemon publishes directly.)
   */
  emitIntentNote(text: string) {
    return this.outbox.emit("intent.note_left", { text, source: "dashboard" });
  }

  setTodos(todos: unknown[]): void {
    this.outbox.emit("todos.updated", { todos });
  }

  postMessage(text: string): void {
    this.outbox.emit("message.posted", { text });
  }

  // ---- Phase 4: waiting state + terminal outcomes (events only, no
  // tool-call wrapper, same as set_todos / post_message) ----

  /** Enter the waiting state: Tensor is blocked on Sean (decision/approval). */
  setWaiting(question: string): SessionEvent {
    return this.outbox.emit("session.waiting", { question });
  }

  /** Leave the waiting state (the explicit resume: session.clear_waiting). */
  clearWaiting(): SessionEvent {
    return this.outbox.emit("session.resumed", {});
  }

  /** Mark the session's work finished (distinct from teardown via session.stop). */
  completeSession(summary?: string): SessionEvent {
    return this.outbox.emit("session.completed", summary ? { summary } : {});
  }

  /** Mark the session's work failed (distinct from teardown via session.stop). */
  failSession(error?: string): SessionEvent {
    return this.outbox.emit("session.failed", error ? { error } : {});
  }
}
