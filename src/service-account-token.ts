// Shared Google service-account token minting (ENC-807/ENC-811): one
// RS256 jwt-bearer exchange for every caller, so PEM normalization,
// signing, caching, and expiry fixes land in exactly one place. Each
// caller keeps its own credential and its own claim set; this module
// only owns the mechanics.

import { constants, createSign } from "node:crypto";
import { normalizePem } from "./vault.js";

export function base64urlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function signServiceAccountJwt(args: {
  clientEmail: string; privateKeyPem: string; tokenUrl: string;
  claims: Record<string, unknown>; nowMs: number;
}): string {
  const nowSec = Math.floor(args.nowMs / 1000);
  const header = base64urlJson({ alg: "RS256", typ: "JWT" });
  const payload = base64urlJson({
    iss: args.clientEmail, aud: args.tokenUrl,
    iat: nowSec, exp: nowSec + 3600, ...args.claims,
  });
  const data = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256").update(data)
    .sign({ key: normalizePem(args.privateKeyPem), padding: constants.RSA_PKCS1_PADDING })
    .toString("base64url");
  return `${data}.${signature}`;
}

export class TokenExchangeError extends Error {
  constructor(readonly status: number | null) {
    super(`token exchange failed${status !== null ? `: HTTP ${status}` : ""}`);
    this.name = "TokenExchangeError";
  }
}

/** POST one signed assertion to the token endpoint and return the
 * named token field from the JSON reply. Throws TokenExchangeError. */
export async function exchangeServiceAccountJwt(args: {
  tokenUrl: string; assertion: string; field: "access_token" | "id_token";
  fetchFn: typeof fetch;
}): Promise<{ token: string; expiresInSec: number }> {
  let res: Response;
  try {
    res = await args.fetchFn(args.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: args.assertion,
      }).toString(),
    });
  } catch { throw new TokenExchangeError(null); }
  if (res.status !== 200) throw new TokenExchangeError(res.status);
  const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const token = parsed?.[args.field];
  if (typeof token !== "string" || token === "") throw new TokenExchangeError(res.status);
  const expires = parsed?.expires_in;
  return { token, expiresInSec: typeof expires === "number" && expires > 0 ? expires : 3600 };
}

/** Cached, inflight-deduped token source over one mint function. */
export class CachedTokenSource {
  private cached: { token: string; expiresAt: number } | null = null;
  private inflight: Promise<string> | null = null;
  constructor(
    private mintFn: () => Promise<{ token: string; expiresInSec: number }>,
    private now: () => number,
    private marginMs = 60_000,
  ) {}
  async getToken(): Promise<string> {
    if (this.cached && this.cached.expiresAt > this.now()) return this.cached.token;
    if (!this.inflight) {
      this.inflight = this.mintFn()
        .then(({ token, expiresInSec }) => {
          this.cached = { token, expiresAt: this.now() + expiresInSec * 1000 - this.marginMs };
          return token;
        })
        .finally(() => { this.inflight = null; });
    }
    return this.inflight;
  }
}
