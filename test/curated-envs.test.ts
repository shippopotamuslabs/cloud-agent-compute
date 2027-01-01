// ENC-806 curated environments: operator-published allowlisted
// environments are tenant-readable and tenant-runnable, and every
// modify path stays owner-tenant only with unknown-environment
// answers byte-identical (modulo the requested name) to a fake name.

import { test } from "node:test";
import assert from "node:assert/strict";
import { sha256Hex } from "../src/store.js";
import type { EventType } from "../src/types.js";
import { McpServer } from "../src/mcp.js";
import { dashboardOperatorPrincipal, tenantPrincipal, ownerBreakglassPrincipal } from "../src/principal.js";
import { hashVaultToken, newVaultToken } from "../src/vault.js";
import { publishedCheckpointFor, type SpendObserverEvent } from "../src/daemon.js";
import { curatedDescription, projectCuratedEnvironment, type PublishedEnvironmentSnapshot } from "../src/curated-envs.js";
import { TEST_OWNER_TENANT as OWNER } from "./helpers/firebase-auth.js";
import {
  cleanupTestHarness,
  makeTestHarness,
  type TestDashboardHarness as Harness,
} from "./helpers/dashboard-harness.js";

const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const PY_SLUG = "python-documents-data";
const NODE_SLUG = "node-typescript";
const FAKE = "nope-env-806";
const PY_SCRIPT = "#!/bin/bash\nprintf 'curated-py\\n' > tool-marker.txt\n";
const NODE_SCRIPT = "#!/bin/bash\nprintf 'curated-node\\n' > tool-marker.txt\n";
const ENCLAVE_SCRIPT = "#!/bin/bash\nprintf 'enclave\\n' > tool-marker.txt\n";
const READY_SCRIPT = "#!/bin/bash\necho ready\n";
const VAULT_SECRET = "CAC_VAULT_OPERATOR_ONLY";

const ts = (seconds: number): string =>
  new Date(Date.parse("2026-01-01T00:00:00.000Z") + seconds * 1000).toISOString();

interface SeedOptions {
  script?: string;
  /** Fold target after scripting: draft | pending | approved | published. */
  state?: "draft" | "pending" | "approved" | "published";
  archived?: boolean;
  bindVaultSecret?: boolean;
}

function seedSetupEnv(h: Harness, tenantId: string, name: string, opts: SeedOptions = {}): { setupSessionId: string; scriptSha: string } {
  const script = opts.script ?? READY_SCRIPT;
  const scriptSha = sha256Hex(script);
  const setupSessionId = `setup-${tenantId}-${name}`;
  h.daemon.store.upsertEnvironment(tenantId, name, "local");
  h.daemon.store.registerSession({
    tenant_id: tenantId,
    session_id: setupSessionId,
    environment: name,
    project: name,
    provider: "local",
    provider_ref: null,
    workdir: `/tmp/${setupSessionId}`,
    kind: "setup",
  });
  let seq = 0;
  const seed = (type: EventType, payload: Record<string, unknown>): void => {
    seq += 1;
    h.daemon.store.appendEvent({ tenant_id: tenantId, session_id: setupSessionId, seq, type, ts: ts(seq), payload });
  };
  seed("session.created", { environment: name, project: name, provider: "local", kind: "setup" });
  seed("env.setup_started", { environment: name, provider: "local" });
  seed("env.script_updated", { environment: name, script, script_revision: 1, script_sha256: scriptSha });
  const state = opts.state ?? "published";
  if (state !== "draft") {
    seed("env.approval_requested", { environment: name, script_revision: 1, script_sha256: scriptSha });
  }
  if (state === "approved" || state === "published") {
    seed("env.approved", { environment: name, source: "dashboard", script_revision: 1, script_sha256: scriptSha });
  }
  if (state === "published") {
    seed("env.published", {
      environment: name,
      version: 1,
      script,
      script_revision: 1,
      script_sha256: scriptSha,
      provider: "local",
      strategy: "clean-room-replay",
      verification_duration_ms: 5,
    });
  }
  if (opts.bindVaultSecret) {
    seed("env.secret_bound", { environment: name, secret_name: VAULT_SECRET, source: "dashboard" });
  }
  if (opts.archived) {
    seed("env.archived", { environment: name, source: "dashboard" });
  }
  return { setupSessionId, scriptSha };
}

interface CallResult {
  status: number;
  text: string;
  body: any;
}

async function call(h: Harness, method: string, path: string, opts: { headers?: Record<string, string>; body?: unknown } = {}): Promise<CallResult> {
  const res = await fetch(h.base + path, {
    method,
    headers: opts.headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, text, body };
}

/** Error texts embed the requested name; identity is modulo that name. */
function normalized(text: string, name: string): string {
  return text.split(name).join("<name>");
}

async function waitFor(label: string, check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("curated806: projection allowlists the published snapshot and scrubs every operator-only field", () => {
  const operatorState: PublishedEnvironmentSnapshot = {
    tenant_id: OWNER,
    name: PY_SLUG,
    provider: "local",
    status: "draft",
    version: 1,
    checkpoint_ref: "operator-checkpoint",
    current_script: "# later draft script",
    script_revision: 2,
    script_sha256: "draft-sha",
    pending_script_revision: 2,
    pending_script_sha256: "pending-sha",
    approved_script_revision: 2,
    approved_script_sha256: "approved-sha",
    published_script: PY_SCRIPT,
    published_script_revision: 1,
    published_script_sha256: sha256Hex(PY_SCRIPT),
    published_provider: "local",
    published_strategy: "clean-room-replay",
    published_verification_duration_ms: 5,
    published_verification_stages: null,
    published_checkpoint_ref: "operator-published-checkpoint",
    published_checkpoint_source_ref: "operator-source-checkpoint",
    published_checkpoint_sha256: "operator-checkpoint-sha",
    published_checkpoint_revision: 7,
    last_publish_error: { message: "boom", script_revision: 2, script_sha256: "draft-sha", exit_code: 1, duration_ms: 9, stages: null, at: ts(9) },
    last_checkpoint_error: { message: "ckpt boom", script_revision: 1, script_sha256: "published-sha", at: ts(9) },
    publishing: { script_revision: 2, script_sha256: "draft-sha", target_version: 2, provider: "local", verify_session_id: "verify-1", started_at: ts(8) },
    script_history: [
      { script_revision: 1, script: PY_SCRIPT, script_sha256: sha256Hex(PY_SCRIPT), ts: ts(1), published_as_version: 1 },
      { script_revision: 2, script: "# later draft script", script_sha256: "draft-sha", ts: ts(2), published_as_version: null },
    ],
    vault_secrets: [VAULT_SECRET],
    vault_secret_names: [VAULT_SECRET],
    setup_session_id: "operator-setup-session",
    curated: false,
    display_name: null,
    description: null,
    owner_tenant_id: OWNER,
    // ENC-1013: an operator repo binding must never cross to tenants.
    repo: "shippopotamuslabs/stratum",
    archived: false,
    archived_at: ts(7),
    created_at: ts(0),
    updated_at: ts(6),
  };

  const view = projectCuratedEnvironment(operatorState);

  assert.deepEqual(view, {
    tenant_id: OWNER,
    name: PY_SLUG,
    provider: "local",
    status: "published",
    version: 1,
    checkpoint_ref: null,
    current_script: PY_SCRIPT,
    script_revision: 1,
    script_sha256: sha256Hex(PY_SCRIPT),
    pending_script_revision: null,
    pending_script_sha256: null,
    approved_script_revision: null,
    approved_script_sha256: null,
    published_script: PY_SCRIPT,
    published_script_revision: 1,
    published_script_sha256: sha256Hex(PY_SCRIPT),
    published_provider: "local",
    published_strategy: "clean-room-replay",
    published_verification_duration_ms: 5,
    published_verification_stages: null,
    // CAC-111: this operator fold binds a repo (below), so its
    // checkpoint quartet stays operator-only — a repo-bound publish
    // checkpoint carries the cloned repo checkout. The checkpoint-error
    // record still crosses with the published snapshot.
    published_checkpoint_ref: null,
    published_checkpoint_source_ref: null,
    published_checkpoint_sha256: null,
    published_checkpoint_revision: null,
    last_publish_error: null,
    last_checkpoint_error: { message: "ckpt boom", script_revision: 1, script_sha256: "published-sha", at: ts(9) },
    publishing: null,
    script_history: [
      { script_revision: 1, script: PY_SCRIPT, script_sha256: sha256Hex(PY_SCRIPT), ts: ts(1), published_as_version: 1 },
    ],
    vault_secrets: [],
    vault_secret_names: [],
    setup_session_id: null,
    curated: true,
    display_name: "Python (documents & data)",
    description: curatedDescription(PY_SLUG) ?? null,
    owner_tenant_id: OWNER,
    repo: null,
    archived: false,
    archived_at: null,
    created_at: ts(0),
    updated_at: ts(6),
  });
  // The projection neither mutates nor aliases the operator fold.
  assert.equal(operatorState.checkpoint_ref, "operator-checkpoint");
  assert.notEqual(view.script_history[0], operatorState.script_history[0]);
  assert.notEqual(view.last_checkpoint_error, operatorState.last_checkpoint_error);

  // CAC-111: with no repo bound, the projection copies the checkpoint
  // fields verbatim; the single validator (publishedCheckpointFor)
  // decides usability. The repo-bound view above drops the quartet at
  // the projection. A checkpoint that agrees with the published script
  // passes; a sha-only or revision-only mismatch drops again.
  assert.equal(publishedCheckpointFor(view), null, "repo-bound quartet stays operator-only");
  const unboundView = projectCuratedEnvironment({ ...operatorState, repo: null });
  assert.equal(unboundView.published_checkpoint_ref, "operator-published-checkpoint", "unbound projection carries the quartet");
  assert.equal(unboundView.published_checkpoint_source_ref, "operator-source-checkpoint");
  assert.equal(publishedCheckpointFor(unboundView), null, "synthetic mismatched checkpoint drops at the validator");
  const validView = {
    ...unboundView,
    published_checkpoint_sha256: sha256Hex(PY_SCRIPT),
    published_checkpoint_revision: 1,
  };
  assert.deepEqual(publishedCheckpointFor(validView), {
    ref: "operator-published-checkpoint",
    source_ref: "operator-source-checkpoint",
    sha256: sha256Hex(PY_SCRIPT),
    revision: 1,
  });
  assert.equal(
    publishedCheckpointFor({ ...validView, published_checkpoint_sha256: "0".repeat(64) }),
    null,
    "sha mismatch drops",
  );
  assert.equal(
    publishedCheckpointFor({ ...validView, published_checkpoint_revision: 9 }),
    null,
    "revision mismatch drops",
  );
  assert.equal(publishedCheckpointFor({ ...validView, published_checkpoint_ref: null }), null, "missing ref drops");
});

test("curated806: tenant reads own plus published curated envs; operator non-curated and other tenants stay hidden", { timeout: 120_000 }, async () => {
  const h = await makeHarness();
  try {
    seedSetupEnv(h, OWNER, PY_SLUG, { script: PY_SCRIPT, bindVaultSecret: true });
    seedSetupEnv(h, OWNER, NODE_SLUG, { script: NODE_SCRIPT });
    seedSetupEnv(h, OWNER, "enclave", { script: ENCLAVE_SCRIPT });
    seedSetupEnv(h, TENANT_B, "b-env", { state: "pending" });
    seedSetupEnv(h, TENANT_A, "a-env", { state: "pending" });

    // Dashboard list as tenant A: own first leniently, curated present,
    // operator enclave and tenant B env absent.
    const list = await call(h, "GET", "/api/environments", { headers: h.asA });
    assert.equal(list.status, 200);
    const byName = new Map<string, any>((list.body as any[]).map((e) => [e.name, e] as [string, any]));
    assert.ok(byName.has("a-env"), "own env listed");
    assert.equal(byName.get("a-env")?.curated, false);
    assert.equal(byName.get("a-env")?.display_name, null);
    assert.equal(byName.get("a-env")?.owner_tenant_id, TENANT_A);
    const py = byName.get(PY_SLUG);
    assert.ok(py, "published curated python listed for tenant");
    assert.equal(py.curated, true);
    assert.equal(py.display_name, "Python (documents & data)");
    assert.equal(py.owner_tenant_id, OWNER);
    assert.deepEqual(py.vault_secrets, []);
    assert.deepEqual(py.vault_secret_names, []);
    const node = byName.get(NODE_SLUG);
    assert.ok(node, "published curated node listed for tenant");
    assert.equal(node.curated, true);
    assert.equal(node.display_name, "Node / TypeScript");
    assert.equal(node.owner_tenant_id, OWNER);
    assert.deepEqual(node.vault_secrets, []);
    assert.deepEqual(node.vault_secret_names, []);
    assert.ok(!byName.has("enclave"), "operator enclave env hidden from tenant");
    assert.ok(!byName.has("b-env"), "tenant B env hidden from tenant A");

    // Dashboard detail as tenant A.
    const detail = await call(h, "GET", `/api/environments/${PY_SLUG}`, { headers: h.asA });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.curated, true);
    assert.ok(detail.text.includes(JSON.stringify(curatedDescription(PY_SLUG))), "tenant detail description carries the curated text");
    assert.ok(detail.text.includes("CACBridge.getState"), "tenant detail carries the living contract");
    assert.ok(detail.text.includes("data-cac-state-schema"), "tenant detail carries the schema marker");
    assert.ok(detail.text.includes("cac-validate-html"), "tenant detail carries the validator name");
    assert.equal(detail.body.display_name, "Python (documents & data)");
    assert.equal(detail.body.owner_tenant_id, OWNER);
    assert.deepEqual(detail.body.vault_secrets, []);
    assert.deepEqual(detail.body.vault_secret_names, []);

    // Non-oracle detail 404s are byte-identical to a fake name.
    const enclave404 = await call(h, "GET", "/api/environments/enclave", { headers: h.asA });
    const b404 = await call(h, "GET", "/api/environments/b-env", { headers: h.asA });
    const fake404 = await call(h, "GET", `/api/environments/${FAKE}`, { headers: h.asA });
    for (const res of [enclave404, b404]) {
      assert.equal(res.status, 404);
      assert.equal(res.text, fake404.text, "cross-tenant detail 404 byte-identical to fake");
    }

    // Daemon level: tenant reads match HTTP; operator reads stay own
    // folds after a tenant read (no annotation leak into stored fold).
    const principalA = tenantPrincipal(TENANT_A);
    const ownerPrincipal = ownerBreakglassPrincipal(OWNER);
    const daemonPy = h.daemon.getEnvironmentState(PY_SLUG, principalA);
    assert.equal(daemonPy?.curated, true);
    assert.equal(daemonPy?.owner_tenant_id, OWNER);
    assert.deepEqual(daemonPy?.vault_secrets, []);
    const operatorPy = h.daemon.getEnvironmentState(PY_SLUG, ownerPrincipal);
    assert.equal(operatorPy?.curated, false, "operator fold carries no curated annotation");
    assert.equal(operatorPy?.display_name, null);
    assert.deepEqual(operatorPy?.vault_secrets, [VAULT_SECRET], "operator fold keeps its own binding");
    const operatorNames = h.daemon.listEnvironmentStates(ownerPrincipal).map((e) => e.name);
    assert.ok(operatorNames.includes("enclave"), "operator still lists enclave");
    assert.equal(h.daemon.getEnvironmentState("enclave", principalA), null);
    assert.equal(h.daemon.getEnvironmentState("b-env", principalA), null);
    assert.equal(h.daemon.getEnvironmentState(FAKE, principalA), null);
  } finally {
    await cleanupTestHarness(h);
  }
});

test("curated806: operator draft and archived curated states stay invisible to tenants", { timeout: 120_000 }, async () => {
  const h = await makeHarness();
  try {
    seedSetupEnv(h, OWNER, PY_SLUG, { script: PY_SCRIPT, state: "draft" });
    seedSetupEnv(h, OWNER, NODE_SLUG, { script: NODE_SCRIPT, state: "published", archived: true });
    seedSetupEnv(h, TENANT_A, "a-env", { state: "pending" });

    const list = await call(h, "GET", "/api/environments", { headers: h.asA });
    assert.equal(list.status, 200);
    const names = (list.body as any[]).map((e) => e.name);
    assert.deepEqual(names, ["a-env"], "no curated entries while draft or archived");

    const fake404 = await call(h, "GET", `/api/environments/${FAKE}`, { headers: h.asA });
    for (const name of [PY_SLUG, NODE_SLUG]) {
      const res = await call(h, "GET", `/api/environments/${name}`, { headers: h.asA });
      assert.equal(res.status, 404, `${name} detail 404`);
      assert.equal(res.text, fake404.text, `${name} detail byte-identical to fake`);
      assert.equal(h.daemon.getEnvironmentState(name, tenantPrincipal(TENANT_A)), null);
    }
  } finally {
    await cleanupTestHarness(h);
  }
});

async function makeHarness(opts: { spendObserver?: (event: SpendObserverEvent) => void } = {}): Promise<Harness> {
  return makeTestHarness({
    dataDirPrefix: "cac-curated806-",
    tenantId: OWNER,
    tenantA: TENANT_A,
    tenantB: TENANT_B,
    vaultEnv: { ...process.env, [VAULT_SECRET]: "operator-value-806" },
    ...(opts.spendObserver ? { spendObserver: opts.spendObserver } : {}),
  });
}

test("curated806: modify matrix answers unknown-environment for other-tenant, curated, and operator envs; setup_start guards curated slugs", { timeout: 120_000 }, async () => {
  const h = await makeHarness();
  try {
    const py = seedSetupEnv(h, OWNER, PY_SLUG, { script: PY_SCRIPT, bindVaultSecret: true });
    seedSetupEnv(h, OWNER, "enclave", { script: ENCLAVE_SCRIPT });
    seedSetupEnv(h, TENANT_B, "b-env", { state: "pending" });
    seedSetupEnv(h, TENANT_A, "a-env", { state: "pending" });

    const eventCounts = () =>
      [OWNER, TENANT_A, TENANT_B].map((tenant) => h.daemon.store.getEnvironmentEvents(tenant).length);
    const before = eventCounts();
    const sha64 = "a".repeat(64);
    const actions: Array<{ label: string; run: (name: string) => Promise<CallResult> }> = [
      { label: "approve", run: (name) => call(h, "POST", `/api/environments/${name}/approve`, { headers: { ...h.asA, "content-type": "application/json" }, body: { script_revision: 1, script_sha256: sha64 } }) },
      { label: "reject", run: (name) => call(h, "POST", `/api/environments/${name}/reject`, { headers: { ...h.asA, "content-type": "application/json" }, body: { script_revision: 1, script_sha256: sha64 } }) },
      { label: "publish", run: (name) => call(h, "POST", `/api/environments/${name}/publish`, { headers: { ...h.asA, "content-type": "application/json" }, body: { script_revision: 1, script_sha256: sha64 } }) },
      { label: "archive", run: (name) => call(h, "POST", `/api/environments/${name}/archive`, { headers: h.asA }) },
      { label: "unarchive", run: (name) => call(h, "POST", `/api/environments/${name}/unarchive`, { headers: h.asA }) },
    ];
    for (const action of actions) {
      const fake = await action.run(FAKE);
      assert.equal(fake.status, 404, `${action.label} fake-name status`);
      for (const target of ["b-env", PY_SLUG, "enclave"]) {
        const res = await action.run(target);
        assert.equal(res.status, fake.status, `${action.label} ${target} status matches fake`);
        assert.equal(normalized(res.text, target), normalized(fake.text, FAKE), `${action.label} ${target} byte-identical to fake modulo name`);
        assert.equal(res.body.error, `unknown environment ${target}`);
      }
    }
    assert.deepEqual(eventCounts(), before, "no event appended under victim, operator, or acting tenant");

    // MCP-level publish resolves the setup session under the acting
    // tenant only: a curated env's operator setup session is a miss,
    // byte-identical to a fake session id modulo the id.
    const mcp = new McpServer(h.daemon);
    const principalA = tenantPrincipal(TENANT_A);
    const curatedPublish: any = await mcp.callTool("env.publish", { session_id: py.setupSessionId }, principalA);
    const fakePublish: any = await mcp.callTool("env.publish", { session_id: "fake-session-806" }, principalA);
    assert.equal(curatedPublish.isError, true);
    assert.equal(fakePublish.isError, true);
    assert.equal(
      String(curatedPublish.content[0].text).split(py.setupSessionId).join("<id>"),
      String(fakePublish.content[0].text).split("fake-session-806").join("<id>"),
      "MCP publish miss matches fake session miss",
    );
    assert.deepEqual(eventCounts(), before, "MCP publish appended nothing anywhere");

    // setup_start for an allowlisted slug as a tenant: rejected with
    // the unknown-environment error before any registry row exists.
    for (const slug of [PY_SLUG, NODE_SLUG]) {
      await assert.rejects(
        h.daemon.startSetupSession({ environment: slug, principal: principalA }),
        (err: unknown) => err instanceof Error && err.message === `unknown environment ${slug}`,
        `${slug} setup_start rejected as unknown`,
      );
      assert.equal(h.daemon.store.getEnvironment(TENANT_A, slug), null, `${slug} registry row never created for tenant`);
    }
    assert.deepEqual(eventCounts(), before, "guarded setup_start appended nothing");
  } finally {
    await cleanupTestHarness(h);
  }
});

test("curated806: own and operator flows still work, tenant replays curated env, vault stays tenant-keyed, spend seam attributes correctly", { timeout: 180_000 }, async () => {
  const spend: SpendObserverEvent[] = [];
  const h = await makeHarness({
    spendObserver: (event) => {
      spend.push({ ...event });
      // A throwing observer must not break the curated session create
      // below; notifySpend logs and continues.
      if (event.kind === "session" && event.environment === PY_SLUG) {
        throw new Error("observer boom 806");
      }
    },
  });
  const principalA = tenantPrincipal(TENANT_A);
  const ownerPrincipal = ownerBreakglassPrincipal(OWNER);
  let consumerSessionId: string | null = null;
  try {
    const py = seedSetupEnv(h, OWNER, PY_SLUG, { script: PY_SCRIPT, bindVaultSecret: true });
    const node = seedSetupEnv(h, OWNER, NODE_SLUG, { script: READY_SCRIPT, state: "pending" });
    seedSetupEnv(h, OWNER, "enclave", { script: ENCLAVE_SCRIPT });
    const aEnv = seedSetupEnv(h, TENANT_A, "a-env", { state: "pending" });
    const jsonA = { ...h.asA, "content-type": "application/json" };
    const jsonOwner = { ...h.asOwner, "content-type": "application/json" };

    // Tenant A approves, publishes, archives, and restores its OWN env.
    const approveOwn = await call(h, "POST", "/api/environments/a-env/approve", {
      headers: jsonA,
      body: { script_revision: 1, script_sha256: aEnv.scriptSha },
    });
    assert.equal(approveOwn.status, 201, "tenant A approves own env");
    const publishOwn = await call(h, "POST", "/api/environments/a-env/publish", {
      headers: jsonA,
      body: { script_revision: 1, script_sha256: aEnv.scriptSha },
    });
    assert.equal(publishOwn.status, 202, "tenant A publishes own env");
    await waitFor("own env published", async () => {
      const state = h.daemon.store.foldEnvironmentState(TENANT_A, "a-env");
      return state?.status === "published";
    });
    const archiveOwn = await call(h, "POST", "/api/environments/a-env/archive", { headers: h.asA });
    assert.equal(archiveOwn.status, 201, "tenant A archives own env");
    const unarchiveOwn = await call(h, "POST", "/api/environments/a-env/unarchive", { headers: h.asA });
    assert.equal(unarchiveOwn.status, 201, "tenant A restores own env");

    // Operator approves, publishes, and archives a curated slug normally.
    const approveNode = await call(h, "POST", `/api/environments/${NODE_SLUG}/approve`, {
      headers: jsonOwner,
      body: { script_revision: 1, script_sha256: node.scriptSha },
    });
    assert.equal(approveNode.status, 201, "operator approves curated slug");
    const publishNode = await call(h, "POST", `/api/environments/${NODE_SLUG}/publish`, {
      headers: jsonOwner,
      body: { script_revision: 1, script_sha256: node.scriptSha },
    });
    assert.equal(publishNode.status, 202, "operator publishes curated slug");
    await waitFor("node curated published", async () => {
      const state = h.daemon.store.foldEnvironmentState(OWNER, NODE_SLUG);
      return state?.status === "published";
    });
    const archiveNode = await call(h, "POST", `/api/environments/${NODE_SLUG}/archive`, { headers: h.asOwner });
    assert.equal(archiveNode.status, 201, "operator archives curated slug");

    // Vault pull keys off the running session's tenant: a tenant
    // session in the curated environment pulls nothing, even though
    // the operator fold binds a secret to that environment.
    h.daemon.store.registerSession({
      tenant_id: TENANT_A,
      session_id: "seeded-curated-run",
      environment: PY_SLUG,
      project: "vault-check",
      provider: "local",
      provider_ref: null,
      workdir: "/tmp/seeded-curated-run",
      kind: "run",
    });
    const bootstrapToken = newVaultToken();
    h.daemon.store.putVaultBootstrap({
      tenant_id: TENANT_A,
      session_id: "seeded-curated-run",
      environment: PY_SLUG,
      bootstrap_hash: hashVaultToken(bootstrapToken),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const exchanged = await h.daemon.exchangeVaultBootstrapByToken("seeded-curated-run", bootstrapToken);
    const pulled = await h.daemon.pullVaultSecretsByCredential(exchanged.credential);
    assert.deepEqual(pulled.secrets, {}, "tenant curated session pulls no operator secrets");
    assert.equal(pulled.github_installation_token, null);
    assert.deepEqual(pulled.unavailable, [], "no operator bindings surface at all");

    // Wrong provider against the curated fold fails the provider check.
    await assert.rejects(
      h.daemon.createSession({ environment: PY_SLUG, provider: "sprites", principal: principalA }),
      /was published for provider local, not sprites/,
      "curated wrong-provider create fails provider check",
    );

    // Non-curated operator environment fails as unknown for tenant A.
    await assert.rejects(
      h.daemon.createSession({ environment: "enclave", principal: principalA }),
      (err: unknown) => err instanceof Error && err.message.startsWith("unknown environment: enclave"),
      "tenant session.create with enclave fails unknown-environment",
    );

    // Tenant A session.create on the curated env replays the operator
    // published script; the throwing spend observer does not break it.
    const created = await h.daemon.createSession({ environment: PY_SLUG, project: "consumer", principal: principalA });
    consumerSessionId = created.session_id;
    assert.equal(created.status, "provisioning");
    await waitFor("curated consumer running", async () => {
      const state = h.daemon.getState(created.session_id, principalA);
      return state?.status === "running";
    });
    const replayState = h.daemon.getState(created.session_id, principalA);
    assert.equal(replayState?.status, "running");
    const mcp = new McpServer(h.daemon);
    const marker: any = await mcp.callTool("session.read", { session_id: created.session_id, path: "tool-marker.txt" }, principalA);
    assert.equal(marker.isError, undefined, "marker read succeeds");
    assert.equal(String(marker.content[0].text), "curated-py\n", "published curated script replayed");
    const createdEvent = h.daemon.store
      .getEvents(TENANT_A, created.session_id)
      .find((e) => e.type === "session.created");
    assert.equal(createdEvent?.payload.published_script_revision, 1);
    assert.equal(createdEvent?.payload.published_script_sha256, py.scriptSha, "session.created carries operator published rev/sha");

    // Operator setup spend is observed too.
    const setup = await h.daemon.startSetupSession({ environment: "observer-setup-env", principal: ownerPrincipal });
    await h.daemon.stopSession(setup.session_id, ownerPrincipal);

    // Spend seam attribution: verify spend follows the env owner,
    // session spend follows the running tenant, setup follows actor.
    const verifyFor = (tenantId: string, environment: string) =>
      spend.filter((e) => e.kind === "verify" && e.tenantId === tenantId && e.environment === environment);
    assert.equal(verifyFor(TENANT_A, "a-env").length, 1, "own-env verify attributed to tenant A");
    assert.equal(verifyFor(OWNER, NODE_SLUG).length, 1, "curated verify attributed to operator tenant");
    assert.deepEqual(verifyFor(OWNER, NODE_SLUG)[0], { kind: "verify", tenantId: OWNER, environment: NODE_SLUG, provider: "local" });
    const sessionSpend = spend.filter((e) => e.kind === "session" && e.environment === PY_SLUG);
    assert.equal(sessionSpend.length, 1, "curated replay session spend recorded once");
    assert.deepEqual(sessionSpend[0], { kind: "session", tenantId: TENANT_A, environment: PY_SLUG, provider: "local" });
    const setupSpend = spend.filter((e) => e.kind === "setup" && e.environment === "observer-setup-env");
    assert.deepEqual(setupSpend, [{ kind: "setup", tenantId: OWNER, environment: "observer-setup-env", provider: "local" }]);
  } finally {
    if (consumerSessionId) {
      await h.daemon.stopSession(consumerSessionId, principalA).catch(() => undefined);
    }
    await cleanupTestHarness(h);
  }
});

test("curated806: tenant-kind principal for the owner tenant can setup_start a curated slug; other tenants stay rejected", { timeout: 120_000 }, async () => {
  const h = await makeHarness();
  // The operator signed in as themselves via Firebase / a per-user MCP
  // token is a tenant-kind principal whose tenantId is the daemon's
  // operator tenant. That identity owns the operator tenant, so the
  // curated-slug reservation must not reject it: it is exactly who
  // creates and publishes the curated environments.
  const ownerTenantPrincipal = tenantPrincipal(OWNER);
  let setupSessionId: string | null = null;
  try {
    const setup = await h.daemon.startSetupSession({ environment: PY_SLUG, principal: ownerTenantPrincipal });
    setupSessionId = setup.session_id;
    assert.equal(setup.environment, PY_SLUG);
    assert.ok(h.daemon.store.getEnvironment(OWNER, PY_SLUG), "registry row created under the owner tenant");

    // Owner-tenant reads resolve through the own fold, not the curated
    // fallback: no curated annotation and no duplicate list entry.
    const ownState = h.daemon.getEnvironmentState(PY_SLUG, ownerTenantPrincipal);
    assert.ok(ownState, "owner tenant reads its own curated slug state");
    assert.equal(ownState.curated, false);
    assert.equal(ownState.owner_tenant_id, OWNER);
    const listed = h.daemon.listEnvironmentStates(ownerTenantPrincipal).filter((e) => e.name === PY_SLUG);
    assert.equal(listed.length, 1, "owner tenant lists the slug exactly once (own entry)");

    // A different tenant principal is still rejected with the same
    // unknown-environment error and creates no registry row.
    await assert.rejects(
      h.daemon.startSetupSession({ environment: NODE_SLUG, principal: tenantPrincipal(TENANT_A) }),
      (err: unknown) => err instanceof Error && err.message === `unknown environment ${NODE_SLUG}`,
      "other tenant setup_start on a curated slug rejected as unknown",
    );
    assert.equal(h.daemon.store.getEnvironment(TENANT_A, NODE_SLUG), null, "no registry row created for other tenant");
  } finally {
    if (setupSessionId) {
      await h.daemon.stopSession(setupSessionId, ownerTenantPrincipal).catch(() => undefined);
    }
    await cleanupTestHarness(h);
  }
});

void test("curated806: non-owner dashboard operator sees published curated envs and cannot shadow them; owner operator owns them (ENC-1127)", { timeout: 120_000 }, async () => {
  const h = await makeHarness();
  const ownerOp = dashboardOperatorPrincipal(OWNER);
  const otherOp = dashboardOperatorPrincipal("other-admin-uid");
  let setupSessionId: string | null = null;
  try {
    // Owner-tenant dashboard operator creates and owns a curated slug.
    const setup = await h.daemon.startSetupSession({ environment: NODE_SLUG, principal: ownerOp });
    setupSessionId = setup.session_id;
    const ownState = h.daemon.getEnvironmentState(NODE_SLUG, ownerOp);
    assert.ok(ownState);
    assert.equal(ownState.curated, false);
    assert.equal(ownState.owner_tenant_id, OWNER);

    // Non-owner dashboard operator cannot shadow a curated slug.
    await assert.rejects(
      h.daemon.startSetupSession({ environment: PY_SLUG, principal: otherOp }),
      (err: unknown) => err instanceof Error && err.message === `unknown environment ${PY_SLUG}`,
    );
    assert.equal(h.daemon.store.getEnvironment("other-admin-uid", PY_SLUG), null);

    // Published curated env is visible in list and detail for non-owner dashboard operator.
    seedSetupEnv(h, OWNER, PY_SLUG, { state: "published" });
    const listed = h.daemon.listEnvironmentStates(otherOp).find((e) => e.name === PY_SLUG);
    assert.ok(listed, "published curated env listed for non-owner dashboard operator");
    assert.equal(listed.curated, true);
    assert.equal(h.daemon.getEnvironmentState(PY_SLUG, otherOp)?.curated, true);
  } finally {
    if (setupSessionId) {
      await h.daemon.stopSession(setupSessionId, ownerOp).catch(() => undefined);
    }
    await cleanupTestHarness(h);
  }
});

