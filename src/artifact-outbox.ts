// Session artifact outbox convention (CAC-94).
//
// Single source of truth for the workspace directory where a session places
// files the user should keep. Everything inside this directory transfers
// unconditionally at session end; everything outside it stays temporary.

import { posix } from "node:path";

/** Relative directory inside every run session workspace holding files the user should keep. */
export const SESSION_OUTBOX_DIR = "outbox" as const;

/** Absolute path of the session outbox directory inside a session workspace. */
export function sessionOutboxPath(workdir: string): string {
  if (workdir.trim().length === 0) {
    throw new Error("session workdir must be non-empty");
  }
  return posix.join(workdir, SESSION_OUTBOX_DIR);
}

/**
 * Build session guidance describing the workspace outbox contract.
 * Optionally prepends an environment description without duplicating the
 * outbox guidance when it is already present.
 */
export function buildSessionOutboxGuidance(opts?: { environmentDescription?: string | null }): string {
  const base =
    `Put every file the user should keep in ${SESSION_OUTBOX_DIR}/ inside the session workspace. ` +
    `At session end, everything in ${SESSION_OUTBOX_DIR}/ transfers to the user unconditionally. ` +
    `Files left outside ${SESSION_OUTBOX_DIR}/ stay temporary and are removed when the session ends.`;
  const envDesc = opts?.environmentDescription?.trim();
  if (!envDesc) return base;
  if (envDesc.includes(base)) return envDesc;
  return `${envDesc} ${base}`;
}
