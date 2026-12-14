// ENC-800: zero-dependency Firebase ID-token verification.
// Real RSA crypto, stubbed JWKS, no network. Cases pin each rejection
// reason, the RS256-only rule, strict expiry, JWKS caching, and the
// rate-limited refresh rule for unknown kids.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  FirebaseAuthError,
  FirebaseIdTokenVerifier,
  verifyFirebaseIdToken,
  type FirebaseJwk,
} from "../src/firebase-auth.js";
import { principalFromFirebaseClaims } from "../src/principal.js";

const PROJECT = "enclave-497101";
const KID = "test-kid";
const UID = "uid-tenant-1";
const NOW_MS = 1_700_000_000_000;
const NOW_S = NOW_MS / 1000;

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });

const jwk: FirebaseJwk = {
  ...(publicKey.export({ format: "jwk", type: "public" }) as unknown as FirebaseJwk),
  kid: KID,
};

function b64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function makeToken(
  payloadOverrides: Record<string, unknown> = {},
  opts: { key?: KeyObject; header?: Record<string, unknown>; signWithHmac?: boolean } = {},
): string {
  const header = { alg: "RS256", typ: "JWT", kid: KID, ...opts.header };
  const payload = {
    sub: UID,
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    exp: NOW_S + 3600,
    iat: NOW_S - 10,
    auth_time: NOW_S - 10,
    email: "user@example.com",
    email_verified: true,
    ...payloadOverrides,
  };
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const input = `${h}.${p}`;
  let signature: string;
  if (opts.signWithHmac) {
    signature = createHmac("sha256", "fake-hmac-secret").update(input, "ascii").digest("base64url");
  } else {
    const signer = createSign("RSA-SHA256");
    signer.update(input, "ascii");
    signature = signer.sign(opts.key ?? privateKey).toString("base64url");
  }
  return `${input}.${signature}`;
}

function makeVerifier(fetchJwks?: () => Promise<{ keys: FirebaseJwk[]; maxAgeSec?: number }>) {
  return new FirebaseIdTokenVerifier({
    projectId: PROJECT,
    fetchJwks: fetchJwks ?? (async () => ({ keys: [jwk], maxAgeSec: 3600 })),
    now: () => NOW_MS,
  });
}

async function rejectsWithReason(promise: Promise<unknown>, reason: string): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof FirebaseAuthError, `expected FirebaseAuthError, got ${String(err)}`);
    assert.equal(err.reason, reason);
    assert.equal(err.message, `firebase token rejected (${reason})`);
    return true;
  });
}

test("firebase-auth: valid token verifies, claims pass through, tenant principal resolves from sub", async () => {
  let fetches = 0;
  const verifier = makeVerifier(async () => {
    fetches += 1;
    return { keys: [jwk], maxAgeSec: 3600 };
  });
  const token = makeToken();
  const claims = await verifier.verify(token);
  assert.equal(claims.sub, UID);
  assert.equal(claims.iss, `https://securetoken.google.com/${PROJECT}`);
  assert.equal(claims.aud, PROJECT);
  assert.equal(claims.email, "user@example.com");
  assert.equal(claims.email_verified, true);
  assert.equal(claims.exp, NOW_S + 3600);

  // Second verify hits the JWKS cache, not the fetcher.
  await verifier.verify(token);
  assert.equal(fetches, 1);

  // The one-shot exported function agrees.
  const oneShot = await verifyFirebaseIdToken(token, {
    projectId: PROJECT,
    fetchJwks: async () => ({ keys: [jwk] }),
    now: () => NOW_MS,
  });
  assert.equal(oneShot.sub, UID);

  // Tenant resolution: tenantId is the verified sub.
  const principal = principalFromFirebaseClaims(claims);
  assert.deepEqual(principal, { kind: "tenant", tenantId: UID, uid: UID });
  assert.deepEqual(await verifier.verifyToPrincipal(token), {
    kind: "tenant",
    tenantId: UID,
    uid: UID,
  });
});

test("firebase-auth: expired tokens reject as expired, strictly at exp", async () => {
  const verifier = makeVerifier();
  await rejectsWithReason(verifier.verify(makeToken({ exp: NOW_S - 10 })), "expired");
  // exp*1000 exactly equal to now is expired (no skew allowance on exp).
  await rejectsWithReason(verifier.verify(makeToken({ exp: NOW_S })), "expired");
});

test("firebase-auth: wrong audience and wrong issuer reject distinctly", async () => {
  const verifier = makeVerifier();
  await rejectsWithReason(verifier.verify(makeToken({ aud: "other-project" })), "wrong-audience");
  await rejectsWithReason(
    verifier.verify(makeToken({ iss: "https://securetoken.google.com/other-project" })),
    "wrong-issuer",
  );
});

test("firebase-auth: forged signature (second keypair) rejects as bad-signature", async () => {
  const verifier = makeVerifier();
  await rejectsWithReason(
    verifier.verify(makeToken({}, { key: other.privateKey })),
    "bad-signature",
  );
});

test("firebase-auth: alg none and alg HS256 reject as bad-alg before any key work", async () => {
  let fetches = 0;
  const verifier = makeVerifier(async () => {
    fetches += 1;
    return { keys: [jwk] };
  });
  const noneToken = makeToken({}, { header: { alg: "none" } });
  await rejectsWithReason(verifier.verify(noneToken), "bad-alg");
  // The canonical none shape has an empty signature part: still bad-alg.
  const [nh, np] = noneToken.split(".");
  await rejectsWithReason(verifier.verify(`${nh}.${np}.`), "bad-alg");
  const hsToken = makeToken({}, { header: { alg: "HS256" }, signWithHmac: true });
  await rejectsWithReason(verifier.verify(hsToken), "bad-alg");
  assert.equal(fetches, 0, "alg rejection happens before JWKS/key work");
});

test("firebase-auth: unknown kid refreshes JWKS exactly once, then rejects", async () => {
  let fetches = 0;
  let nowMs = NOW_MS;
  const verifier = new FirebaseIdTokenVerifier({
    projectId: PROJECT,
    fetchJwks: async () => {
      fetches += 1;
      return { keys: [jwk], maxAgeSec: 3600 };
    },
    now: () => nowMs,
  });
  // Warm the cache with the known kid.
  await verifier.verify(makeToken());
  assert.equal(fetches, 1);
  // Advance past the minimum refresh interval so the unknown kid may refresh.
  nowMs += 60_000;
  // A token naming an unknown kid triggers exactly one refresh, then fails.
  const unknownKidToken = makeToken({}, { header: { kid: "other-kid" } });
  await rejectsWithReason(verifier.verify(unknownKidToken), "unknown-kid");
  assert.equal(fetches, 2, "exactly one refresh for the unknown kid");
});

test("firebase-auth: unknown-kid refreshes are rate-limited while cache is fresh", async () => {
  let fetches = 0;
  const verifier = makeVerifier(async () => {
    fetches += 1;
    return { keys: [jwk], maxAgeSec: 3600 };
  });
  // Cold start: first unknown kid does exactly one refresh, then rejects.
  await rejectsWithReason(
    verifier.verify(makeToken({}, { header: { kid: "unknown-1" } })),
    "unknown-kid",
  );
  assert.equal(fetches, 1, "cold-start unknown kid does exactly one refresh");
  // Second unknown kid while the cache is fresh: no fetch, same rejection.
  await rejectsWithReason(
    verifier.verify(makeToken({}, { header: { kid: "unknown-2" } })),
    "unknown-kid",
  );
  assert.equal(fetches, 1, "unknown kid within the interval does not fetch");
  // Known kid from the fresh cache still verifies with zero extra fetches.
  await verifier.verify(makeToken());
  assert.equal(fetches, 1, "known kid hits the fresh cache");
});

test("firebase-auth: unknown kid refreshes again after the minimum interval", async () => {
  let fetches = 0;
  let nowMs = NOW_MS;
  const verifier = new FirebaseIdTokenVerifier({
    projectId: PROJECT,
    fetchJwks: async () => {
      fetches += 1;
      return { keys: [jwk], maxAgeSec: 3600 };
    },
    now: () => nowMs,
  });
  await rejectsWithReason(
    verifier.verify(makeToken({}, { header: { kid: "unknown-1" } })),
    "unknown-kid",
  );
  assert.equal(fetches, 1);
  nowMs += 60_000;
  await rejectsWithReason(
    verifier.verify(makeToken({}, { header: { kid: "unknown-2" } })),
    "unknown-kid",
  );
  assert.equal(fetches, 2, "second refresh happens after the interval");
  // Immediately again: rate-limited, no third fetch.
  await rejectsWithReason(
    verifier.verify(makeToken({}, { header: { kid: "unknown-3" } })),
    "unknown-kid",
  );
  assert.equal(fetches, 2, "no refresh before the next interval");
});

test("firebase-auth: failed JWKS refresh counts toward the rate limit", async () => {
  let fetches = 0;
  let nowMs = NOW_MS;
  let fail = false;
  const verifier = new FirebaseIdTokenVerifier({
    projectId: PROJECT,
    fetchJwks: async () => {
      fetches += 1;
      if (fail) throw new Error("network down");
      return { keys: [jwk], maxAgeSec: 3600 };
    },
    now: () => nowMs,
  });
  // Warm the cache, then advance past the interval and fail the refresh.
  await verifier.verify(makeToken());
  assert.equal(fetches, 1);
  nowMs += 60_000;
  fail = true;
  await rejectsWithReason(
    verifier.verify(makeToken({}, { header: { kid: "unknown-1" } })),
    "jwks-unavailable",
  );
  assert.equal(fetches, 2);
  // The failed attempt counts: next unknown kid rejects without fetching.
  await rejectsWithReason(
    verifier.verify(makeToken({}, { header: { kid: "unknown-2" } })),
    "unknown-kid",
  );
  assert.equal(fetches, 2, "failed refresh also starts the interval");
});

test("firebase-auth: malformed shapes reject as malformed", async () => {
  const verifier = makeVerifier();
  const [h, p, s] = makeToken().split(".");
  // Two parts only.
  await rejectsWithReason(verifier.verify(`${h}.${p}`), "malformed");
  // Bad base64url characters in the payload part.
  await rejectsWithReason(verifier.verify(`${h}.!!!.${s}`), "malformed");
  // Non-JSON payload.
  await rejectsWithReason(verifier.verify(`${h}.${b64url("not json")}.${s}`), "malformed");
  // JSON payload that is not an object.
  await rejectsWithReason(verifier.verify(`${b64url(JSON.stringify({ alg: "RS256", kid: KID }))}.${b64url("[1,2]")}.${s}`), "malformed");
  // Empty third part.
  await rejectsWithReason(verifier.verify(`${h}.${p}.`), "malformed");
});

test("firebase-auth: missing and oversize subjects reject as missing-subject", async () => {
  const verifier = makeVerifier();
  await rejectsWithReason(verifier.verify(makeToken({ sub: undefined })), "missing-subject");
  await rejectsWithReason(verifier.verify(makeToken({ sub: "" })), "missing-subject");
  await rejectsWithReason(
    verifier.verify(makeToken({ sub: "x".repeat(129) })),
    "missing-subject",
  );
});

test("firebase-auth: missing kid and future iat reject distinctly", async () => {
  const verifier = makeVerifier();
  await rejectsWithReason(verifier.verify(makeToken({}, { header: { kid: undefined } })), "missing-kid");
  await rejectsWithReason(verifier.verify(makeToken({ iat: NOW_S + 120 })), "not-yet-valid");
});

test("firebase-auth: JWKS fetch failure rejects as jwks-unavailable", async () => {
  const verifier = makeVerifier(async () => {
    throw new Error("network down");
  });
  await rejectsWithReason(verifier.verify(makeToken()), "jwks-unavailable");
});
