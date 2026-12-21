// ENC-812: event-log growth controls. Fold-cache identity is proven
// differentially against a fresh full-replay oracle store after every
// append; budget behavior pins the duplicate-before-throw ordering.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalBroker } from "../src/broker.js";
import { EventPump } from "../src/pump.js";
import { formatRedactedConfig, loadConfig } from "../src/config.js";
import { EventStore, EventBudgetExceededError, isValidTenantEventBudgetBytes } from "../src/store.js";
import { tenantPrincipal } from "../src/principal.js";
import type { SessionEvent } from "../src/types.js";
import {
  cleanupTestHarness,
  makeTestHarness,
} from "./helpers/dashboard-harness.js";

const T = "tenant-a";
const BASE_TS = Date.parse("2026-01-01T00:00:00.000Z");

function ev(
  tenant: string,
  sid: string,
  seq: number,
  type: string,
  payload: Record<string, unknown> = {},
): SessionEvent {
  return {
    tenant_id: tenant,
    session_id: sid,
    seq,
    type: type as SessionEvent["type"],
    ts: new Date(BASE_TS + seq * 1000).toISOString(),
    payload,
  };
}

function reg(store: EventStore, tenant: string, sid: string, kind: "run" | "setup" = "run"): void {
  store.registerSession({
    tenant_id: tenant,
    session_id: sid,
    environment: "default",
    project: "growth-test",
    provider: "local",
    provider_ref: "/tmp/x",
    workdir: "/tmp/x",
    kind,
  });
}

function payloadBytes(payload: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(payload), "utf8");
}

/** Fresh full-replay oracle: a new store that only ever full-folds. */
function oracleFold(tenant: string, sid: string, events: SessionEvent[]) {
  const oracle = new EventStore(":memory:");
  try {
    reg(oracle, tenant, sid);
    for (const e of events) oracle.appendEvent(e);
    return oracle.foldSessionState(tenant, sid);
  } finally {
    oracle.close();
  }
}

/** Registry created_at is stamped per store; normalize it out of cross-store compares. */
function stripCreated<T extends { created_at: string | null }>(state: T | null): T | null {
  return state ? { ...state, created_at: "" } : state;
}

test("session fold cache is identical to full replay after every append (all event types, adversarial orderings)", () => {
  const store = new EventStore(":memory:");
  try {
    reg(store, T, "s1");
    const script: [string, Record<string, unknown>][] = [
      ["session.created", { environment: "default", project: "p", provider: "local" }],
      ["todos.updated", { todos: ["a", { text: "b", status: "done" }, { title: "c" }] }],
      ["message.posted", { text: "hello" }],
      // finished-before-started and exit-without-start are legal log shapes.
      ["tool_call.finished", { call_id: "c1", tool: "bash", duration_ms: 5, exit_status: 0 }],
      ["tool_call.started", { call_id: "c1", tool: "bash", target: "ls" }],
      ["tool_call.started", { call_id: "c2", tool: "read" }],
      ["tool_call.finished", { call_id: "c2", duration_ms: 9, exit_status: 1, error: "boom" }],
      ["process.exited", { process_id: "ghost", exit_code: 3 }],
      ["process.started", { process_id: "p1", command: "sleep 1", pid: 42 }],
      ["process.exited", { process_id: "p1", exit_code: 0 }],
      ["session.waiting", { question: "which way?" }],
      ["session.resumed", {}],
      ["intent.note_left", { text: "a note" }],
      ["checkpoint.created", { ref: "ck-1" }],
      ["session.heartbeat", {}],
      ["session.completed", { summary: "all done" }],
      // Sticky terminal: stopped after done must not erase "done".
      ["session.state_changed", { status: "stopped" }],
      ["session.archived", {}],
      ["session.unarchived", {}],
      ["session.failed", { error: "later failure" }],
      // Sticky terminal again: stopped after failed stays failed.
      ["session.state_changed", { status: "stopped" }],
    ];
    const seen: SessionEvent[] = [];
    let activityBeforeArchive: string | null = null;
    script.forEach(([type, payload], i) => {
      const e = ev(T, "s1", i + 1, type, payload);
      seen.push(e);
      assert.equal(store.appendEvent(e), "appended", `seq ${e.seq} (${type})`);
      const folded = store.foldSessionState(T, "s1")!;
      assert.deepEqual(stripCreated(folded), stripCreated(oracleFold(T, "s1", seen)), `fold identical at seq ${e.seq} (${type})`);
      if (type === "session.state_changed" && e.seq === 17) {
        assert.equal(folded.status, "done", "terminal done is sticky against stopped");
        activityBeforeArchive = folded.last_activity_at;
      }
      if (type === "session.archived") {
        assert.equal(folded.archived, true);
        assert.equal(folded.last_activity_at, activityBeforeArchive, "archived does not move last_activity_at");
        assert.equal(folded.last_seq, e.seq);
        assert.equal(folded.event_count, e.seq);
      }
      if (type === "session.unarchived") {
        assert.equal(folded.archived, false);
        assert.equal(folded.archived_at, null);
        assert.equal(folded.last_activity_at, activityBeforeArchive, "unarchived does not move last_activity_at");
      }
      if (type === "session.state_changed" && e.seq === 21) {
        assert.equal(folded.status, "failed", "terminal failed is sticky against stopped");
      }
    });
  } finally {
    store.close();
  }
});

test("duplicate appends never touch the fold cache", () => {
  const store = new EventStore(":memory:");
  try {
    reg(store, T, "s1");
    const e1 = ev(T, "s1", 1, "message.posted", { text: "one" });
    const e2 = ev(T, "s1", 2, "message.posted", { text: "two" });
    store.appendEvent(e1);
    const before = store.foldSessionState(T, "s1");
    assert.equal(store.appendEvent(ev(T, "s1", 1, "message.posted", { text: "CHANGED" })), "duplicate");
    assert.equal(store.appendEvent(e1), "duplicate");
    assert.deepEqual(store.foldSessionState(T, "s1"), before);
    assert.equal(store.countEvents(T, "s1"), 1);
    // Incremental path still applies the next contiguous event exactly once.
    store.appendEvent(e2);
    assert.deepEqual(stripCreated(store.foldSessionState(T, "s1")), stripCreated(oracleFold(T, "s1", [e1, e2])));
  } finally {
    store.close();
  }
});

test("out-of-order gap drops the cache entry and refolds to the oracle", () => {
  const store = new EventStore(":memory:");
  try {
    reg(store, T, "s1");
    const e1 = ev(T, "s1", 1, "message.posted", { text: "one" });
    const e2 = ev(T, "s1", 2, "message.posted", { text: "two" });
    const e3 = ev(T, "s1", 3, "message.posted", { text: "three" });
    store.appendEvent(e1);
    store.foldSessionState(T, "s1")!; // cache entry at lastSeq 1
    store.appendEvent(e3); // gap: 3 !== 2, entry dropped
    assert.deepEqual(stripCreated(store.foldSessionState(T, "s1")), stripCreated(oracleFold(T, "s1", [e1, e3])));
    store.appendEvent(e2); // fills the gap underneath the cached max seq
    assert.deepEqual(stripCreated(store.foldSessionState(T, "s1")), stripCreated(oracleFold(T, "s1", [e1, e2, e3])));
    const e4 = ev(T, "s1", 4, "message.posted", { text: "four" });
    store.appendEvent(e4); // contiguous again on the rebuilt entry
    assert.deepEqual(stripCreated(store.foldSessionState(T, "s1")), stripCreated(oracleFold(T, "s1", [e1, e2, e3, e4])));
  } finally {
    store.close();
  }
});

test("returned folds are clones: caller mutation never reaches the cache", () => {
  const store = new EventStore(":memory:");
  try {
    reg(store, T, "s1");
    reg(store, T, "setup-1", "setup");
    store.upsertEnvironment(T, "alpha", "sprites");
    store.appendEvent(ev(T, "s1", 1, "message.posted", { text: "hi" }));
    store.appendEvent(ev(T, "s1", 2, "tool_call.started", { call_id: "c1", tool: "bash" }));
    store.appendEvent(ev(T, "setup-1", 1, "env.script_updated", { environment: "alpha", script: "echo a", script_revision: 1 }));

    const s = store.foldSessionState(T, "s1")!;
    s.messages.push({ ts: "1999-01-01T00:00:00.000Z", text: "forged" });
    s.status = "failed";
    s.tool_calls[0].tool = "forged";
    s.todos.push({ text: "forged", status: "pending" });
    const sAgain = store.foldSessionState(T, "s1")!;
    assert.equal(sAgain.messages.length, 1);
    assert.equal(sAgain.status, "running");
    assert.equal(sAgain.tool_calls[0].tool, "bash");
    assert.equal(sAgain.todos.length, 0);

    const env = store.foldEnvironmentState(T, "alpha")!;
    env.vault_secret_names = ["FORGED"]; // the daemon.ts assignment pattern
    env.script_history.push({ script_revision: 99, script: "forged", script_sha256: "x", ts: "1999-01-01T00:00:00.000Z", published_as_version: null });
    env.current_script = "forged";
    const envAgain = store.foldEnvironmentState(T, "alpha")!;
    assert.deepEqual(envAgain.vault_secret_names, []);
    assert.equal(envAgain.script_history.length, 1);
    assert.equal(envAgain.current_script, "echo a");
  } finally {
    store.close();
  }
});

test("restart equivalence: cold fold after reopen matches the warm fold", () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-growth-restart-"));
  const path = join(dir, "events.db");
  try {
    const events = [
      ev(T, "s1", 1, "session.created", { environment: "default", project: "p", provider: "local" }),
      ev(T, "s1", 2, "message.posted", { text: "one" }),
      ev(T, "s1", 3, "session.completed", { summary: "done" }),
    ];
    const first = new EventStore(path);
    reg(first, T, "s1");
    for (const e of events) first.appendEvent(e);
    const warm = first.foldSessionState(T, "s1");
    first.close();

    const reopened = new EventStore(path);
    try {
      assert.deepEqual(reopened.foldSessionState(T, "s1"), warm);
      const e4 = ev(T, "s1", 4, "message.posted", { text: "after restart" });
      reopened.appendEvent(e4);
      assert.deepEqual(stripCreated(reopened.foldSessionState(T, "s1")), stripCreated(oracleFold(T, "s1", [...events, e4])));
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cache eviction is bounded and evicted folds still match the oracle", () => {
  const store = new EventStore(":memory:");
  try {
    const total = 600; // beyond the 512 session cap
    for (let i = 0; i < total; i++) {
      const sid = `s-${i}`;
      reg(store, T, sid);
      store.appendEvent(ev(T, sid, 1, "message.posted", { text: `m${i}` }));
      store.foldSessionState(T, sid); // fills the cache, evicting the oldest
    }
    // Oldest (evicted) and newest (cached) sessions both stay identical.
    for (const sid of ["s-0", `s-${total - 1}`]) {
      const e2 = ev(T, sid, 2, "message.posted", { text: "second" });
      store.appendEvent(e2);
      const e1 = ev(T, sid, 1, "message.posted", { text: sid === "s-0" ? "m0" : `m${total - 1}` });
      assert.deepEqual(stripCreated(store.foldSessionState(T, sid)), stripCreated(oracleFold(T, sid, [e1, e2])), sid);
    }
  } finally {
    store.close();
  }
});

test("env fold cache matches full replay across interleaved setup sessions; registry writes invalidate", () => {
  const store = new EventStore(":memory:");
  const oracle = new EventStore(":memory:");
  try {
    for (const s of [store, oracle]) {
      reg(s, T, "setup-1", "setup");
      reg(s, T, "setup-2", "setup");
      s.upsertEnvironment(T, "alpha", "sprites");
      s.upsertEnvironment(T, "beta", "local");
      s.upsertEnvironment(T, "default", "local");
    }
    const script: SessionEvent[] = [
      ev(T, "setup-1", 1, "env.setup_started", { environment: "alpha" }),
      ev(T, "setup-2", 1, "env.setup_started", { environment: "beta" }),
      ev(T, "setup-1", 2, "env.script_updated", { environment: "alpha", script: "echo a1", script_revision: 1 }),
      ev(T, "setup-2", 2, "env.script_updated", { environment: "beta", script: "echo b1", script_revision: 1 }),
      ev(T, "setup-1", 3, "env.approval_requested", { environment: "alpha", script_revision: 1 }),
      ev(T, "setup-1", 4, "env.approved", { environment: "alpha", script_revision: 1 }),
      ev(T, "setup-1", 5, "env.secret_bound", { environment: "alpha", secret_name: "TOK" }),
      ev(T, "setup-2", 3, "env.secret_bound", { environment: "beta", secret_name: "OTHER" }),
      ev(T, "setup-1", 6, "env.publish_started", { environment: "alpha", script_revision: 1, target_version: 1, provider: "sprites" }),
      ev(T, "setup-1", 7, "env.published", { environment: "alpha", version: 1, script_revision: 1, checkpoint_ref: "ck-a", provider: "sprites" }),
      ev(T, "setup-1", 8, "env.secret_unbound", { environment: "alpha", secret_name: "TOK" }),
      ev(T, "setup-2", 4, "env.rejected", { environment: "beta" }),
      ev(T, "setup-2", 5, "env.archived", { environment: "beta" }),
    ];
    for (const e of script) {
      store.appendEvent(e);
      oracle.appendEvent(e);
      for (const name of ["alpha", "beta"]) {
        assert.deepEqual(
          stripCreated(store.foldEnvironmentState(T, name)),
          stripCreated(oracle.foldEnvironmentState(T, name)),
          `${name} identical after ${e.type} seq ${e.seq} on ${e.session_id}`,
        );
      }
    }
    const alpha = store.foldEnvironmentState(T, "alpha")!;
    assert.equal(alpha.status, "published");
    assert.equal(alpha.script_history[0].published_as_version, 1);

    // Registry write with no event moves a seeded fold field: the
    // memoized beta fold must drop and refold with the new checkpoint.
    assert.equal(store.foldEnvironmentState(T, "beta")!.checkpoint_ref, null);
    store.updateEnvironmentCheckpoint(T, "beta", "ck-b2");
    oracle.updateEnvironmentCheckpoint(T, "beta", "ck-b2");
    assert.equal(store.foldEnvironmentState(T, "beta")!.checkpoint_ref, "ck-b2");
    assert.deepEqual(stripCreated(store.foldEnvironmentState(T, "beta")), stripCreated(oracle.foldEnvironmentState(T, "beta")));
    // The other tenant's same-named env is untouched by tenant-a writes.
    oracle.upsertEnvironment("tenant-b", "beta", "local");
    assert.equal(oracle.foldEnvironmentState("tenant-b", "beta")!.checkpoint_ref, null);

    // Missing-environment env event: fail-safe drop, fold still identical.
    const orphan = ev(T, "setup-2", 6, "env.script_updated", { script: "echo orphan" });
    store.appendEvent(orphan);
    oracle.appendEvent(orphan);
    assert.deepEqual(stripCreated(store.foldEnvironmentState(T, "beta")), stripCreated(oracle.foldEnvironmentState(T, "beta")));

    // Upsert of a brand-new environment is foldable immediately after.
    store.upsertEnvironment(T, "gamma", "local");
    oracle.upsertEnvironment(T, "gamma", "local");
    assert.deepEqual(stripCreated(store.foldEnvironmentState(T, "gamma")), stripCreated(oracle.foldEnvironmentState(T, "gamma")));
    assert.equal(store.foldEnvironmentState(T, "gamma")!.provider, "local");

    // listEnvironmentStates agrees with individual folds.
    const listed = store.listEnvironmentStates(T);
    for (const s of listed) {
      assert.deepEqual(s, store.foldEnvironmentState(T, s.name), `list ${s.name}`);
    }

    // The "default" override applies at materialize time, cache or not.
    const def = ev(T, "setup-1", 9, "env.archived", { environment: "default" });
    store.appendEvent(def);
    oracle.appendEvent(def);
    const defFold = store.foldEnvironmentState(T, "default")!;
    assert.equal(defFold.status, "published");
    assert.equal(defFold.archived, false);
    assert.deepEqual(stripCreated(defFold), stripCreated(oracle.foldEnvironmentState(T, "default")));

    // Literal end-state pins (catch a stale cache even if both stores agreed).
    assert.deepEqual(alpha.vault_secrets, [], "secret_unbound reached the cached fold");
    assert.equal(store.foldEnvironmentState(T, "alpha")!.checkpoint_ref, "ck-a");
    const betaEnd = store.foldEnvironmentState(T, "beta")!;
    assert.equal(betaEnd.archived, true);
    assert.equal(betaEnd.current_script, "echo b1", "orphan script event stayed out of beta");

    // From-scratch full replay agrees with every cached fold.
    const fresh = new EventStore(":memory:");
    try {
      reg(fresh, T, "setup-1", "setup");
      reg(fresh, T, "setup-2", "setup");
      fresh.upsertEnvironment(T, "alpha", "sprites");
      fresh.upsertEnvironment(T, "beta", "local");
      fresh.upsertEnvironment(T, "default", "local");
      fresh.upsertEnvironment(T, "gamma", "local");
      for (const e of [...script, orphan, def]) fresh.appendEvent(e);
      fresh.updateEnvironmentCheckpoint(T, "beta", "ck-b2");
      for (const name of ["alpha", "beta", "default", "gamma"]) {
        assert.deepEqual(stripCreated(store.foldEnvironmentState(T, name)), stripCreated(fresh.foldEnvironmentState(T, name)), `fresh replay ${name}`);
      }
    } finally {
      fresh.close();
    }
  } finally {
    store.close();
    oracle.close();
  }
});

test("published checkpoint fields fold from env.published and clear only on a matching reap (ENC-1080)", () => {
  const store = new EventStore(":memory:");
  try {
    reg(store, T, "setup-cp", "setup");
    store.upsertEnvironment(T, "cp-main", "sprites");
    store.upsertEnvironment(T, "cp-legacy", "sprites");
    store.upsertEnvironment(T, "cp-invalid", "sprites");
    const sha = "a".repeat(64);
    store.appendEvent(
      ev(T, "setup-cp", 1, "env.published", {
        environment: "cp-main",
        version: 1,
        script_revision: 1,
        checkpoint_ref: "ck-1",
        checkpoint_source_ref: "src-1",
        checkpoint_sha256: sha,
        checkpoint_revision: 3,
        provider: "sprites",
      }),
    );
    let state = store.foldEnvironmentState(T, "cp-main")!;
    assert.equal(state.published_checkpoint_ref, "ck-1");
    assert.equal(state.published_checkpoint_source_ref, "src-1");
    assert.equal(state.published_checkpoint_sha256, sha);
    assert.equal(state.published_checkpoint_revision, 3);
    assert.equal(state.checkpoint_ref, "ck-1");

    // A reap for a superseded checkpoint leaves the current one intact.
    store.appendEvent(
      ev(T, "setup-cp", 2, "env.checkpoint_reaped", {
        environment: "cp-main",
        checkpoint_ref: "ck-old",
        checkpoint_source_ref: "src-0",
        reason: "superseded",
      }),
    );
    state = store.foldEnvironmentState(T, "cp-main")!;
    assert.equal(state.published_checkpoint_ref, "ck-1");
    assert.equal(state.published_checkpoint_revision, 3);
    assert.equal(state.checkpoint_ref, "ck-1");

    // A matching reap clears the published fields and the legacy slot.
    store.appendEvent(
      ev(T, "setup-cp", 3, "env.checkpoint_reaped", {
        environment: "cp-main",
        checkpoint_ref: "ck-1",
        checkpoint_source_ref: "src-1",
        reason: "reaped upstream",
      }),
    );
    state = store.foldEnvironmentState(T, "cp-main")!;
    assert.equal(state.published_checkpoint_ref, null);
    assert.equal(state.published_checkpoint_source_ref, null);
    assert.equal(state.published_checkpoint_sha256, null);
    assert.equal(state.published_checkpoint_revision, null);
    assert.equal(state.checkpoint_ref, null);

    // Legacy publish without checkpoint fields folds nulls, no throw.
    store.appendEvent(
      ev(T, "setup-cp", 4, "env.published", {
        environment: "cp-legacy",
        version: 1,
        script_revision: 1,
        provider: "local",
      }),
    );
    const legacy = store.foldEnvironmentState(T, "cp-legacy")!;
    assert.equal(legacy.published_checkpoint_ref, null);
    assert.equal(legacy.published_checkpoint_source_ref, null);
    assert.equal(legacy.published_checkpoint_sha256, null);
    assert.equal(legacy.published_checkpoint_revision, null);

    // Invalid checkpoint values fold as null field by field.
    store.appendEvent(
      ev(T, "setup-cp", 5, "env.published", {
        environment: "cp-invalid",
        version: 1,
        script_revision: 1,
        checkpoint_ref: "ck-bad",
        checkpoint_source_ref: "",
        checkpoint_sha256: "not-hex",
        checkpoint_revision: 0,
        provider: "sprites",
      }),
    );
    const invalid = store.foldEnvironmentState(T, "cp-invalid")!;
    assert.equal(invalid.published_checkpoint_ref, "ck-bad");
    assert.equal(invalid.published_checkpoint_source_ref, null);
    assert.equal(invalid.published_checkpoint_sha256, null);
    assert.equal(invalid.published_checkpoint_revision, null);

    // A legacy republish clears both slots, legacy slot included.
    store.appendEvent(
      ev(T, "setup-cp", 6, "env.published", {
        environment: "cp-invalid",
        version: 2,
        script_revision: 1,
        provider: "local",
      }),
    );
    const republished = store.foldEnvironmentState(T, "cp-invalid")!;
    assert.equal(republished.published_checkpoint_ref, null);
    assert.equal(republished.published_checkpoint_source_ref, null);
    assert.equal(republished.published_checkpoint_sha256, null);
    assert.equal(republished.published_checkpoint_revision, null);
    assert.equal(republished.checkpoint_ref, null);
  } finally {
    store.close();
  }
});

test("tenant budget boundary: exact-limit append passes, one byte over throws and does not persist", () => {
  const p1 = { text: "x" };
  const p2 = { text: "yy" };
  const budget = payloadBytes(p1) + payloadBytes(p2);
  const store = new EventStore(":memory:", { tenantEventBudgetBytes: budget });
  try {
    reg(store, T, "s1");
    let fired = 0;
    store.onAppend(() => {
      fired += 1;
    });
    assert.equal(store.appendEvent(ev(T, "s1", 1, "message.posted", p1)), "appended");
    assert.equal(store.appendEvent(ev(T, "s1", 2, "message.posted", p2)), "appended", "exact-limit append passes");
    assert.throws(
      () => store.appendEvent(ev(T, "s1", 3, "message.posted", { text: "z" })),
      EventBudgetExceededError,
    );
    assert.equal(store.countEvents(T, "s1"), 2, "rejected event not persisted");
    assert.equal(store.lastSeq(T, "s1"), 2);
    assert.equal(fired, 2, "listeners never fire for rejected events");
  } finally {
    store.close();
  }
});

test("duplicate probe precedes the budget throw (tenant budget and per-event cap)", () => {
  const p1 = { text: "x" };
  const dir = mkdtempSync(join(tmpdir(), "cac-growth-dup-"));
  const path = join(dir, "events.db");
  try {
    const seed = new EventStore(path);
    reg(seed, T, "s1");
    const e1 = ev(T, "s1", 1, "message.posted", p1);
    seed.appendEvent(e1);
    seed.close();

    // Reopen with the budget already exactly consumed by the stored row.
    const store = new EventStore(path, {
      tenantEventBudgetBytes: payloadBytes(p1),
      maxEventBytes: payloadBytes(p1) - 1,
    });
    try {
      assert.equal(store.appendEvent(e1), "duplicate", "stored redelivery acks despite both budgets");
      assert.equal(store.countEvents(T, "s1"), 1);
      assert.throws(
        () => store.appendEvent(ev(T, "s1", 2, "message.posted", { text: "new" })),
        EventBudgetExceededError,
      );
      assert.throws(
        () => store.appendEvent(ev(T, "s1", 3, "message.posted", { text: "a much longer payload than the cap" })),
        EventBudgetExceededError,
        "per-event cap rejects new oversized events",
      );
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archived/unarchived are exempt from rejection but still counted", () => {
  const p1 = { text: "x" };
  const pArch: Record<string, unknown> = { pad: "12345678901234567890" };
  const pSmall = { text: "y" };
  // Budget fits p1 + archived exactly; pSmall would fit only if the
  // archived payload were not counted.
  const budget = payloadBytes(p1) + payloadBytes(pArch);
  assert.ok(payloadBytes(pSmall) <= payloadBytes(pArch), "test premise: small payload fits the archived slack");
  const store = new EventStore(":memory:", { tenantEventBudgetBytes: budget });
  try {
    reg(store, T, "s1");
    store.appendEvent(ev(T, "s1", 1, "message.posted", p1));
    assert.equal(store.appendEvent(ev(T, "s1", 2, "session.archived", pArch)), "appended");
    assert.equal(store.appendEvent(ev(T, "s1", 3, "session.unarchived", pArch)), "appended", "exempt even past the limit");
    assert.throws(
      () => store.appendEvent(ev(T, "s1", 4, "message.posted", pSmall)),
      EventBudgetExceededError,
      "exempt payloads counted toward the budget",
    );
    assert.equal(store.countEvents(T, "s1"), 3);
  } finally {
    store.close();
  }
});

test("per-event cap boundary: exact passes, one byte over throws", () => {
  const exact = { text: "12345" };
  const store = new EventStore(":memory:", { maxEventBytes: payloadBytes(exact) });
  try {
    reg(store, T, "s1");
    assert.equal(store.appendEvent(ev(T, "s1", 1, "message.posted", exact)), "appended");
    assert.throws(
      () => store.appendEvent(ev(T, "s1", 2, "message.posted", { text: "123456" })),
      EventBudgetExceededError,
    );
    assert.equal(store.countEvents(T, "s1"), 1);
  } finally {
    store.close();
  }
});

test("budgets and folds are per-tenant: one tenant's usage never affects another", () => {
  const p1 = { text: "x" };
  const store = new EventStore(":memory:", { tenantEventBudgetBytes: payloadBytes(p1) });
  try {
    reg(store, "tenant-a", "shared-id");
    reg(store, "tenant-b", "shared-id");
    reg(store, "tenant-a", "a-only");
    store.appendEvent(ev("tenant-a", "shared-id", 1, "message.posted", p1));
    assert.throws(
      () => store.appendEvent(ev("tenant-a", "shared-id", 2, "message.posted", p1)),
      EventBudgetExceededError,
      "tenant-a is at its own limit",
    );
    assert.equal(store.appendEvent(ev("tenant-b", "shared-id", 1, "message.posted", { text: "b" })), "appended", "tenant-b has its own counter");
    assert.equal(store.foldSessionState("tenant-a", "shared-id")!.messages[0].text, "x");
    assert.equal(store.foldSessionState("tenant-b", "shared-id")!.messages[0].text, "b");
    assert.equal(store.foldSessionState("tenant-b", "a-only"), null, "cross-tenant session fold is null");
    assert.deepEqual(store.getEvents("tenant-b", "a-only"), []);
  } finally {
    store.close();
  }
});

test("pump: over-budget event dead-letters after retries; other tenants persist; no listener fire", async () => {
  const p1 = { text: "x" };
  const store = new EventStore(":memory:", { tenantEventBudgetBytes: payloadBytes(p1) });
  const broker = new LocalBroker(":memory:", { leaseMs: 5_000, maxAttempts: 3 });
  const pump = new EventPump(broker, store);
  try {
    reg(store, T, "s1");
    reg(store, "tenant-b", "s1");
    const fired: SessionEvent[] = [];
    store.onAppend((e) => fired.push(e));
    await broker.publish(ev(T, "s1", 1, "message.posted", p1));
    await broker.publish(ev(T, "s1", 2, "message.posted", p1)); // over budget: nack until DLQ
    await broker.publish(ev("tenant-b", "s1", 1, "message.posted", p1));
    await pump.drain();

    assert.equal(await broker.pendingCount(), 0);
    assert.equal(store.countEvents(T, "s1"), 1, "over-budget event never persisted");
    assert.equal(store.countEvents("tenant-b", "s1"), 1, "other tenant unaffected");
    assert.equal(fired.length, 2, "listeners fired only for persisted events");
    const dlq = await broker.listDlq(T);
    assert.equal(dlq.length, 1);
    assert.equal(dlq[0].seq, 2);
    assert.equal(dlq[0].attempts, 3);
    assert.match(dlq[0].last_error, /budget/);
  } finally {
    broker.close();
    store.close();
  }
});

test("getStorageStats: per-tenant counts/bytes, database pages, file sizes; :memory: skips files", () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-growth-stats-"));
  const path = join(dir, "events.db");
  try {
    const store = new EventStore(path);
    reg(store, "tenant-a", "s1");
    reg(store, "tenant-b", "s1");
    const a1 = { text: "alpha" };
    const a2 = { text: "beta!" };
    const b1 = { summary: "b" };
    store.appendEvent(ev("tenant-a", "s1", 1, "message.posted", a1));
    store.appendEvent(ev("tenant-a", "s1", 2, "message.posted", a2));
    store.appendEvent(ev("tenant-b", "s1", 1, "session.completed", b1));

    const stats = store.getStorageStats();
    assert.deepEqual(stats.tenants, [
      { tenantId: "tenant-a", events: 2, payloadBytes: payloadBytes(a1) + payloadBytes(a2) },
      { tenantId: "tenant-b", events: 1, payloadBytes: payloadBytes(b1) },
    ]);
    assert.ok(stats.database.bytes > 0, "page_count * page_size");
    assert.ok(stats.database.freelistBytes >= 0);
    assert.ok(stats.files !== null, "file-backed store reports file sizes");
    assert.equal(stats.files.eventsDbBytes, statSync(path).size);
    assert.ok(stats.files.eventsDbWalBytes >= 0);
    store.close();

    const mem = new EventStore(":memory:");
    try {
      reg(mem, "tenant-a", "s1");
      mem.appendEvent(ev("tenant-a", "s1", 1, "message.posted", a1));
      const memStats = mem.getStorageStats();
      assert.equal(memStats.files, null, ":memory: store has no files");
      assert.deepEqual(memStats.tenants, [
        { tenantId: "tenant-a", events: 1, payloadBytes: payloadBytes(a1) },
      ]);
      assert.ok(memStats.database.bytes > 0);
    } finally {
      mem.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /api/system carries storage for the operator and stays 404 for tenant principals", { timeout: 60_000 }, async () => {
  const h = await makeTestHarness({ dataDirPrefix: "cac-growth-system-", tenantId: "owner-tenant" });
  try {
    const payload = { text: "seeded" };
    reg(h.daemon.store, "tenant-a", "seed-1");
    h.daemon.store.appendEvent(ev("tenant-a", "seed-1", 1, "message.posted", payload));

    const tenantRes = await fetch(h.base + "/api/system", { headers: h.asA });
    assert.equal(tenantRes.status, 404);
    await tenantRes.text();

    const ownerRes = await fetch(h.base + "/api/system", { headers: h.asOwner });
    assert.equal(ownerRes.status, 200);
    const body = (await ownerRes.json());
    assert.ok(body.storage, "storage block present for operator");
    assert.deepEqual(
      body.storage.tenants.find((t: any) => t.tenantId === "tenant-a"),
      { tenantId: "tenant-a", events: 1, payloadBytes: payloadBytes(payload) },
    );
    assert.ok(body.storage.database.bytes > 0);
    assert.ok(body.storage.files.eventsDbBytes > 0);
    assert.equal(typeof body.storage.dataDirFreeBytes, "number");
    assert.ok(body.storage.dataDirFreeBytes > 0);

    // Daemon-level gate mirrors the route: tenant principals are refused.
    assert.throws(() => h.daemon.getStorageStats(tenantPrincipal("tenant-a")), /operator-only/);
  } finally {
    await cleanupTestHarness(h);
  }
});

test("storage budgets in config: file, env override, strict validation, redacted print", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cac-growth-config-"));
  try {
    const absent = loadConfig({ cwd, env: {} });
    assert.deepEqual(absent.storage, { tenantEventBudgetBytes: undefined, maxEventBytes: undefined });
    assert.deepEqual(formatRedactedConfig(absent).storage, { tenantEventBudgetBytes: null, maxEventBytes: null });

    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({ storage: { tenantEventBudgetBytes: 1234, maxEventBytes: 99 } }),
    );
    const fromFile = loadConfig({ cwd, env: {} });
    assert.deepEqual(fromFile.storage, { tenantEventBudgetBytes: 1234, maxEventBytes: 99 });

    const overridden = loadConfig({
      cwd,
      env: { CAC_TENANT_EVENT_BUDGET_BYTES: "777", CAC_MAX_EVENT_BYTES: "55" },
    });
    assert.deepEqual(overridden.storage, { tenantEventBudgetBytes: 777, maxEventBytes: 55 });
    assert.deepEqual(formatRedactedConfig(overridden).storage, {
      tenantEventBudgetBytes: 777,
      maxEventBytes: 55,
    });

    for (const bad of ["0", "-5", "1.5", "abc", "12x"]) {
      assert.throws(
        () => loadConfig({ cwd, env: { CAC_TENANT_EVENT_BUDGET_BYTES: bad } }),
        /config error: CAC_TENANT_EVENT_BUDGET_BYTES/,
        `env value ${bad}`,
      );
      assert.throws(
        () => loadConfig({ cwd, env: { CAC_MAX_EVENT_BYTES: bad } }),
        /config error: CAC_MAX_EVENT_BYTES/,
        `env value ${bad}`,
      );
    }
    for (const bad of [0, -1, 1.5]) {
      writeFileSync(join(cwd, "cac.json"), JSON.stringify({ storage: { tenantEventBudgetBytes: bad } }));
      assert.throws(() => loadConfig({ cwd, env: {} }), /config error: storage\.tenantEventBudgetBytes/, `file value ${bad}`);
    }
    writeFileSync(join(cwd, "cac.json"), JSON.stringify({ storage: "nope" }));
    assert.throws(() => loadConfig({ cwd, env: {} }), /config error: storage must be an object/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});




test("storage stats after restart equal the seeded rows; repeated calls and appends stay consistent", () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-growth-stats-restart-"));
  const path = join(dir, "events.db");
  try {
    const a1 = { text: "alpha" };
    const a2 = { text: "beta!" };
    const b1 = { summary: "b" };
    const a3 = { text: "gamma" };
    const seed = new EventStore(path);
    reg(seed, "tenant-a", "s1");
    reg(seed, "tenant-b", "s1");
    seed.appendEvent(ev("tenant-a", "s1", 1, "message.posted", a1));
    seed.appendEvent(ev("tenant-a", "s1", 2, "message.posted", a2));
    seed.appendEvent(ev("tenant-b", "s1", 1, "session.completed", b1));
    seed.close();

    // Reopened store: the one-time seed must reproduce exactly the
    // per-tenant numbers of the rows already on disk.
    const reopened = new EventStore(path);
    try {
      const expected = [
        { tenantId: "tenant-a", events: 2, payloadBytes: payloadBytes(a1) + payloadBytes(a2) },
        { tenantId: "tenant-b", events: 1, payloadBytes: payloadBytes(b1) },
      ];
      assert.deepEqual(reopened.getStorageStats().tenants, expected, "stats-after-restart equality");
      assert.deepEqual(reopened.getStorageStats().tenants, expected, "repeated stats calls are identical");
      // Appends after the seed accrue into the same counters.
      reopened.appendEvent(ev("tenant-a", "s1", 3, "message.posted", a3));
      const afterAppend = [
        { tenantId: "tenant-a", events: 3, payloadBytes: payloadBytes(a1) + payloadBytes(a2) + payloadBytes(a3) },
        { tenantId: "tenant-b", events: 1, payloadBytes: payloadBytes(b1) },
      ];
      assert.deepEqual(reopened.getStorageStats().tenants, afterAppend);
      assert.deepEqual(reopened.getStorageStats().tenants, afterAppend, "repeated stats after append are identical");
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usage counters are seeded at construction, not lazily on first stats/append", () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-growth-seed-construction-"));
  const path = join(dir, "events.db");
  try {
    const a1 = { text: "alpha" };
    const seed = new EventStore(path);
    reg(seed, "tenant-a", "s1");
    seed.appendEvent(ev("tenant-a", "s1", 1, "message.posted", a1));
    seed.close();

    // Fresh store on the pre-populated file: no append and no prior
    // stats call on THIS store before the assertion below. A second
    // store then appends behind its back — if seeding were lazy, this
    // store's first stats call would pick that row up; construction-
    // time seeding means it must not.
    const fresh = new EventStore(path);
    try {
      const other = new EventStore(path);
      try {
        // Session already registered by the seed store; append directly.
        other.appendEvent(ev("tenant-a", "s1", 2, "message.posted", { text: "sneaky" }));
      } finally {
        other.close();
      }
      assert.deepEqual(fresh.getStorageStats().tenants, [
        { tenantId: "tenant-a", events: 1, payloadBytes: payloadBytes(a1) },
      ]);
    } finally {
      fresh.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("EventStore rejects a 0 budget instead of treating it as unlimited", () => {
  assert.throws(() => new EventStore(":memory:", { tenantEventBudgetBytes: 0 }), /positive integer/);
  assert.throws(() => new EventStore(":memory:", { maxEventBytes: 0 }), /positive integer/);
});

test("EventStore owns the tenant event budget: get/set, validation predicate, and error message", () => {
  assert.equal(isValidTenantEventBudgetBytes(null), true);
  assert.equal(isValidTenantEventBudgetBytes(5), true);
  assert.equal(isValidTenantEventBudgetBytes(0), false);
  assert.equal(isValidTenantEventBudgetBytes(-1), false);
  assert.equal(isValidTenantEventBudgetBytes(1.5), false);
  assert.equal(isValidTenantEventBudgetBytes("5"), false);
  assert.equal(isValidTenantEventBudgetBytes(undefined), false);

  const store = new EventStore(":memory:", { tenantEventBudgetBytes: 1000 });
  try {
    assert.equal(store.getTenantEventBudgetBytes(), 1000);
    assert.equal(store.setTenantEventBudgetBytes(2000), 2000);
    assert.equal(store.getTenantEventBudgetBytes(), 2000);
    assert.throws(
      () => store.setTenantEventBudgetBytes(0),
      /tenant event budget bytes must be a positive integer or null/,
    );
    assert.throws(
      () => store.setTenantEventBudgetBytes(1.5),
      /tenant event budget bytes must be a positive integer or null/,
    );
    assert.equal(store.getTenantEventBudgetBytes(), 2000, "failed set leaves the budget unchanged");
    assert.equal(store.setTenantEventBudgetBytes(null), null);
    assert.equal(store.getTenantEventBudgetBytes(), null);
  } finally {
    store.close();
  }
});

test("hasEventType answers existence by type without loading the log (ENC-1013)", () => {
  const store = new EventStore(":memory:");
  try {
    reg(store, T, "s1");
    reg(store, T, "s2");
    assert.equal(store.hasEventType(T, "s1", "session.diff_captured"), false, "empty log has no event");
    store.appendEvent(ev(T, "s1", 1, "session.created"));
    store.appendEvent(ev(T, "s1", 2, "session.diff_captured", { base: "abc", diff: "d", truncated: false }));
    store.appendEvent(ev(T, "s2", 1, "session.created"));
    assert.equal(store.hasEventType(T, "s1", "session.diff_captured"), true);
    assert.equal(store.hasEventType(T, "s1", "session.created"), true);
    assert.equal(store.hasEventType(T, "s2", "session.diff_captured"), false, "other session unaffected");
    assert.equal(store.hasEventType(T, "s1", "session.failed"), false, "absent type");
    assert.equal(store.hasEventType("tenant-b", "s1", "session.diff_captured"), false, "other tenant unaffected");
  } finally {
    store.close();
  }
});

test("tool_call.finished folds process_id onto the record only when present (ENC-1015)", () => {
  const store = new EventStore(":memory:");
  try {
    reg(store, T, "s-proc-fold");
    const append = (seq: number, type: string, payload: Record<string, unknown>) =>
      store.appendEvent(ev(T, "s-proc-fold", seq, type, payload));
    append(1, "session.created", { environment: "default", project: "p", provider: "local" });
    append(2, "tool_call.started", { call_id: "bg1", tool: "session.exec", target: "sleep 9" });
    append(3, "tool_call.started", { call_id: "fg1", tool: "session.exec", target: "ls" });
    append(4, "tool_call.started", { call_id: "running1", tool: "session.exec", target: "sleep 99" });
    let state = store.foldSessionState(T, "s-proc-fold")!;
    assert.equal(
      state.tool_calls.find((c) => c.call_id === "running1")!.process_id,
      undefined,
      "started-only record has no process_id",
    );
    append(5, "tool_call.finished", { call_id: "bg1", tool: "session.exec", duration_ms: 3, exit_status: 0, process_id: "proc-1" });
    append(6, "tool_call.finished", { call_id: "fg1", tool: "session.exec", duration_ms: 4, exit_status: 0 });
    append(7, "tool_call.finished", { call_id: "bg2", tool: "session.exec", duration_ms: 1, exit_status: 0, process_id: "" });
    state = store.foldSessionState(T, "s-proc-fold")!;
    assert.equal(state.tool_calls.find((c) => c.call_id === "bg1")!.process_id, "proc-1");
    assert.equal(state.tool_calls.find((c) => c.call_id === "fg1")!.process_id, undefined);
    assert.equal(
      state.tool_calls.find((c) => c.call_id === "bg2")!.process_id,
      undefined,
      "empty process_id is not folded",
    );
  } finally {
    store.close();
  }
});

test("Daemon tenant budget delegates to the EventStore (get and set)", { timeout: 60_000 }, async () => {
  const h = await makeTestHarness({ dataDirPrefix: "cac-growth-budget-delegate-" });
  try {
    assert.equal(h.daemon.getTenantEventBudgetBytes(), null);
    assert.equal(h.daemon.setTenantEventBudgetBytes(4096), 4096);
    assert.equal(h.daemon.getTenantEventBudgetBytes(), 4096);
    assert.equal(h.daemon.store.getTenantEventBudgetBytes(), 4096, "store owns the delegated value");
    assert.throws(
      () => h.daemon.setTenantEventBudgetBytes(0),
      /tenant event budget bytes must be a positive integer or null/,
    );
    assert.equal(h.daemon.setTenantEventBudgetBytes(null), null);
    assert.equal(h.daemon.store.getTenantEventBudgetBytes(), null);
  } finally {
    await cleanupTestHarness(h);
  }
});
