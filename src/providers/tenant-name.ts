// Shared tenant-safe VM naming (ENC-809 / ENC-987). Sprites and Fly
// Machines both embed a tenant segment in session and verify names, so
// the hash-of-raw-tenant-id scheme lives here once.

import { createHash } from "node:crypto";
import type { SessionSpec } from "./index.js";

export function sanitizeTenantChars(tenantId: string): string {
  return tenantId
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Legacy tenant segment (pre-ENC-809 / pre-ENC-987), kept so existing
 * VMs stay matchable. `emptyFallback` is provider-specific: Sprites
 * historically allowed an empty segment; Fly Machines used "default".
 */
export function legacyTenantSegment(tenantId: string, emptyFallback = ""): string {
  return sanitizeTenantChars(tenantId).slice(0, 16) || emptyFallback;
}

/**
 * Tenant-safe name segment: a short readable part plus the first 16 hex
 * chars of sha256 over the RAW tenant id. Hashing the raw id is what
 * keeps tenants distinct when their sanitized forms collide (same first
 * 16 chars, case-only differences, "_" vs "-").
 */
export function tenantNameSegment(tenantId: string): string {
  const readable =
    sanitizeTenantChars(tenantId)
      .slice(0, 8)
      .replace(/-+$/, "") || "t";
  const hash = createHash("sha256").update(tenantId, "utf8").digest("hex").slice(0, 16);
  return `${readable}-${hash}`;
}

export function providerVmNameFor(spec: SessionSpec): string {
  // Unique part is hex digits only so the name always starts and ends
  // alphanumeric (Sprites rejects a trailing hyphen).
  const segment = tenantNameSegment(spec.tenant_id);
  const unique = spec.session_id.replace(/[^a-f0-9]/gi, "").toLowerCase().slice(0, 16);
  if (spec.purpose === "checkpoint") return `cac-${segment}-ckpt-${unique}`;
  return spec.purpose === "verify" ? `cac-${segment}-verify-${unique}` : `cac-${segment}-${unique}`;
}

/** New-scheme prefix plus the legacy prefix, for verify-VM sweeps. */
export function verifyVmNamePrefixes(tenantId: string, legacyEmptyFallback = ""): [string, string] {
  return [
    `cac-${tenantNameSegment(tenantId)}-verify-`,
    `cac-${legacyTenantSegment(tenantId, legacyEmptyFallback)}-verify-`,
  ];
}

export function nameMatchesVerifyPrefix(name: string, prefixes: readonly string[]): boolean {
  return prefixes.some(
    (prefix) => name.startsWith(prefix) && /^[a-f0-9]{16}$/.test(name.slice(prefix.length)),
  );
}
