// Shared git-capture primitives for settle-time diffs (ENC-1013) and
// live working diffs (ENC-1066): baseline SHA shape, a budgeted
// channel runner, and UTF-8 head truncation.

import type { ExecChannel } from "./channel.js";
import type { ExecResult } from "./types.js";

export const BASELINE_SHA_RE = /^[0-9a-f]{7,64}$/;

export function isValidBaselineSha(value: string): boolean {
  return BASELINE_SHA_RE.test(value);
}

export interface GitCaptureBudget {
  remaining(): number;
  run(command: string): Promise<ExecResult>;
  close(): void;
}

/** One AbortController budget shared by every git command in a capture. */
export function createGitCaptureBudget(channel: ExecChannel, timeoutMs: number): GitCaptureBudget {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  return {
    remaining: () => Math.max(1, timeoutMs - (Date.now() - startedAt)),
    run: (command: string) =>
      channel.run(command, {
        timeout_ms: Math.max(1, timeoutMs - (Date.now() - startedAt)),
        signal: controller.signal,
      }),
    close: () => clearTimeout(timer),
  };
}

/** Truncate UTF-8 text to `maxBytes`, reporting whether any bytes were dropped. */
export function truncateUtf8Head(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  return { text: bytes.subarray(0, maxBytes).toString("utf8"), truncated: true };
}
