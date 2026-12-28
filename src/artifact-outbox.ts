// Session artifact outbox convention (CAC-94).
//
// Single source of truth for the workspace directory where a session places
// files the user should keep. Everything inside this directory transfers
// unconditionally at session end; everything outside it stays temporary.

import { posix } from "node:path";

/** Relative directory inside every run session workspace holding files the user should keep. */
export const SESSION_OUTBOX_DIR = "outbox" as const;

/**
 * A custody filename is a relative POSIX path with no empty, `.`,
 * or `..` segment, no absolute prefix, no backslash, and no NUL.
 * Spaces and other ordinary filename bytes stay legal. This leaf
 * module stays dependency-free so every consumer shares one
 * definition (CAC-95 review round 4).
 */
export function isValidCapturedArtifactFilename(filename: string): boolean {
  if (filename.length === 0 || filename.startsWith("/") || filename.includes("\\") || filename.includes("\0")) {
    return false;
  }
  return filename.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/** Git pathspec magic excluding the session outbox from a diff scope. */
export function outboxExcludePathspec(): string {
  return `:(exclude)${SESSION_OUTBOX_DIR}`;
}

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
