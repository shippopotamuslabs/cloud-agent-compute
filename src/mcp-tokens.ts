// Per-user MCP tokens (ENC-803): minting and resolution.
//
// A plaintext token is shown to its owner exactly once, at mint time.
// At rest the store holds only sha256Hex(plaintext), the same digest
// pattern as vault tokens (vault.ts). Resolution digests the presented
// bearer, looks the digest up, stamps last_used_at on a hit, and yields
// a tenant principal whose tenant id is the token owner. The presented
// token value is never logged anywhere in this module.

import { randomBytes } from "node:crypto";
import type { Principal } from "./principal.js";
import { sha256Hex, type EventStore, type McpTokenSummary } from "./store.js";

export const MCP_TOKEN_PREFIX = "cac_mcp_";
export const MCP_TOKEN_LABEL_MAX_LENGTH = 80;

export class McpTokenValidationError extends Error {}

export interface MintedMcpToken {
  id: string;
  label: string;
  createdAt: string;
  /** Plaintext token, returned exactly once at mint time. */
  token: string;
}

export function validateMcpTokenLabel(label: unknown): string {
  if (typeof label !== "string") {
    throw new McpTokenValidationError("label is required");
  }
  const trimmed = label.trim();
  if (trimmed.length === 0) {
    throw new McpTokenValidationError("label is required");
  }
  if (trimmed.length > MCP_TOKEN_LABEL_MAX_LENGTH) {
    throw new McpTokenValidationError(`label too long (max ${MCP_TOKEN_LABEL_MAX_LENGTH} chars)`);
  }
  return trimmed;
}

export function mintMcpTokenValue(): { plaintext: string; tokenId: string; digest: string } {
  const plaintext = MCP_TOKEN_PREFIX + randomBytes(32).toString("base64url");
  return {
    plaintext,
    tokenId: randomBytes(8).toString("hex"),
    digest: sha256Hex(plaintext),
  };
}

export function createMcpToken(
  store: Pick<EventStore, "createMcpToken">,
  tenantId: string,
  label: unknown,
): MintedMcpToken {
  const validLabel = validateMcpTokenLabel(label);
  const { plaintext, tokenId, digest } = mintMcpTokenValue();
  const createdAt = store.createMcpToken(tenantId, tokenId, digest, validLabel);
  return { id: tokenId, label: validLabel, createdAt, token: plaintext };
}

export function listMcpTokens(
  store: Pick<EventStore, "listMcpTokens">,
  tenantId: string,
): McpTokenSummary[] {
  return store.listMcpTokens(tenantId);
}

export function revokeMcpToken(
  store: Pick<EventStore, "revokeMcpToken">,
  tenantId: string,
  tokenId: string,
): boolean {
  return store.revokeMcpToken(tenantId, tokenId);
}

/**
 * Resolve a presented bearer value to its tenant principal. On a hit the
 * token row is stamped with last_used_at. Revoked and unknown tokens
 * both resolve to null, so callers answer them identically.
 */
export function resolveMcpTokenPrincipal(
  store: Pick<EventStore, "resolveMcpTokenDigest" | "touchMcpToken">,
  presented: string,
): Principal | null {
  if (!presented) return null;
  const resolved = store.resolveMcpTokenDigest(sha256Hex(presented));
  if (!resolved) return null;
  store.touchMcpToken(resolved.tenantId, resolved.tokenId, new Date().toISOString());
  return { kind: "tenant", tenantId: resolved.tenantId, uid: resolved.tenantId };
}
