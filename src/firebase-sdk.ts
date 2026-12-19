// Pinned Firebase web SDK modules for the dashboard login page.
//
// The login page needs the Firebase app and auth modules in the
// browser. Loading them straight from Google's CDN would execute
// third-party bytes in the dashboard origin with no integrity check,
// on the same page as the dashboard password form. Instead the
// daemon fetches the pinned release once, verifies the SHA-256 of
// the exact upstream bytes against the pins below, and serves the
// modules from its own origin; a mismatch or a failed fetch serves
// nothing, and Google sign-in degrades while the password login
// keeps working. The auth module's single import (the app module's
// CDN URL) is rewritten to the same-origin path on the verified
// bytes, so the browser never leaves this origin for SDK code.
//
// Upgrading the SDK: bump FIREBASE_SDK_VERSION, refresh both pins
// from the new upstream files, and re-check the auth module's
// import specifier still names the app module's CDN URL.

import { createHash } from "node:crypto";

export const FIREBASE_SDK_VERSION = "11.3.1";
export const FIREBASE_SDK_UPSTREAM_BASE = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}`;
export const FIREBASE_SDK_ASSET_BASE = "/assets/firebase";

export interface FirebaseSdkFile {
  name: string;
  sha256: string;
}

export const FIREBASE_SDK_FILES: readonly FirebaseSdkFile[] = [
  { name: "firebase-app.js", sha256: "e92a876a887252a3bbfe0a7f547f403a9d143816df67a3cd983d2b95c57bec6c" },
  { name: "firebase-auth.js", sha256: "13d2b09f0c71b9785925bd36ed41f48b6362fc2a0566fa8e7167868b24d5ffad" },
];

export interface FirebaseSdkStore {
  /** Verified module source for a pinned file, or null when the
   * upstream bytes are unavailable or fail verification. */
  getModule(name: string): Promise<string | null>;
}

export function createFirebaseSdkStore(deps?: {
  fetchImpl?: typeof fetch;
  /** Pin set override, for tests. Production uses FIREBASE_SDK_FILES. */
  files?: readonly FirebaseSdkFile[];
}): FirebaseSdkStore {
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const files = deps?.files ?? FIREBASE_SDK_FILES;
  const cache = new Map<string, Promise<string | null>>();
  async function load(file: FirebaseSdkFile): Promise<string | null> {
    try {
      const res = await fetchImpl(`${FIREBASE_SDK_UPSTREAM_BASE}/${file.name}`);
      if (!res.ok) return null;
      const bytes = Buffer.from(await res.arrayBuffer());
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (digest !== file.sha256) return null;
      let source = bytes.toString("utf8");
      if (file.name === "firebase-auth.js") {
        source = source.replaceAll(
          `${FIREBASE_SDK_UPSTREAM_BASE}/firebase-app.js`,
          `${FIREBASE_SDK_ASSET_BASE}/firebase-app.js`,
        );
      }
      return source;
    } catch {
      return null;
    }
  }
  return {
    getModule(name: string): Promise<string | null> {
      const file = files.find((f) => f.name === name);
      if (!file) return Promise.resolve(null);
      let pending = cache.get(file.name);
      if (!pending) {
        pending = load(file);
        cache.set(file.name, pending);
        // A failed load serves nothing for this request only. Evict
        // the entry once it settles null (or, defensively, rejects)
        // so the next request retries the upstream fetch instead of
        // replaying the failure until the daemon restarts.
        const evictIfCurrent = () => {
          if (cache.get(file.name) === pending) cache.delete(file.name);
        };
        void pending.then((source) => {
          if (source === null) evictIfCurrent();
        }, evictIfCurrent);
      }
      return pending;
    },
  };
}
