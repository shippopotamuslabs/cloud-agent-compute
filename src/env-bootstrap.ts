// Clean-room bootstrap script delivery and execution for both
// publish verification (env.publish) and session replay (session.create).
//
// Runs the exact SHA-256-verified script non-interactively with a scrubbed
// environment (env -i + minimal POSIX vars + DEBIAN_FRONTEND=noninteractive)
// under `bash -euo pipefail`, captures a bounded redacted stderr tail, and
// deletes the temp script file and runner scratch directory in a finally block.
//
// Execution strategy is provider-scoped:
//  - "attached" (Sprites): runs inside one daemon-held exec with periodic
//    keepalive ticks so the Sprite grants full CPU for the script's duration.
//  - "detached" (local, Fly Machines): runs via setsid + exit-file polling.

import { posix as pathPosix } from "node:path";
import { shq } from "./agent.js";
import { redactSecrets } from "./script-safety.js";
import { sha256Hex } from "./store.js";
import type { BootstrapFile, ComputeProvider, ProviderSession } from "./providers/index.js";

export const PUBLISH_STRATEGY = "clean-room-replay";
export const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_BOOTSTRAP_POLL_MS = 1_000;
export const DEFAULT_STDERR_TAIL_BYTES = 4096;

export function makeBootstrapFile(script: string, nonce: string): BootstrapFile {
  const safeNonce = nonce.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "run";
  return {
    path: `/tmp/.cac-bootstrap-${safeNonce}.sh`,
    content: script,
    mode: "0700",
  };
}

export interface BootstrapRunOptions {
  provider: ComputeProvider;
  providerSession: ProviderSession;
  script: string;
  expectedSha256: string;
  bootstrapFile: BootstrapFile;
  nonce: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  stderrTailBytes?: number;
  signal?: AbortSignal;
}

export interface BootstrapRunResult {
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  stderrTail: string;
  timedOut: boolean;
  aborted: boolean;
  error: string | null;
}

function truncateUtf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const sliced = buf.subarray(buf.length - maxBytes).toString("utf8");
  // Drop any leading replacement char from slicing mid-codepoint.
  return sliced.replace(/^\uFFFD+/, "");
}

async function readRedactedTail(
  providerSession: ProviderSession,
  stderrFile: string,
  stdoutFile: string,
  maxBytes: number,
): Promise<string> {
  const res = await providerSession.channel
    .run(
      `if [ -s ${shq(stderrFile)} ]; then tail -c ${maxBytes} -- ${shq(stderrFile)}; ` +
        `elif [ -s ${shq(stdoutFile)} ]; then tail -c ${maxBytes} -- ${shq(stdoutFile)}; fi`,
      { timeout_ms: 15_000 },
    )
    .catch(() => ({ stdout: "", stderr: "", exit_code: 1 }));
  const raw = res.stdout.trim();
  if (!raw) return "";
  return truncateUtf8Tail(redactSecrets(raw), maxBytes);
}

async function killProcessGroup(providerSession: ProviderSession, pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  await providerSession.channel
    .run(
      `kill -TERM -${pid} 2>/dev/null || { pkill -TERM -P ${pid} 2>/dev/null; kill -TERM ${pid} 2>/dev/null; }; ` +
        `sleep 0.2; kill -KILL -${pid} 2>/dev/null || { pkill -KILL -P ${pid} 2>/dev/null; kill -KILL ${pid} 2>/dev/null; }; true`,
      { timeout_ms: 15_000 },
    )
    .catch(() => undefined);
}

async function killRecordedPid(providerSession: ProviderSession, pidFile: string): Promise<void> {
  const res = await providerSession.channel
    .run(`cat ${shq(pidFile)} 2>/dev/null || true`, { timeout_ms: 10_000 })
    .catch(() => ({ stdout: "", stderr: "", exit_code: 1 }));
  const pid = Number.parseInt(res.stdout.trim(), 10);
  if (Number.isInteger(pid) && pid > 0) {
    await killProcessGroup(providerSession, pid);
  }
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        resolve();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function buildScrubbedEnvExecCmd(scriptPath: string, stdoutFile: string, stderrFile: string): string {
  return (
    `env -i ` +
    `PATH="\${PATH:-/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}" ` +
    `HOME="\${HOME:-/root}" ` +
    `USER="\${USER:-$(id -un 2>/dev/null || echo root)}" ` +
    `TERM=dumb LANG=C.UTF-8 LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive ` +
    `bash -euo pipefail ${shq(scriptPath)} > ${shq(stdoutFile)} 2> ${shq(stderrFile)} < /dev/null`
  );
}

async function runAttachedBootstrap(ctx: {
  opts: BootstrapRunOptions;
  scriptPath: string;
  runDir: string;
  pidFile: string;
  stdoutFile: string;
  stderrFile: string;
  startedAt: number;
  timeoutMs: number;
  stderrTailBytes: number;
}): Promise<BootstrapRunResult> {
  const { opts, scriptPath, runDir, pidFile, stdoutFile, stderrFile, startedAt, timeoutMs, stderrTailBytes } = ctx;
  const tickLoop =
    `trap 'kill $sp 2>/dev/null; exit 0' TERM INT; ` +
    `while true; do printf '.\\n'; sleep 10 >/dev/null 2>&1 & sp=$!; wait $sp || true; done`;
  const runEnvCmd =
    `${buildScrubbedEnvExecCmd(scriptPath, stdoutFile, stderrFile)} & ` +
    `_cac_pid=$!; echo $_cac_pid > ${shq(pidFile)}; ` +
    `set +e; wait $_cac_pid; _cac_rc=$?; ` +
    `kill $_cac_tick 2>/dev/null || true; wait $_cac_tick 2>/dev/null || true; ` +
    `exit $_cac_rc`;
  const attachedCmd =
    `mkdir -p ${shq(runDir)} && chmod 700 ${shq(runDir)} && { ` +
    `( ${tickLoop} ) & _cac_tick=$!; ` +
    `trap 'kill $_cac_tick 2>/dev/null || true' EXIT; ` +
    `${runEnvCmd}; }`;

  const execCtrl = new AbortController();
  let timedOut = false;
  let aborted = Boolean(opts.signal?.aborted);
  const onAbort = () => {
    aborted = true;
    execCtrl.abort();
  };
  if (opts.signal) {
    if (opts.signal.aborted) execCtrl.abort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    execCtrl.abort();
  }, timeoutMs);

  let execRes: { stdout: string; stderr: string; exit_code: number } | null = null;
  let execErr: unknown = null;
  try {
    execRes = await opts.providerSession.channel.run(attachedCmd, {
      timeout_ms: timeoutMs + 5_000,
      signal: execCtrl.signal,
    });
  } catch (err) {
    execErr = err;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }

  if (aborted || opts.signal?.aborted) {
    await killRecordedPid(opts.providerSession, pidFile);
    return {
      ok: false,
      exitCode: null,
      durationMs: Date.now() - startedAt,
      stderrTail: "",
      timedOut: false,
      aborted: true,
      error: "bootstrap aborted",
    };
  }

  if (timedOut) {
    await killRecordedPid(opts.providerSession, pidFile);
    const tail = await readRedactedTail(opts.providerSession, stderrFile, stdoutFile, stderrTailBytes);
    return {
      ok: false,
      exitCode: 124,
      durationMs: Date.now() - startedAt,
      stderrTail: tail,
      timedOut: true,
      aborted: false,
      error: `bootstrap script timed out after ${timeoutMs}ms${tail ? `: ${tail}` : ""}`,
    };
  }

  const durationMs = Date.now() - startedAt;
  if (execErr !== null || !execRes) {
    const tail = await readRedactedTail(opts.providerSession, stderrFile, stdoutFile, stderrTailBytes);
    const msg = execErr instanceof Error ? execErr.message : String(execErr ?? "unknown exec failure");
    const redactedMsg = truncateUtf8Tail(redactSecrets(msg), stderrTailBytes);
    return {
      ok: false,
      exitCode: 1,
      durationMs,
      stderrTail: tail || redactedMsg,
      timedOut: false,
      aborted: false,
      error: `bootstrap exec failed: ${redactedMsg}${tail ? `: ${tail}` : ""}`,
    };
  }

  if (execRes.exit_code === 0) {
    return {
      ok: true,
      exitCode: 0,
      durationMs,
      stderrTail: "",
      timedOut: false,
      aborted: false,
      error: null,
    };
  }

  let tail = await readRedactedTail(opts.providerSession, stderrFile, stdoutFile, stderrTailBytes);
  if (!tail) {
    const fallback = execRes.stderr.trim();
    if (fallback) tail = truncateUtf8Tail(redactSecrets(fallback), stderrTailBytes);
  }
  return {
    ok: false,
    exitCode: execRes.exit_code,
    durationMs,
    stderrTail: tail,
    timedOut: false,
    aborted: false,
    error: `bootstrap script exited ${execRes.exit_code}${tail ? `: ${tail}` : ""}`,
  };
}

async function runDetachedBootstrap(ctx: {
  opts: BootstrapRunOptions;
  scriptPath: string;
  runDir: string;
  pidFile: string;
  exitFile: string;
  stdoutFile: string;
  stderrFile: string;
  startedAt: number;
  timeoutMs: number;
  pollIntervalMs: number;
  stderrTailBytes: number;
}): Promise<BootstrapRunResult> {
  const { opts, scriptPath, runDir, pidFile, exitFile, stdoutFile, stderrFile, startedAt, timeoutMs, pollIntervalMs, stderrTailBytes } = ctx;
  const trapCmd = `[ -f ${shq(exitFile)} ] || echo $? > ${shq(exitFile)}`;
  const runEnvCmd = `${buildScrubbedEnvExecCmd(scriptPath, stdoutFile, stderrFile)}; echo $? > ${shq(exitFile)}`;
  const inner = `trap ${shq(trapCmd)} EXIT; ${runEnvCmd}`;
  const spawnCmd =
    `mkdir -p ${shq(runDir)} && chmod 700 ${shq(runDir)} && { ` +
    `setsid bash -c ${shq(inner)} >/dev/null 2>&1 < /dev/null & ` +
    `echo $! > ${shq(pidFile)} && cat ${shq(pidFile)}; }`;

  const spawnRes = await opts.providerSession.channel.run(spawnCmd, { timeout_ms: 15_000 });
  if (spawnRes.exit_code !== 0) {
    const detail = truncateUtf8Tail(redactSecrets(spawnRes.stderr.trim() || spawnRes.stdout.trim()), stderrTailBytes);
    return {
      ok: false,
      exitCode: spawnRes.exit_code,
      durationMs: Date.now() - startedAt,
      stderrTail: detail,
      timedOut: false,
      aborted: false,
      error: `failed to launch bootstrap runner: ${detail || `exit ${spawnRes.exit_code}`}`,
    };
  }

  const pid = Number.parseInt(spawnRes.stdout.trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) {
    return {
      ok: false,
      exitCode: 1,
      durationMs: Date.now() - startedAt,
      stderrTail: "",
      timedOut: false,
      aborted: false,
      error: `bootstrap runner returned invalid pid: ${spawnRes.stdout.trim()}`,
    };
  }

  let consecutivePollErrors = 0;
  while (true) {
    if (opts.signal?.aborted) {
      await killProcessGroup(opts.providerSession, pid);
      return {
        ok: false,
        exitCode: null,
        durationMs: Date.now() - startedAt,
        stderrTail: "",
        timedOut: false,
        aborted: true,
        error: "bootstrap aborted",
      };
    }

    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) {
      await killProcessGroup(opts.providerSession, pid);
      const tail = await readRedactedTail(opts.providerSession, stderrFile, stdoutFile, stderrTailBytes);
      const msg = `bootstrap script timed out after ${timeoutMs}ms${tail ? `: ${tail}` : ""}`;
      return {
        ok: false,
        exitCode: 124,
        durationMs: Date.now() - startedAt,
        stderrTail: tail,
        timedOut: true,
        aborted: false,
        error: msg,
      };
    }

    let statusText = "";
    try {
      const pollRes = await opts.providerSession.channel.run(
        `if [ -f ${shq(exitFile)} ]; then echo "EXIT $(cat ${shq(exitFile)})"; ` +
          `elif kill -0 ${pid} 2>/dev/null; then echo RUNNING; else echo GONE; fi`,
        { timeout_ms: 15_000 },
      );
      if (pollRes.exit_code === 0) {
        consecutivePollErrors = 0;
        statusText = pollRes.stdout.trim();
      } else {
        consecutivePollErrors += 1;
      }
    } catch {
      consecutivePollErrors += 1;
    }

    if (consecutivePollErrors >= 3) {
      await killProcessGroup(opts.providerSession, pid);
      const tail = await readRedactedTail(opts.providerSession, stderrFile, stdoutFile, stderrTailBytes);
      return {
        ok: false,
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        stderrTail: tail,
        timedOut: false,
        aborted: false,
        error: `bootstrap runner status poll failed repeatedly${tail ? `: ${tail}` : ""}`,
      };
    }

    if (statusText.startsWith("EXIT")) {
      const parsedCode = Number.parseInt(statusText.slice(5).trim(), 10);
      const exitCode = Number.isInteger(parsedCode) ? parsedCode : 1;
      const durationMs = Date.now() - startedAt;
      if (exitCode === 0) {
        return {
          ok: true,
          exitCode: 0,
          durationMs,
          stderrTail: "",
          timedOut: false,
          aborted: false,
          error: null,
        };
      }
      const tail = await readRedactedTail(opts.providerSession, stderrFile, stdoutFile, stderrTailBytes);
      return {
        ok: false,
        exitCode,
        durationMs,
        stderrTail: tail,
        timedOut: false,
        aborted: false,
        error: `bootstrap script exited ${exitCode}${tail ? `: ${tail}` : ""}`,
      };
    }

    if (statusText === "GONE") {
      const durationMs = Date.now() - startedAt;
      const tail = await readRedactedTail(opts.providerSession, stderrFile, stdoutFile, stderrTailBytes);
      return {
        ok: false,
        exitCode: null,
        durationMs,
        stderrTail: tail,
        timedOut: false,
        aborted: false,
        error: `bootstrap runner exited without writing an exit code${tail ? `: ${tail}` : ""}`,
      };
    }

    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining > 0) {
      await sleepMs(Math.min(pollIntervalMs, remaining), opts.signal);
    }
  }
}

export async function runBootstrapScript(opts: BootstrapRunOptions): Promise<BootstrapRunResult> {
  const actualSha = sha256Hex(opts.script);
  if (actualSha !== opts.expectedSha256) {
    throw new Error(
      `bootstrap script sha256 mismatch: expected ${opts.expectedSha256}, got ${actualSha}`,
    );
  }

  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_BOOTSTRAP_TIMEOUT_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_BOOTSTRAP_POLL_MS;
  const stderrTailBytes = opts.stderrTailBytes ?? DEFAULT_STDERR_TAIL_BYTES;
  const safeNonce = opts.nonce.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "run";

  const scriptPath = opts.providerSession.bootstrapFilesDelivered
    ? opts.bootstrapFile.path
    : await opts.provider.writeBootstrapFile(opts.providerSession, opts.bootstrapFile);

  const runDir = `${pathPosix.dirname(scriptPath)}/.cac-bs-${safeNonce}`;
  const pidFile = `${runDir}/pid`;
  const exitFile = `${runDir}/exit`;
  const stdoutFile = `${runDir}/stdout`;
  const stderrFile = `${runDir}/stderr`;

  try {
    if (opts.signal?.aborted) {
      return {
        ok: false,
        exitCode: null,
        durationMs: Date.now() - startedAt,
        stderrTail: "",
        timedOut: false,
        aborted: true,
        error: "bootstrap aborted before start",
      };
    }

    const strategy = opts.provider.bootstrapStrategy ?? "detached";
    if (strategy === "attached") {
      return await runAttachedBootstrap({
        opts,
        scriptPath,
        runDir,
        pidFile,
        stdoutFile,
        stderrFile,
        startedAt,
        timeoutMs,
        stderrTailBytes,
      });
    }

    return await runDetachedBootstrap({
      opts,
      scriptPath,
      runDir,
      pidFile,
      exitFile,
      stdoutFile,
      stderrFile,
      startedAt,
      timeoutMs,
      pollIntervalMs,
      stderrTailBytes,
    });
  } finally {
    await opts.providerSession.channel
      .run(`rm -rf -- ${shq(scriptPath)} ${shq(runDir)}`, { timeout_ms: 15_000 })
      .catch(() => undefined);
  }
}
