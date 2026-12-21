// Acting-identity type shared by every surface (ENC-874). Kept out of the
// Firebase adapter so the application layer does not depend on one auth
// adapter for its identity type.

/**
 * Who a request is acting as.
 *
 * - "tenant" principals are built only through tenantPrincipal(), from
 *   verified Firebase claims or from verified per-user MCP token
 *   resolution, with uid === tenantId enforced in that one constructor.
 * - "operator" principals are built only through
 *   dashboardOperatorPrincipal(), from verified Firebase claims carrying
 *   the admin custom claim (ENC-1044). An operator principal is a tenant
 *   account (uid === tenantId) with extra dashboard permissions on top:
 *   it unlocks the operator views (the ENC-1005 Admin section, the system
 *   surface) and keeps every tenant feature (GitHub registration/connect,
 *   vault unlock/upload, curated environments, spend gating). It is
 *   constructed on the dashboard auth paths only, and no MCP transport
 *   path constructs one, so an operator principal can never drive the
 *   MCP tool surface.
 * - "owner-breakglass" principals come only from legacy credential success
 *   (dashboard password, dashboard legacy token, MCP bearer) or the stdio
 *   local transport. Break-glass means the operator's own path, kept alive
 *   while tenant auth rolls out; it bypasses the tenant spend gate by
 *   design (see entitlement.ts).
 */
export type Principal =
  | { kind: "tenant"; tenantId: string; uid: string }
  | { kind: "operator"; tenantId: string; uid: string }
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

/**
 * Dashboard operator construction site (ENC-1044). Call this only with
 * the uid from verified Firebase claims that carry the admin custom
 * claim; firebase-auth.ts is the one call site. The operator's own
 * tenant id is their uid, matching the tenant construction, so the
 * operator reads their own tenant data as themselves and the operator
 * views as an operator.
 */
export function dashboardOperatorPrincipal(uid: string): Principal {
  return { kind: "operator", tenantId: uid, uid };
}

/**
 * Owner break-glass principals only: the legacy credential path. This
 * predicate guards the break-glass privileges themselves: the
 * entitlement spend-gate bypass and the env-sourced vault catalog and
 * bindings. The Firebase dashboard operator kind deliberately does NOT
 * match here: an admin-claim sign-in reaches the operator surfaces,
 * and spends and vault access stay on the tenant path for its own
 * tenant, gated like any tenant.
 */
export function isOwnerBreakglass(
  principal: Principal,
): principal is Extract<Principal, { kind: "owner-breakglass" }> {
  return principal.kind === "owner-breakglass";
}

/**
 * Dashboard operator surfaces: the Admin section, the system surface,
 * the account surface's operator kind, and storage stats. Both
 * operator kinds match (the legacy break-glass credentials and the
 * Firebase admin-claim operator), because those surfaces are the
 * operator views either sign-in was built for. Privileges beyond the
 * surfaces (spend-gate bypass, env-sourced vault) key off
 * isOwnerBreakglass instead, never this predicate.
 */
export function isDashboardOperator(
  principal: Principal,
): principal is Extract<Principal, { kind: "owner-breakglass" | "operator" }> {
  return principal.kind === "owner-breakglass" || principal.kind === "operator";
}

/**
 * Tenant-account principals: verified Firebase "tenant" and dashboard
 * "operator" principals (both carry uid === tenantId by construction),
 * excluding legacy "owner-breakglass". Use this predicate for tenant
 * features that an operator account also uses (GitHub registration/connect,
 * vault unlock/upload, curated environments) (ENC-1127).
 */
export function isTenantAccount(
  principal: Principal,
): principal is Extract<Principal, { kind: "tenant" | "operator" }> {
  return !isOwnerBreakglass(principal);
}

/**
 * Tenant principals only (excludes Firebase dashboard "operator" and
 * "owner-breakglass"). Use this for operator-only screen gates that
 * block plain tenants (such as /admin and /api/system). For tenant
 * features that an operator account also uses, use isTenantAccount
 * instead (ENC-1127).
 */
export function isTenantPrincipal(principal: Principal): principal is Extract<Principal, { kind: "tenant" }> {
  return principal.kind === "tenant";
}
