// Shared Firebase-auth test scaffolding (ENC-800/801/803/804/805 suites).
// One RSA keypair per test process, a JWKS carrying its public half, and
// RS256 token minting against the stubbed verifier. Real crypto, no network.

import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { FirebaseIdTokenVerifier, type FirebaseJwk } from "../../src/firebase-auth.js";

export const TEST_FIREBASE_PROJECT = "enclave-497101";
export const TEST_FIREBASE_KID = "test-kid";
export const TEST_OWNER_TENANT = "owner-tenant";
export const TEST_PASSWORD = "owner-password-123";
export const TEST_WAKE_TOKEN = "wake-machine-token-abc";

export const testKeyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const testPublicKey = testKeyPair.publicKey;
export const testPrivateKey = testKeyPair.privateKey;

export const testJwk: FirebaseJwk = {
  ...(testPublicKey.export({ format: "jwk", type: "public" }) as unknown as FirebaseJwk),
  kid: TEST_FIREBASE_KID,
};

export function b64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

export interface MakeTestTokenOptions {
  key?: KeyObject;
  /** Extra/overriding payload claims, spread after the defaults. */
  payload?: Record<string, unknown>;
}

/** Mint a Firebase-shaped RS256 ID token for `sub` (the tenant uid). */
export function makeToken(sub: string, opts: MakeTestTokenOptions = {}): string {
  const nowS = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: TEST_FIREBASE_KID };
  const payload = {
    sub,
    iss: `https://securetoken.google.com/${TEST_FIREBASE_PROJECT}`,
    aud: TEST_FIREBASE_PROJECT,
    exp: nowS + 3600,
    iat: nowS - 10,
    ...opts.payload,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signer = createSign("RSA-SHA256");
  signer.update(input, "ascii");
  return `${input}.${signer.sign(opts.key ?? testPrivateKey).toString("base64url")}`;
}

/**
 * Claims-first variant for suites that mint by payload override (for
 * example an expired token) rather than by subject. `sub` defaults to
 * the caller-supplied subject; an explicit `sub` claim wins over it,
 * matching the spread order of the suites this replaces.
 */
export function makeTokenWithClaims(
  claims: Record<string, unknown> = {},
  opts: { key?: KeyObject; sub?: string } = {},
): string {
  return makeToken(opts.sub ?? "", { key: opts.key, payload: claims });
}

export async function testFetchJwks(): Promise<{ keys: FirebaseJwk[]; maxAgeSec: number }> {
  return { keys: [testJwk], maxAgeSec: 3600 };
}

type JwksFetcher = () => Promise<{ keys: FirebaseJwk[]; maxAgeSec?: number }>;

/** Verifier stubbed to the shared keypair; pass a fetcher to vary the JWKS answer. */
export function makeTestVerifier(fetchJwks: JwksFetcher = testFetchJwks): FirebaseIdTokenVerifier {
  return new FirebaseIdTokenVerifier({ projectId: TEST_FIREBASE_PROJECT, fetchJwks });
}
