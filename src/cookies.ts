// Shared request cookie reader for the dashboard surfaces.
//
// One implementation for every route group: the value is
// percent-decoded (session and transaction ids are written plain,
// but a cookie written by any other path may arrive encoded), and a
// malformed percent escape falls back to the raw value instead of
// throwing the request away.

import type { IncomingMessage } from "node:http";

/** The named cookie's decoded value, or null when it is absent or empty. */
export function cookieValue(req: IncomingMessage, name: string): string | null {
  const cookie = req.headers.cookie;
  if (!cookie) return null;
  for (const part of cookie.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) {
      const raw = rest.join("=");
      if (!raw) return null;
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}
