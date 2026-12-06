// Auth failure throttle for the daemon's two credential gates (dashboard
// password, MCP bearer). Before this, both gates accepted unlimited
// guesses at full speed. The throttle is deliberately simple: in-memory
// per-client failure counts with exponential backoff, reset on success.
// It is not a lockout (a legitimate user who mistypes is only delayed,
// never denied) and it keeps no state across restarts.
//
// The client key uses the first X-Forwarded-For hop when present: behind
// Fly's proxy every request's socket address is the proxy itself, so
// keying on the socket would throttle all clients as one. XFF is set by
// the proxy; direct-to-process callers (loopback dev) fall back to the
// socket address.

import type { IncomingMessage } from "node:http";

export interface AuthThrottleOptions {
  /** Failures tolerated before delays begin. */
  threshold?: number;
  /** Delay at the threshold failure; doubles per further failure. */
  baseMs?: number;
  /** Delay ceiling. */
  maxMs?: number;
  /** Clock override for tests. */
  now?: () => number;
}

export class AuthThrottle {
  private failures = new Map<string, number>();
  private readonly threshold: number;
  private readonly baseMs: number;
  private readonly maxMs: number;

  constructor(opts: AuthThrottleOptions = {}) {
    this.threshold = opts.threshold ?? 5;
    this.baseMs = opts.baseMs ?? 250;
    this.maxMs = opts.maxMs ?? 30_000;
  }

  /**
   * Record one failed attempt for `key` and return how many ms the caller
   * should wait before responding (0 while under the threshold).
   */
  recordFailure(key: string): number {
    const count = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, count);
    if (count < this.threshold) return 0;
    return Math.min(this.baseMs * 2 ** (count - this.threshold), this.maxMs);
  }

  /** A successful auth clears the client's failure history. */
  recordSuccess(key: string): void {
    this.failures.delete(key);
  }
}

/** Stable per-client key for one credential domain ("dashboard" / "mcp"). */
export function clientKey(req: IncomingMessage, domain: string): string {
  const xff = req.headers["x-forwarded-for"];
  const firstHop = (Array.isArray(xff) ? xff[0] : (xff ?? "")).split(",")[0].trim();
  return `${domain}:${firstHop || req.socket.remoteAddress || "unknown"}`;
}

export function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}
