// Acting-identity type shared by every surface (ENC-874). Kept out of the
// Firebase adapter so the application layer does not depend on one auth
// adapter for its identity type.

/**
 * Who a request is acting as.
 *
 * - "tenant" principals come only from verified Firebase claims, and the
 *   tenant id is the verified uid.
 * - "owner-breakglass" principals come only from legacy credential success
 *   (dashboard password, dashboard legacy token, MCP bearer) or the stdio
 *   local transport. Break-glass means the operator's own path, kept alive
 *   while tenant auth rolls out; it bypasses the tenant spend gate by
 *   design (see entitlement.ts).
 */
export type Principal =
  | { kind: "tenant"; tenantId: string; uid: string }
  | { kind: "owner-breakglass"; tenantId: string };

/**
 * Break-glass construction site. Call this only after legacy credential
 * success (dashboard password, dashboard legacy token, MCP bearer) or at
 * the stdio local transport boundary, and label each call site as
 * break-glass.
 */
export function ownerBreakglassPrincipal(tenantId: string): Principal {
  return { kind: "owner-breakglass", tenantId };
}
