// Shared tenant-safe VM naming (ENC-809 / ENC-987): adversarial uid
// pairs, shape invariants, and the legacy-segment fallbacks.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  legacyTenantSegment,
  providerVmNameFor,
  tenantNameSegment,
} from "../src/providers/tenant-name.js";

void test("tenant name segments stay distinct for adversarial tenant pairs", () => {
  const pairs: [string, string][] = [
    // Differ only after char 16: collided under the legacy scheme.
    ["abcdefghijklmnopAtenant001", "abcdefghijklmnopBtenant001"],
    // Case-only difference.
    ["AbCtenant000000000001x", "abctenant000000000001x"],
    // "_" vs "-" (and any punctuation) collapsed to "-" under the legacy scheme.
    ["Abc_defgh00000000001x", "abc-defgh00000000001x"],
    ["tenant-one-000000001xx", "tenant_one_000000001xx"],
  ];
  for (const [a, b] of pairs) {
    assert.notEqual(tenantNameSegment(a), tenantNameSegment(b), `segments differ for ${a} vs ${b}`);
    const sid = "12345678-abcd-4abc-8abc-0123456789ab";
    assert.notEqual(
      providerVmNameFor({ tenant_id: a, session_id: sid, environment: "default", project: "x" }),
      providerVmNameFor({ tenant_id: b, session_id: sid, environment: "default", project: "x" }),
    );
  }
  assert.equal(legacyTenantSegment(pairs[0][0]), legacyTenantSegment(pairs[0][1]));
});

void test("provider VM names satisfy the shared shape invariants", () => {
  const tenants = ["sean", "a", "x".repeat(100), "___", "!!!", "-leading-and-trailing-", "AbC_Def-123", ""];
  for (let i = 0; i < 200; i++) tenants.push(`tenant-${i}-_${i % 7}-Uid${i}`);
  for (const [idx, tenant] of tenants.entries()) {
    const sid = `00000000-0000-4000-8000-${String(idx).padStart(12, "0")}`;
    const session = providerVmNameFor({ tenant_id: tenant, session_id: sid, environment: "default", project: "x" });
    const verify = providerVmNameFor({
      tenant_id: tenant,
      session_id: sid,
      environment: "default",
      project: "x",
      purpose: "verify",
    });
    for (const name of [session, verify]) {
      assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `${name} uses only lowercase alnum/hyphen groups`);
      assert.ok(!name.includes("--"), `${name} has no double hyphen`);
      assert.ok(Buffer.byteLength(name, "utf8") <= 63, `${name} is at most 63 bytes`);
      assert.ok(name.startsWith("cac-"), `${name} starts with cac-`);
      assert.match(name, /[a-z0-9]$/, `${name} ends alphanumeric`);
    }
    assert.match(session, /^cac-[a-z0-9-]+-[a-f0-9]{16}$/);
    assert.match(verify, /^cac-[a-z0-9-]+-verify-[a-f0-9]{16}$/);
    const checkpoint = providerVmNameFor({
      tenant_id: tenant,
      session_id: sid,
      environment: "default",
      project: "x",
      purpose: "checkpoint",
    });
    assert.match(checkpoint, /^cac-[a-z0-9-]+-[a-f0-9]{16}-ckpt$/);
    assert.notEqual(checkpoint, session);
    assert.notEqual(checkpoint, verify);
    assert.notEqual(session, verify);
    assert.equal(
      providerVmNameFor({ tenant_id: tenant, session_id: sid, environment: "default", project: "x" }),
      session,
    );
  }
  assert.ok(tenantNameSegment("___").startsWith("t-"));
  assert.ok(tenantNameSegment("").startsWith("t-"));
  assert.equal(legacyTenantSegment(""), "");
  assert.equal(legacyTenantSegment("", "default"), "default");
  assert.equal(legacyTenantSegment("___", "default"), "default");
});
