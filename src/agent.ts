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
import { CHANNEL_MAX_OUTPUT_CHARS, shq, type ExecChannel } from "./channel.js";

export { shq };
import type { Outbox } from "./outbox.js";
import { redactSecrets } from "./script-safety.js";
import type { EventType, ExecResult, RestoreFallbackInfo, SessionEvent, SessionStatus } from "./types.js";

export { redactSecrets };

interface TrackedProcess {
  process_id: string;
  command: string;
  pid: number;
  exitEmitted: boolean;
}

const RUNTIME_DIR = ".cac-runtime/proc";

/** The one typed failure for a session payload a route cannot carry whole (CAC-114). */
export class SessionPayloadError extends Error {}

/** Largest binary payload session.write and session.read carry whole: its base64 form fits the channel output cap. */
export const SESSION_BINARY_MAX_BASE64_CHARS = CHANNEL_MAX_OUTPUT_CHARS - 4;
export const SESSION_BINARY_MAX_BYTES = Math.floor(SESSION_BINARY_MAX_BASE64_CHARS / 4) * 3;

function uncarryablePayload(reason: string): SessionPayloadError {
  return new SessionPayloadError(
    `session payload cannot be carried whole: ${reason}. ` +
      `Limit: binary payloads carry at most ${SESSION_BINARY_MAX_BYTES} bytes, so the base64 read-back fits the ${CHANNEL_MAX_OUTPUT_CHARS}-character channel output cap. ` +
      `Working alternative: produce the file inside the session with session.exec and a script, so the bytes stay in the workspace.`,
  );
}

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function strictDecodeBase64(content: string): Buffer | null {
  if (typeof content !== "string" || !STRICT_BASE64_RE.test(content)) return null;
  const bytes = Buffer.from(content, "base64");
  return bytes.toString("base64") === content ? bytes : null;
}

function isBinaryEncoding(encoding: string | undefined): boolean {
  if (encoding === undefined) return false;
  if (encoding !== "base64") {
    throw uncarryablePayload("unsupported content_encoding value; send text with the encoding absent, or bytes with content_encoding base64");
  }
  return true;
}

const DEFAULT_KEEPALIVE_SLICE_MS = 240_000;
const DEFAULT_KEEPALIVE_POLL_SECONDS = 2;

export interface SessionAgentOptions {
  /** Hold a daemon-side keepalive exec open while detached background processes are alive (Sprites). */
  keepaliveForBackground?: boolean;
  /** Max duration (ms) of one keepalive exec slice before renewing (default: 240_000). */
  keepaliveSliceMs?: number;
  /** Poll interval (seconds) inside the keepalive exec loop (default: 2). */
  keepalivePollSeconds?: number;
  /** Optional callback invoked after background keepalive flushes newly exited processes. */
  onBackgroundProcessesUpdated?: () => void;
  onToolFinished?: (info: { tool: string; durationMs: number; ok: boolean }) => void;
  /** Optional callback invoked after a session.exec tool call finishes (CAC-107). */
  onExecFinished?: (info: { ok: boolean }) => void;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class SessionAgent {
  private processes = new Map<string, TrackedProcess>();
  private refreshInFlight: Promise<TrackedProcess[]> | null = null;
  private keepaliveForBackground: boolean;
  private keepaliveSliceMs: number;
  private keepalivePollSeconds: number;
  private onBackgroundProcessesUpdated?: () => void;
  private onToolFinished?: SessionAgentOptions["onToolFinished"];
  private onExecFinished?: SessionAgentOptions["onExecFinished"];
  private keepaliveCtrl: AbortController | null = null;
  private keepalivePromise: Promise<void> | null = null;
  private activeInvocations = 0;
  private closed = false;

  constructor(
    private channel: ExecChannel,
    private outbox: Outbox,
    readonly sessionId: string,
    opts: SessionAgentOptions = {},
  ) {
    this.keepaliveForBackground = Boolean(opts.keepaliveForBackground);
    this.keepaliveSliceMs = Math.max(1_000, opts.keepaliveSliceMs ?? DEFAULT_KEEPALIVE_SLICE_MS);
    this.keepalivePollSeconds = Math.max(1, Math.floor(opts.keepalivePollSeconds ?? DEFAULT_KEEPALIVE_POLL_SECONDS));
    this.onBackgroundProcessesUpdated = opts.onBackgroundProcessesUpdated;
    this.onToolFinished = opts.onToolFinished;
    this.onExecFinished = opts.onExecFinished;
  }
  private notifyToolFinished(tool: string, started: number, ok: boolean): void {
    try { this.onToolFinished?.({ tool, durationMs: Date.now() - started, ok }); } catch { /* callback must not break tool calls */ }
    if (tool === "session.exec") {
      try { this.onExecFinished?.({ ok }); } catch { /* callback must not break tool calls */ }
    }
  }

  /** True while at least one tool invocation is physically executing. */
  hasInFlightTurn(): boolean {
    return this.activeInvocations > 0;
  }

  /** Stop any active background keepalive loop (called on session.stop or daemon shutdown). */
  async close(): Promise<void> {
    this.closed = true;
    this.keepaliveCtrl?.abort();
    await this.keepalivePromise?.catch(() => undefined);
  }

  // ---- lifecycle events (called by the daemon) ----

  emitCreated(meta: {
    environment: string;
    project: string;
    provider: string;
    kind?: string;
    initialStatus?: SessionStatus;
    published_script_revision?: number;
    published_script_sha256?: string;
    /** Failed checkpoint-restore attempt recorded at creation (ENC-1118); the fold adds `at`. */
    restore_fallback?: Omit<RestoreFallbackInfo, "at">;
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
      ...(meta.restore_fallback ? { restore_fallback: meta.restore_fallback } : {}),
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
    fn: () => Promise<{ result: T; exit_status?: number | string; process_id?: string }>,
  ): Promise<T> {
    const call_id = randomUUID();
    const started = Date.now();
    // The target (for exec: the full command line) is persisted in the
    // event log, so redact credential-shaped substrings from the STORED
    // copy. The command itself executes exactly as given.
    const storedTarget = target !== undefined ? redactSecrets(target) : undefined;
    this.activeInvocations += 1;
    try {
      this.outbox.emit("tool_call.started", { call_id, tool, ...(storedTarget !== undefined ? { target: storedTarget } : {}) });
    } catch (err) {
      this.activeInvocations = Math.max(0, this.activeInvocations - 1);
      throw err;
    }
    try {
      const { result, exit_status, process_id } = await fn();
      this.outbox.emit("tool_call.finished", {
        call_id,
        tool,
        duration_ms: Date.now() - started,
        ...(exit_status !== undefined ? { exit_status } : {}),
        ...(process_id !== undefined ? { process_id } : {}),
      });
      this.notifyToolFinished(tool, started, true);
      return result;
    } catch (err) {
      this.outbox.emit("tool_call.finished", {
        call_id,
        tool,
        duration_ms: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      });
      this.notifyToolFinished(tool, started, false);
      throw err;
    } finally {
      this.activeInvocations = Math.max(0, this.activeInvocations - 1);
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
        if (this.keepaliveForBackground && !this.closed) {
          this.ensureBackgroundKeepalive();
        }
        return { result: { stdout: "", stderr: "", exit_code: 0, process_id, pid }, exit_status: 0, process_id };
      });
    }
    return this.invoke("session.exec", command, async () => {
      const res = await this.channel.run(command, { timeout_ms: opts.timeout_ms });
      return { result: res, exit_status: res.exit_code };
    });
  }

  async read(relPath: string, opts: { content_encoding?: string } = {}): Promise<string> {
    const p = this.resolvePath(relPath);
    return this.invoke("session.read", p, async () => {
      const binary = isBinaryEncoding(opts.content_encoding);
      const res = await this.channel.run(`base64 -w0 -- ${shq(p)}`);
      if (res.exit_code !== 0) throw new Error(`read failed (${res.exit_code}): ${res.stderr.trim()}`);
      const encoded = res.stdout.trim();
      if (binary) {
        // Strict canonical validation rejects non-canonical output;
        // truncation at a canonical boundary stays indistinguishable.
        if (res.truncated === true || encoded.length > SESSION_BINARY_MAX_BASE64_CHARS) {
          throw uncarryablePayload("file bytes exceed the base64 read-back limit");
        }
        const bytes = strictDecodeBase64(encoded);
        if (bytes === null || bytes.length > SESSION_BINARY_MAX_BYTES) {
          throw uncarryablePayload("read-back failed strict base64 decoding");
        }
        return { result: encoded, exit_status: 0 };
      }
      return { result: Buffer.from(encoded, "base64").toString("utf8"), exit_status: 0 };
    });
  }

  private async writeBase64File(
    p: string,
    b64: string,
    failure: (res: ExecResult) => Error,
  ): Promise<void> {
    const dir = pathPosix.dirname(p);
    const cmd = (dir === "." ? "" : `mkdir -p ${shq(dir)} && `) + `base64 -d > ${shq(p)}`;
    const res = await this.channel.run(cmd, { input: b64 });
    if (res.exit_code !== 0) throw failure(res);
  }

  async write(relPath: string, content: string, opts: { content_encoding?: string } = {}): Promise<void> {
    const p = this.resolvePath(relPath);
    await this.invoke("session.write", p, async () => {
      if (isBinaryEncoding(opts.content_encoding)) {
        const bytes = strictDecodeBase64(content);
        if (bytes === null) {
          throw uncarryablePayload("content_encoding is base64 and content failed strict base64 decoding");
        }
        if (bytes.length > SESSION_BINARY_MAX_BYTES) {
          throw uncarryablePayload(`decoded payload is ${bytes.length} bytes`);
        }
        await this.writeBase64File(p, content, (res) =>
          new Error(`write failed (${res.exit_code}): ${res.stderr.trim()}`),
        );
        return { result: undefined, exit_status: 0 };
      }
      const b64 = Buffer.from(content, "utf8").toString("base64");
      await this.writeBase64File(p, b64, (res) =>
        new Error(`write failed (${res.exit_code}): ${res.stderr.trim()}`),
      );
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
      const b64 = Buffer.from(next, "utf8").toString("base64");
      await this.writeBase64File(p, b64, (res) => new Error(`edit: write failed: ${res.stderr.trim()}`));
      return { result: undefined, exit_status: 0 };
    });
  }

  private hasLiveProcesses(): boolean {
    for (const proc of this.processes.values()) {
      if (!proc.exitEmitted) return true;
    }
    return false;
  }

  private ensureBackgroundKeepalive(): void {
    if (this.keepalivePromise || this.closed) return;
    const ctrl = new AbortController();
    this.keepaliveCtrl = ctrl;
    const promise = this.runBackgroundKeepaliveLoop(ctrl.signal).finally(() => {
      if (this.keepalivePromise === promise) this.keepalivePromise = null;
      if (this.keepaliveCtrl === ctrl) this.keepaliveCtrl = null;
      // Handle any process started right as the previous loop was exiting.
      if (!this.closed && this.hasLiveProcesses()) {
        this.ensureBackgroundKeepalive();
      }
    });
    this.keepalivePromise = promise;
  }

  private async runBackgroundKeepaliveLoop(signal: AbortSignal): Promise<void> {
    const pollSec = this.keepalivePollSeconds;
    const maxIterations = Math.max(1, Math.floor(this.keepaliveSliceMs / (pollSec * 1000)));
    const keepaliveCmd =
      `for _cac_i in $(seq 1 ${maxIterations}); do ` +
      `_cac_alive=0; ` +
      `for _cac_p in ${shq(RUNTIME_DIR)}/*.pid; do ` +
      `[ -e "$_cac_p" ] || continue; ` +
      `_cac_id="\${_cac_p%.pid}"; ` +
      `if [ ! -f "\${_cac_id}.exit" ]; then ` +
      `_cac_pid=$(cat "$_cac_p" 2>/dev/null || true); ` +
      `if [ -n "$_cac_pid" ] && kill -0 "$_cac_pid" 2>/dev/null; then _cac_alive=1; break; fi; ` +
      `fi; done; ` +
      `[ "$_cac_alive" -eq 0 ] && break; ` +
      `printf '.\\n'; ` +
      `sleep ${pollSec} >/dev/null 2>&1; ` +
      `done`;

    let consecutiveErrors = 0;
    while (!signal.aborted && !this.closed && this.hasLiveProcesses()) {
      const sliceStarted = Date.now();
      let sliceOk = false;
      try {
        const res = await this.channel.run(keepaliveCmd, {
          timeout_ms: this.keepaliveSliceMs + 30_000,
          signal,
        });
        sliceOk = res.exit_code === 0;
      } catch {
        if (signal.aborted || this.closed) break;
        sliceOk = false;
      }

      if (signal.aborted || this.closed) break;

      if (sliceOk) {
        consecutiveErrors = 0;
      } else {
        consecutiveErrors += 1;
        if (consecutiveErrors >= 5) break;
      }

      const prevExited = new Set(
        [...this.processes.values()].filter((p) => p.exitEmitted).map((p) => p.process_id),
      );
      await this.refreshProcesses().catch(() => undefined);
      const newlyExited = [...this.processes.values()].some(
        (p) => p.exitEmitted && !prevExited.has(p.process_id),
      );
      if (newlyExited) {
        await this.outbox.flush().catch(() => undefined);
        this.onBackgroundProcessesUpdated?.();
      }

      if (signal.aborted || this.closed || !this.hasLiveProcesses()) break;

      // Guard against tight loops if the channel returns immediately (e.g. transient error or mock).
      const elapsed = Date.now() - sliceStarted;
      if (!sliceOk || elapsed < 500) {
        await abortableSleep(Math.min(1_000, pollSec * 1_000), signal);
      }
    }
  }

  /** Refresh exit state for tracked processes; emits process.exited once per process. */
  private refreshProcesses(): Promise<TrackedProcess[]> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const p = this.doRefreshProcesses().finally(() => {
      if (this.refreshInFlight === p) this.refreshInFlight = null;
    });
    this.refreshInFlight = p;
    return p;
  }

  private async doRefreshProcesses(): Promise<TrackedProcess[]> {
    const out: TrackedProcess[] = [];
    for (const proc of [...this.processes.values()]) {
      if (!proc.exitEmitted) {
        const exitFile = `${RUNTIME_DIR}/${proc.process_id}.exit`;
        const res = await this.channel.run(
          `if [ -f ${shq(exitFile)} ]; then echo "EXIT $(cat ${shq(exitFile)})"; ` +
            `elif kill -0 ${proc.pid} 2>/dev/null; then echo RUNNING; else echo GONE; fi`,
        );
        const txt = res.stdout.trim();
        if (!proc.exitEmitted) {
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
