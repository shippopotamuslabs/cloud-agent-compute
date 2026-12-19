// Pinned Firebase SDK store: upstream bytes serve only when their
// SHA-256 matches the pin, the auth module's app import is rewritten
// to this origin, and every failure mode serves nothing.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  FIREBASE_SDK_UPSTREAM_BASE,
  createFirebaseSdkStore,
  type FirebaseSdkFile,
} from "../src/firebase-sdk.js";

const APP_SOURCE = "export const app = 1;\n";
const AUTH_SOURCE = `import { app } from "${FIREBASE_SDK_UPSTREAM_BASE}/firebase-app.js";\nexport const auth = app;\n`;

function pin(name: string, source: string): FirebaseSdkFile {
  return { name, sha256: createHash("sha256").update(source).digest("hex") };
}

const FILES = [pin("firebase-app.js", APP_SOURCE), pin("firebase-auth.js", AUTH_SOURCE)];

function fakeFetch(sources: Record<string, string>, counter?: { calls: number }): typeof fetch {
  return (async (input: string | URL) => {
    if (counter) counter.calls += 1;
    const url = String(input);
    const name = url.slice(url.lastIndexOf("/") + 1);
    const source = sources[name];
    if (source === undefined) return new Response("missing", { status: 404 });
    return new Response(source, { status: 200 });
  }) as typeof fetch;
}

test("firebase sdk store: serves hash-verified modules and rewrites the auth import", async () => {
  const store = createFirebaseSdkStore({
    files: FILES,
    fetchImpl: fakeFetch({ "firebase-app.js": APP_SOURCE, "firebase-auth.js": AUTH_SOURCE }),
  });
  assert.equal(await store.getModule("firebase-app.js"), APP_SOURCE);
  const auth = await store.getModule("firebase-auth.js");
  assert.ok(auth !== null);
  assert.match(auth, /from "\/assets\/firebase\/firebase-app\.js"/);
  assert.doesNotMatch(auth, /gstatic\.com/);
});

test("firebase sdk store: a hash mismatch serves nothing", async () => {
  const store = createFirebaseSdkStore({
    files: FILES,
    fetchImpl: fakeFetch({ "firebase-app.js": "tampered bytes", "firebase-auth.js": AUTH_SOURCE }),
  });
  assert.equal(await store.getModule("firebase-app.js"), null);
});

test("firebase sdk store: upstream failure and unknown modules serve nothing", async () => {
  const store = createFirebaseSdkStore({ files: FILES, fetchImpl: fakeFetch({}) });
  assert.equal(await store.getModule("firebase-app.js"), null);
  assert.equal(await store.getModule("firebase-database.js"), null);
  assert.equal(await store.getModule("../firebase-app.js"), null);
});

test("firebase sdk store: a failed load is evicted and the next request retries", async () => {
  const counter = { calls: 0 };
  let available = false;
  const flakyFetch = (async (input: string | URL) => {
    counter.calls += 1;
    if (!available) return new Response("upstream down", { status: 503 });
    const url = String(input);
    const name = url.slice(url.lastIndexOf("/") + 1);
    return new Response(name === "firebase-app.js" ? APP_SOURCE : AUTH_SOURCE, { status: 200 });
  }) as typeof fetch;
  const store = createFirebaseSdkStore({ files: FILES, fetchImpl: flakyFetch });
  assert.equal(await store.getModule("firebase-app.js"), null);
  available = true;
  assert.equal(await store.getModule("firebase-app.js"), APP_SOURCE);
  assert.equal(counter.calls, 2);
  // The recovered module caches normally after the retry.
  assert.equal(await store.getModule("firebase-app.js"), APP_SOURCE);
  assert.equal(counter.calls, 2);
});

test("firebase sdk store: a rejecting fetch is evicted and the next request retries", async () => {
  let calls = 0;
  const rejectingThenOk = (async () => {
    calls += 1;
    if (calls === 1) throw new Error("network reset");
    return new Response(APP_SOURCE, { status: 200 });
  }) as typeof fetch;
  const store = createFirebaseSdkStore({ files: FILES, fetchImpl: rejectingThenOk });
  assert.equal(await store.getModule("firebase-app.js"), null);
  assert.equal(await store.getModule("firebase-app.js"), APP_SOURCE);
  assert.equal(calls, 2);
});

test("firebase sdk store: verified modules are fetched once and cached", async () => {
  const counter = { calls: 0 };
  const store = createFirebaseSdkStore({
    files: FILES,
    fetchImpl: fakeFetch({ "firebase-app.js": APP_SOURCE }, counter),
  });
  assert.equal(await store.getModule("firebase-app.js"), APP_SOURCE);
  assert.equal(await store.getModule("firebase-app.js"), APP_SOURCE);
  assert.equal(counter.calls, 1);
});
