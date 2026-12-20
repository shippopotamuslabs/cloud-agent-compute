// Shared cookie reader: one implementation for the dashboard and
// the OIDC routes, with percent-decoding and a raw fallback for
// malformed escapes.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { cookieValue } from "../src/cookies.js";

function req(cookie?: string): IncomingMessage {
  return { headers: cookie === undefined ? {} : { cookie } } as unknown as IncomingMessage;
}

test("cookieValue: reads a named cookie among several", () => {
  assert.equal(cookieValue(req("a=1; cac_oidc_tx=tx-123; b=2"), "cac_oidc_tx"), "tx-123");
  assert.equal(cookieValue(req("a=1"), "cac_oidc_tx"), null);
  assert.equal(cookieValue(req(), "cac_oidc_tx"), null);
  assert.equal(cookieValue(req("cac_oidc_tx="), "cac_oidc_tx"), null);
});

test("cookieValue: percent-decodes values and keeps equals signs", () => {
  assert.equal(cookieValue(req("cac_oidc_tx=a%3Db%26c"), "cac_oidc_tx"), "a=b&c");
  assert.equal(cookieValue(req("cac_oidc_tx=a=b=c"), "cac_oidc_tx"), "a=b=c");
});

test("cookieValue: a malformed percent escape falls back to the raw value", () => {
  assert.equal(cookieValue(req("cac_oidc_tx=%E0%A4%A"), "cac_oidc_tx"), "%E0%A4%A");
});
