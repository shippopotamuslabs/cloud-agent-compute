// ENC-1005 phase A: Admin daemon APIs and routing gates. Operator principals
// receive tenant rollups, the rate card, vault status, reconciler status, and
// the runtime budget mutation. Tenant principals receive byte-identical
// answers to unknown routes for /admin and every /api/admin/* path.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { computeCostMicros, defaultUsagePeriod, type RateCard } from "../src/metering.js";
import type { SecretManagerLike } from "../src/secret-manager.js";
import { EventStore } from "../src/store.js";
import { ADMIN_AUDIT_SESSION_ID, isEventType } from "../src/types.js";
import type { AdminTenantsPayload } from "../src/web/types.js";
import { TEST_OWNER_TENANT as OWNER_TENANT } from "./helpers/firebase-auth.js";
import {
  cleanupTestHarness,
  makeTestHarness,
  type TestDashboardHarness as Harness,
} from "./helpers/dashboard-harness.js";

const CARD: RateCard = {
  version: "test-v1",
  currency: "USD",
  perMinuteMicros: { local: 100, sprites: 250 },
};

const fakeSecretManager: SecretManagerLike = {
  listTenantSecretNames: async () => [],
  getCiphertext: async () => null,
  putCiphertext: async () => {},
  exists: async () => false,
};

async function makeHarness(withSecretManager: boolean): Promise<Harness> {
  return makeTestHarness({
    dataDirPrefix: "cac-admin1005-",
    tenantId: OWNER_TENANT,
    rateCard: CARD,
    ...(withSecretManager
      ? { secretManager: fakeSecretManager, secretManagerProjectId: "test-project" }
      : {}),
  });
}

function seedTenantSession(h: Harness, tenantId: string, sessionId: string): void {
  h.daemon.store.registerSession({
    tenant_id: tenantId,
    session_id: sessionId,
    environment: "default",
    project: "p",
    provider: "local",
    provider_ref: null,
    workdir: `/tmp/${sessionId}`,
    kind: "run",
  });
  h.daemon.store.appendEvent({
    tenant_id: tenantId,
    session_id: sessionId,
    seq: 1,
    type: "session.created",
    ts: new Date().toISOString(),
    payload: { environment: "default", project: "p", provider: "local", kind: "run" },
  });
}

function seedUsage(h: Harness, tenantId: string, sessionId: string): void {
  const startedAt = new Date(Date.now() - 3_600_000).toISOString();
  const stoppedAt = new Date(Date.now()).toISOString();
  const inserted = h.daemon.store.insertMeteringRecord({
    tenantId,
    sessionId,
    kind: "session",
    environment: "default",
    provider: "local",
    startedAt,
    stoppedAt,
    lifetimeMs: 3_600_000,
    activeMs: null,
    rateCardVersion: CARD.version,
    costMicros: computeCostMicros(3_600_000, "local", CARD),
    currency: "USD",
    source: "stop",
    attribution: null,
  });
  assert.equal(inserted, true);
}

test("admin1005 operator shapes: tenants rollup, rate card, vault status, reconciler, budget round-trip", { timeout: 60_000 }, async () => {
  const h = await makeHarness(true);
  try {
    seedTenantSession(h, "tenant-a", randomUUID());
    const tenantASession = h.daemon.store.listSessions("tenant-a")[0];
    seedUsage(h, "tenant-a", tenantASession);

    const tenantsRes = await fetch(h.base + "/api/admin/tenants", { headers: h.asOwner });
    assert.equal(tenantsRes.status, 200);
    const tenantsBody = (await tenantsRes.json()) as AdminTenantsPayload;
    const tenantA = tenantsBody.tenants.find((t) => t.tenant_id === "tenant-a");
    assert.ok(tenantA, "tenant-a rollup present");
    assert.equal(tenantA.events, 1);
    assert.ok(tenantA.payload_bytes > 0);
    // ENC-1143: the seeded row is legacy (activeMs null), so the metered
    // base fields stay zero and the row reports only in legacy_*.
    assert.equal(tenantA.usage.sessions, 0, "legacy row is not a metered session");
    assert.equal(tenantA.usage.active_minutes, 0, "legacy row contributes no active minutes");
    assert.equal(tenantA.usage.minutes, 0, "minutes is the metered wall-clock total");
    assert.equal(tenantA.usage.cost_micros, 0, "legacy row contributes no metered cost");
    assert.equal(tenantA.usage.legacy_sessions, 1);
    assert.equal(tenantA.usage.legacy_minutes, 60, "legacy minutes are wall-clock lifetime");
    assert.equal(tenantA.usage.legacy_cost_micros, computeCostMicros(3_600_000, "local", CARD));
    assert.deepEqual(tenantA.usage.by_rate_card, [], "no metered records means no per-card rows");
    assert.equal(tenantA.usage.window_basis, "stopped_at", "trailing window selects by settlement date");
    assert.equal(tenantA.current?.window_basis, "started_at", "current window keeps the started_at basis");
    assert.equal(tenantsBody.periodBasis, "stopped_at");
    assert.equal(tenantsBody.currentPeriodBasis, "started_at");
    assert.equal(tenantA.usage.currency, "USD");
    assert.equal(tenantA.rate_card_version, "test-v1");
    // ENC-1140: current calendar-month period rides alongside trailing 30d.
    assert.deepEqual(tenantsBody.currentPeriod, defaultUsagePeriod());
    assert.ok(Date.parse(tenantsBody.period?.from ?? "") < Date.parse(tenantsBody.period?.to ?? ""), "trailing period ordered");
    assert.ok(tenantA.current, "current-period usage present");
    assert.equal(typeof tenantA.current?.active_minutes, "number");
    assert.equal(typeof tenantA.current?.cost_micros, "number");
    assert.equal(tenantA.current?.currency, "USD");
    assert.equal(
      tenantsBody.totalCurrent?.cost_micros,
      tenantsBody.tenants.reduce((sum, t) => sum + (t.current?.cost_micros ?? 0), 0),
      "totalCurrent sums current cost across tenants",
    );
    assert.equal(
      tenantsBody.totalCurrent?.active_minutes,
      tenantsBody.tenants.reduce((sum, t) => sum + (t.current?.active_minutes ?? 0), 0),
      "totalCurrent sums current active minutes across tenants",
    );
    assert.equal(tenantsBody.totalCurrent?.currency, "USD");
    assert.equal(tenantsBody.totalCurrent?.events, tenantsBody.tenants.reduce((sum, t) => sum + t.events, 0), "totalCurrent sums events");
    assert.equal(tenantsBody.totalCurrent?.payload_bytes, tenantsBody.tenants.reduce((sum, t) => sum + t.payload_bytes, 0), "totalCurrent sums payload bytes");
    assert.equal(tenantsBody.totalCurrent?.sessions, tenantsBody.tenants.reduce((sum, t) => sum + (t.current?.sessions ?? 0), 0), "totalCurrent sums current sessions");
    assert.equal(tenantsBody.totalCurrent?.legacy_sessions, tenantsBody.tenants.reduce((sum, t) => sum + (t.current?.legacy_sessions ?? 0), 0), "totalCurrent sums current legacy sessions");
    assert.equal(tenantsBody.totalCurrent?.legacy_cost_micros, tenantsBody.tenants.reduce((sum, t) => sum + (t.current?.legacy_cost_micros ?? 0), 0), "totalCurrent sums current legacy cost");
    assert.equal(tenantsBody.totalCurrent?.legacy_minutes, tenantsBody.tenants.reduce((sum, t) => sum + (t.current?.legacy_minutes ?? 0), 0), "totalCurrent sums current legacy minutes");
    assert.equal(tenantsBody.budget_bytes, null);
    assert.equal(tenantsBody.rate_card.version, "test-v1");

    const rateRes = await fetch(h.base + "/api/admin/rate-card", { headers: h.asOwner });
    assert.equal(rateRes.status, 200);
    assert.deepEqual(await rateRes.json(), {
      version: "test-v1",
      currency: "USD",
      providers: [
        { provider: "local", micros_per_hour: 6000 },
        { provider: "sprites", micros_per_hour: 15000 },
      ],
    });

    const vaultRes = await fetch(h.base + "/api/admin/vault-status", { headers: h.asOwner });
    assert.equal(vaultRes.status, 200);
    assert.deepEqual(await vaultRes.json(), {
      secret_manager_configured: true,
      project_id: "test-project",
    });

    const reconcilerRes = await fetch(h.base + "/api/admin/reconciler", { headers: h.asOwner });
    assert.equal(reconcilerRes.status, 200);
    const reconcilerBody = (await reconcilerRes.json());
    // The ENC-999 boot tick runs at daemon.start(), so last_run_at is
    // already stamped by the time the harness answers.
    assert.equal(typeof reconcilerBody.last_run_at, "string", "boot tick stamps last_run_at");
    assert.deepEqual(
      { ...reconcilerBody, last_run_at: null },
      {
        last_run_at: null,
        last_reaped: 0,
        inflight: false,
        candidates: 0,
        recent_reaps: [],
        zombie_sessions_reaped: 0,
        recent_zombie_reaps: [],
      },
    );

    const setBudget = await fetch(h.base + "/api/admin/budget", {
      method: "POST",
      headers: { ...h.asOwner, "content-type": "application/json" },
      body: JSON.stringify({ bytes: 12345 }),
    });
    assert.equal(setBudget.status, 200);
    assert.deepEqual(await setBudget.json(), { ok: true, budget_bytes: 12345 });
    assert.equal(h.daemon.getTenantEventBudgetBytes(), 12345);

    const afterSet = (await (await fetch(h.base + "/api/admin/tenants", { headers: h.asOwner })).json());
    assert.equal(afterSet.budget_bytes, 12345, "budget readback via GET tenants");

    const clearBudget = await fetch(h.base + "/api/admin/budget", {
      method: "POST",
      headers: { ...h.asOwner, "content-type": "application/json" },
      body: JSON.stringify({ bytes: null }),
    });
    assert.equal(clearBudget.status, 200);
    assert.deepEqual(await clearBudget.json(), { ok: true, budget_bytes: null });
    const afterClear = (await (await fetch(h.base + "/api/admin/tenants", { headers: h.asOwner })).json());
    assert.equal(afterClear.budget_bytes, null, "cleared budget readback via GET tenants");
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("admin1143 rollup splits metered active minutes from legacy wall-clock records", { timeout: 60_000 }, async () => {
  const h = await makeHarness(false);
  try {
    seedTenantSession(h, "tenant-a", randomUUID());
    const [session] = h.daemon.store.listSessions("tenant-a");
    const now = Date.now();
    const insert = (sessionId: string, lifetimeMs: number, activeMs: number | null): void => {
      assert.equal(h.daemon.store.insertMeteringRecord({
        tenantId: "tenant-a",
        sessionId,
        kind: "session",
        environment: "default",
        provider: "local",
        startedAt: new Date(now - lifetimeMs).toISOString(),
        stoppedAt: new Date(now).toISOString(),
        lifetimeMs,
        activeMs,
        rateCardVersion: CARD.version,
        costMicros: computeCostMicros(activeMs ?? lifetimeMs, "local", CARD),
        currency: "USD",
        source: "stop",
        attribution: null,
      }), true);
    };
    // 12.7 days wall-clock, 30 active minutes; plus a legacy 60m row.
    insert(session, Math.round(12.7 * 86_400_000), 30 * 60_000);
    insert(randomUUID(), 3_600_000, null);

    const res = await fetch(h.base + "/api/admin/tenants", { headers: h.asOwner });
    assert.equal(res.status, 200);
    const body = (await res.json()) as AdminTenantsPayload;
    const tenantA = body.tenants.find((t) => t.tenant_id === "tenant-a");
    assert.ok(tenantA, "tenant-a rollup present");
    assert.equal(tenantA.usage.sessions, 1, "only the metered record counts as a metered session");
    assert.equal(tenantA.usage.active_minutes, 30, "metered active minutes only; the legacy 60m row is separate");
    assert.equal(tenantA.usage.minutes, Math.round(12.7 * 86_400_000) / 60_000, "minutes is the metered records' wall-clock lifetime");
    assert.equal(tenantA.usage.cost_micros, computeCostMicros(30 * 60_000, "local", CARD), "metered cost only");
    assert.equal(tenantA.usage.legacy_sessions, 1);
    assert.equal(tenantA.usage.legacy_minutes, 60, "legacy wall-clock minutes report apart");
    assert.equal(tenantA.usage.legacy_cost_micros, computeCostMicros(3_600_000, "local", CARD));
    assert.deepEqual(tenantA.usage.by_rate_card, [
      {
        rate_card_version: CARD.version,
        currency: "USD",
        sessions: 1,
        active_minutes: 30,
        cost_micros: computeCostMicros(30 * 60_000, "local", CARD),
      },
    ]);
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("admin1143 trailing 30d window selects by stopped_at, current keeps started_at, identical-set flag reports divergence", { timeout: 60_000 }, async () => {
  const h = await makeHarness(false);
  try {
    seedTenantSession(h, "tenant-a", randomUUID());
    const now = Date.now();
    const day = 86_400_000;
    const insert = (sessionId: string, startedAt: string, stoppedAt: string, lifetimeMs: number, activeMs: number): void => {
      assert.equal(h.daemon.store.insertMeteringRecord({
        tenantId: "tenant-a",
        sessionId,
        kind: "session",
        environment: "default",
        provider: "local",
        startedAt,
        stoppedAt,
        lifetimeMs,
        activeMs,
        rateCardVersion: CARD.version,
        costMicros: computeCostMicros(activeMs, "local", CARD),
        currency: "USD",
        source: "stop",
        attribution: null,
      }), true);
    };
    // Started 40d ago (before the trailing window and before this month), settled 1d ago.
    insert(randomUUID(), new Date(now - 40 * day).toISOString(), new Date(now - day).toISOString(), 39 * day, 60 * 60_000);
    // Started 1h ago (inside both windows by start), settled 40d ago (outside trailing by stop).
    insert(randomUUID(), new Date(now - 3_600_000).toISOString(), new Date(now - 40 * day).toISOString(), 3_600_000, 30 * 60_000);

    const res = await fetch(h.base + "/api/admin/tenants", { headers: h.asOwner });
    assert.equal(res.status, 200);
    const body = (await res.json()) as AdminTenantsPayload;
    const tenantA = body.tenants.find((t) => t.tenant_id === "tenant-a");
    assert.ok(tenantA, "tenant-a rollup present");
    assert.equal(tenantA.usage.window_basis, "stopped_at");
    assert.equal(tenantA.usage.sessions, 1, "trailing counts only the record settled inside the window");
    assert.equal(tenantA.usage.active_minutes, 60, "started-before-window record counts trailing by its settlement date");
    assert.equal(tenantA.current?.window_basis, "started_at");
    assert.equal(tenantA.current?.sessions, 1, "current counts only the record started this month");
    assert.equal(tenantA.current?.active_minutes, 30);
    assert.equal(tenantA.usage_windows_identical, false, "the two windows selected different record sets");
    // A tenant with no records: both windows empty, hence identical, with sane zeros.
    const owner = body.tenants.find((t) => t.tenant_id === OWNER_TENANT);
    assert.ok(owner, "owner tenant rollup present");
    assert.equal(owner.usage.sessions, 0);
    assert.equal(owner.usage.legacy_sessions, 0);
    assert.deepEqual(owner.usage.by_rate_card, []);
    assert.equal(owner.usage_windows_identical, true, "empty trailing and current sets are identical");
  } finally {
    await cleanupTestHarness(h);
  }
});

test("admin1005 vault status unconfigured shape", { timeout: 60_000 }, async () => {
  const h = await makeHarness(false);
  try {
    const res = await fetch(h.base + "/api/admin/vault-status", { headers: h.asOwner });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      secret_manager_configured: false,
      project_id: null,
    });
  } finally {
    await cleanupTestHarness(h);
  }
});

test("admin1005 tenant byte-identical 404s: /admin HTML and every admin API path vs nonsense paths", { timeout: 60_000 }, async () => {
  const h = await makeHarness(false);
  try {
    // HTML: tenant /admin vs unknown HTML path.
    const adminHtml = await fetch(h.base + "/admin", { headers: h.asA });
    const adminHtmlBody = await adminHtml.text();
    const unknownHtml = await fetch(h.base + "/definitely-not-a-page-enc1005", { headers: h.asA });
    const unknownHtmlBody = await unknownHtml.text();
    assert.equal(adminHtml.status, 404);
    assert.equal(adminHtml.status, unknownHtml.status);
    assert.equal(adminHtmlBody, unknownHtmlBody, "tenant /admin HTML answer is byte-identical to an unknown path");
    assert.equal(adminHtmlBody, JSON.stringify({ error: "not found" }));

    // Operator still receives the shell for /admin.
    const ownerHtml = await fetch(h.base + "/admin", { headers: h.asOwner });
    assert.equal(ownerHtml.status, 200);
    const ownerHtmlBody = await ownerHtml.text();
    assert.ok(ownerHtmlBody.includes('id="nav-admin" href="/admin"'), "operator shell carries nav-admin");
    assert.ok(ownerHtmlBody.includes("<!DOCTYPE html>"));

    // GET admin APIs: tenant vs unknown API path.
    for (const path of ["/api/admin/tenants", "/api/admin/rate-card", "/api/admin/vault-status", "/api/admin/reconciler"]) {
      const tenantRes = await fetch(h.base + path, { headers: h.asA });
      const tenantBody = await tenantRes.text();
      const unknownRes = await fetch(h.base + "/api/definitely-not-a-route-enc1005", { headers: h.asA });
      const unknownBody = await unknownRes.text();
      assert.equal(tenantRes.status, 404, `${path} tenant status`);
      assert.equal(tenantRes.status, unknownRes.status, `${path} matches unknown API status`);
      assert.equal(tenantBody, unknownBody, `${path} tenant body byte-identical to unknown API route`);
    }

    // POST budget: tenant falls through to the same answer an unknown POST API path receives.
    const tenantPost = await fetch(h.base + "/api/admin/budget", {
      method: "POST",
      headers: { ...h.asA, "content-type": "application/json" },
      body: JSON.stringify({ bytes: 999 }),
    });
    const tenantPostBody = await tenantPost.text();
    const unknownPost = await fetch(h.base + "/api/definitely-not-a-route-enc1005", {
      method: "POST",
      headers: { ...h.asA, "content-type": "application/json" },
      body: JSON.stringify({ bytes: 999 }),
    });
    const unknownPostBody = await unknownPost.text();
    assert.equal(tenantPost.status, unknownPost.status, "tenant POST budget matches unknown POST API status");
    assert.equal(tenantPostBody, unknownPostBody, "tenant POST budget body byte-identical to unknown POST API route");
    assert.equal(h.daemon.getTenantEventBudgetBytes(), null, "tenant POST budget did not apply");

    // /admin/<junk> is not a page route for anyone.
    const junk = await fetch(h.base + "/admin/junk", { headers: h.asOwner });
    assert.equal(junk.status, 404);
    assert.equal(await junk.text(), JSON.stringify({ error: "not found" }));

    // Tenant /api/system unchanged.
    const systemTenant = await fetch(h.base + "/api/system", { headers: h.asA });
    assert.equal(systemTenant.status, 404);
    assert.equal(await systemTenant.text(), JSON.stringify({ error: "not found" }));
  } finally {
    await cleanupTestHarness(h);
  }
});

test("admin1005 budget POST validation errors", { timeout: 60_000 }, async () => {
  const h = await makeHarness(false);
  try {
    for (const body of [{}, { bytes: 0 }, { bytes: -5 }, { bytes: 1.5 }, { bytes: "12345" }]) {
      const res = await fetch(h.base + "/api/admin/budget", {
        method: "POST",
        headers: { ...h.asOwner, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400, `body ${JSON.stringify(body)} rejected`);
      const parsed = (await res.json());
      assert.equal(typeof parsed.error, "string");
    }
    const malformed = await fetch(h.base + "/api/admin/budget", {
      method: "POST",
      headers: { ...h.asOwner, "content-type": "application/json" },
      body: "not json",
    });
    assert.equal(malformed.status, 400);
    assert.match(((await malformed.json()) as { error: string }).error, /body must be JSON/);
    assert.equal(h.daemon.getTenantEventBudgetBytes(), null, "invalid bodies never applied");
  } finally {
    await cleanupTestHarness(h);
  }
});

test("admin1005 budget mutations persist durable admin.audit events, excluded from session lists", { timeout: 60_000 }, async () => {
  const h = await makeHarness(false);
  try {
    const tenantASessionId = randomUUID();
    const ownerSessionId = randomUUID();
    seedTenantSession(h, "tenant-a", tenantASessionId);
    seedTenantSession(h, OWNER_TENANT, ownerSessionId);
    const auditEvents = () => h.daemon.store.getEvents(OWNER_TENANT, ADMIN_AUDIT_SESSION_ID);
    const postBudget = (bytes: unknown) =>
      fetch(h.base + "/api/admin/budget", {
        method: "POST",
        headers: { ...h.asOwner, "content-type": "application/json" },
        body: JSON.stringify({ bytes }),
      });

    // Invalid bodies are rejected before any audit append.
    const invalid = await postBudget(0);
    assert.equal(invalid.status, 400);
    assert.equal(auditEvents().length, 0, "validation failure writes no audit event");

    const setRes = await postBudget(12345);
    assert.equal(setRes.status, 200);
    assert.deepEqual(await setRes.json(), { ok: true, budget_bytes: 12345 });
    let events = auditEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "admin.audit");
    assert.equal(events[0].session_id, ADMIN_AUDIT_SESSION_ID);
    assert.equal(events[0].seq, 1);
    assert.deepEqual(events[0].payload, {
      action: "tenant_event_budget_set",
      budget_bytes: 12345,
      actor_tenant_id: OWNER_TENANT,
    });

    const clearRes = await postBudget(null);
    assert.equal(clearRes.status, 200);
    assert.deepEqual(await clearRes.json(), { ok: true, budget_bytes: null });
    events = auditEvents();
    assert.equal(events.length, 2);
    assert.equal(events[1].seq, 2, "seq increments across set+clear");
    assert.deepEqual(events[1].payload, {
      action: "tenant_event_budget_cleared",
      budget_bytes: null,
      actor_tenant_id: OWNER_TENANT,
    });

    const setAgain = await postBudget(999);
    assert.equal(setAgain.status, 200);
    events = auditEvents();
    assert.equal(events.length, 3);
    assert.equal(events[2].seq, 3);
    assert.equal(h.daemon.getTenantEventBudgetBytes(), 999);

    // Excluded from session listings by construction: no sessions row.
    assert.equal(h.daemon.store.sessionExists(OWNER_TENANT, ADMIN_AUDIT_SESSION_ID), false);
    assert.deepEqual(h.daemon.store.listSessions(OWNER_TENANT), [ownerSessionId]);
    assert.deepEqual(
      h.daemon.store.listSessionStates(OWNER_TENANT).map((s) => s.session_id),
      [ownerSessionId],
    );
    assert.equal(h.daemon.store.foldSessionState(OWNER_TENANT, ADMIN_AUDIT_SESSION_ID), null);
    assert.deepEqual(h.daemon.store.listSessions("tenant-a"), [tenantASessionId], "tenant lists untouched");

    const ownerSessions = (await (await fetch(h.base + "/api/sessions", { headers: h.asOwner })).json()) as any[];
    assert.deepEqual(
      ownerSessions.map((s) => s.session_id),
      [ownerSessionId],
      "/api/sessions operator answer excludes the audit stream",
    );
    const tenantSessions = (await (await fetch(h.base + "/api/sessions", { headers: h.asA })).json()) as any[];
    assert.deepEqual(
      tenantSessions.map((s) => s.session_id),
      [tenantASessionId],
      "/api/sessions tenant answer unchanged",
    );

    // Ack-after-persist: when the audit append throws, the request
    // fails (500) and the budget is not applied.
    (h.daemon.store as any).appendAuditEvent = () => {
      throw new Error("audit persist failed (test)");
    };
    try {
      const failed = await postBudget(777);
      assert.equal(failed.status, 500, "audit failure surfaces as 500");
      assert.equal(h.daemon.getTenantEventBudgetBytes(), 999, "budget not applied when audit append fails");
      assert.equal(auditEvents().length, 3, "failed attempt wrote no audit event");
    } finally {
      delete (h.daemon.store as any).appendAuditEvent;
    }

    const afterFailure = await postBudget(null);
    assert.equal(afterFailure.status, 200, "budget mutation works again once audit append recovers");
    assert.equal(h.daemon.getTenantEventBudgetBytes(), null);
    assert.equal(auditEvents().length, 4);
    assert.equal(auditEvents()[3].seq, 4);
  } finally {
    await cleanupTestHarness(h);
  }
});

test("admin1005 store audit append semantics and session-fold safety for admin.audit", () => {
  const store = new EventStore(":memory:");
  try {
    assert.equal(isEventType("admin.audit"), true);
    const first = store.appendAuditEvent("op-tenant", {
      action: "tenant_event_budget_set",
      budget_bytes: 5,
      actor_tenant_id: "op-tenant",
    });
    assert.equal(first.type, "admin.audit");
    assert.equal(first.session_id, ADMIN_AUDIT_SESSION_ID);
    assert.equal(first.seq, 1);
    const second = store.appendAuditEvent("op-tenant", {
      action: "tenant_event_budget_cleared",
      budget_bytes: null,
      actor_tenant_id: "op-tenant",
    });
    assert.equal(second.seq, 2);
    assert.equal(store.sessionExists("op-tenant", ADMIN_AUDIT_SESSION_ID), false, "no-row mechanism");
    assert.deepEqual(store.listSessions("op-tenant"), []);
    assert.deepEqual(store.listSessionStates("op-tenant"), []);
    assert.equal(store.foldSessionState("op-tenant", ADMIN_AUDIT_SESSION_ID), null);
    assert.deepEqual(
      store.getEvents("op-tenant", ADMIN_AUDIT_SESSION_ID).map((e) => e.seq),
      [1, 2],
    );

    // A real session that somehow receives an admin.audit event folds
    // exactly as if the audit event were not there, and the next real
    // event still applies (cache contiguity survives the ignored seq).
    store.registerSession({
      tenant_id: "tenant-a",
      session_id: "s1",
      environment: "default",
      project: "p",
      provider: "local",
      provider_ref: null,
      workdir: "/tmp/s1",
      kind: "run",
    });
    const ts = (seq: number) => new Date(Date.parse("2026-01-01T00:00:00.000Z") + seq * 1000).toISOString();
    store.appendEvent({
      tenant_id: "tenant-a",
      session_id: "s1",
      seq: 1,
      type: "session.created",
      ts: ts(1),
      payload: { environment: "default", project: "p", provider: "local", kind: "run" },
    });
    const before = store.foldSessionState("tenant-a", "s1");
    store.appendEvent({
      tenant_id: "tenant-a",
      session_id: "s1",
      seq: 2,
      type: "admin.audit",
      ts: ts(2),
      payload: { action: "tenant_event_budget_set", budget_bytes: 5, actor_tenant_id: "op-tenant" },
    });
    assert.deepEqual(store.foldSessionState("tenant-a", "s1"), before, "admin.audit does not fold into session state");
    store.appendEvent({
      tenant_id: "tenant-a",
      session_id: "s1",
      seq: 3,
      type: "message.posted",
      ts: ts(3),
      payload: { text: "hello" },
    });
    const after = store.foldSessionState("tenant-a", "s1");
    assert.ok(after);
    assert.deepEqual(after.messages, [{ ts: ts(3), text: "hello" }]);
    assert.equal(after.event_count, 2, "audit event not counted in the session fold");
    assert.equal(after.last_seq, 3);
    assert.equal(after.status, "running");

    // The audit stream under a tenant with real sessions stays separate.
    const tenantAudit = store.appendAuditEvent("tenant-a", {
      action: "tenant_event_budget_set",
      budget_bytes: 9,
      actor_tenant_id: "op-tenant",
    });
    assert.equal(tenantAudit.seq, 1);
    assert.deepEqual(store.listSessions("tenant-a"), ["s1"]);
  } finally {
    store.close();
  }
});
