// Acting-identity type shared by every surface (ENC-874). Kept out of the
// Firebase adapter so the application layer does not depend on one auth
// adapter for its identity type.

/**
 * Who a request is acting as.
 *
 * - "tenant" principals are built only through tenantPrincipal(), from
 *   verified Firebase claims or from verified per-user MCP token
 *   resolution, with uid === tenantId enforced in that one constructor.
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

/**
 * Tenant construction site. Call this only with a verified tenant id:
 * from verified Firebase claims, or from verified per-user MCP token
 * resolution. The tenant id is the verified uid, so uid === tenantId
 * holds by construction here and nowhere else needs to enforce it.
 */
export function tenantPrincipal(tenantId: string): Principal {
  return { kind: "tenant", tenantId, uid: tenantId };
}

/** Operator principals are the owner break-glass kind. */
export function isOperatorPrincipal(principal: Principal): principal is Extract<Principal, { kind: "owner-breakglass" }> {
  return principal.kind === "owner-breakglass";
}

/** Tenant principals are the verified tenant kind. */
export function isTenantPrincipal(principal: Principal): principal is Extract<Principal, { kind: "tenant" }> {
  return principal.kind === "tenant";
}
