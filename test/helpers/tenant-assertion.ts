// Shared gateway tenant-assertion fixtures (ENC-1031): the HMAC signer
// the cacGateway side uses, crafted here for tests. One copy for every
// suite so the fixture tracks the assertion format in a single place.

import { createHmac, randomUUID } from "node:crypto";
import { CAC_ASSERTION_AUDIENCE, CAC_ASSERTION_TTL_MS } from "../../src/tenant-assertion.js";

export const TEST_ASSERTION_SECRET = "test-assertion-secret-current";
export const TEST_ASSERTION_SECRET_PREVIOUS = "test-assertion-secret-previous";

export function base64UrlEncode(data: string | Buffer): string {
  const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Crafts an assertion token the way the gateway's signer does (test fixtures only). */
export function craftAssertion(opts: {
  kid?: string;
  secret?: string;
  sub: string;
  aud?: string;
  iat?: number;
  exp?: number;
  jti?: string;
}): string {
  const now = Date.now();
  const header = base64UrlEncode(
    JSON.stringify({ alg: "HS256", typ: "cac-assertion", kid: opts.kid ?? "k1" }),
  );
  const payload = base64UrlEncode(
    JSON.stringify({
      sub: opts.sub,
      aud: opts.aud ?? CAC_ASSERTION_AUDIENCE,
      iat: opts.iat ?? now,
      exp: opts.exp ?? now + CAC_ASSERTION_TTL_MS,
      jti: opts.jti ?? randomUUID(),
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = createHmac("sha256", opts.secret ?? TEST_ASSERTION_SECRET)
    .update(signingInput, "utf8")
    .digest();
  return `${signingInput}.${base64UrlEncode(signature)}`;
}
