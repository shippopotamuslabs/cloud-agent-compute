// Dashboard password hashing (scrypt, node:crypto — zero dependencies).
//
// The dashboard's human credential is stored ONLY as a self-describing
// scrypt hash: `scrypt$N$r$p$saltB64$keyB64`. The plaintext password is
// set by the owner (see passwd-cli.ts), hashed on their own machine, and
// the hash is what gets deployed (CAC_DASHBOARD_PASSWORD_HASH). The
// daemon verifies login attempts and Bearer presentations against the
// hash; it never holds the plaintext at rest.

import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const N = 16_384;
const R = 8;
const P = 1;
const KEYLEN = 32;
const SALT_BYTES = 16;

function derive(password: string, salt: Buffer, keylen: number, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, { N: n, r, p }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  if (!password) throw new Error("password must not be empty");
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt, KEYLEN, N, R, P);
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export function isPasswordHash(value: string): boolean {
  return value.startsWith("scrypt$");
}

/** Constant-time verification; false (never throws) on malformed input. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    const parts = stored.split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") return false;
    const n = Number.parseInt(parts[1], 10);
    const r = Number.parseInt(parts[2], 10);
    const p = Number.parseInt(parts[3], 10);
    const salt = Buffer.from(parts[4], "base64");
    const expected = Buffer.from(parts[5], "base64");
    if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p) || expected.length === 0) return false;
    const actual = await derive(password, salt, expected.length, n, r, p);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
