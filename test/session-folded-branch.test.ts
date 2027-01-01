// CAC-107: the folded session state carries the session current
// branch from session start and stays current when the session
// creates or switches branches, with no pull-request call involved.
// GitHub is a fake; no live network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { tenantPrincipal } from "../src/principal.js";
import { GITHUB_APP_KEY_SECRET } from "../src/vault.js";
import { makeKeypair } from "./helpers/tenant-vault.js";
import { fakeGitHubPrApi, samplePull, type FakeGitHubPrState } from "./helpers/github-pr-fake.js";
import {
  cleanupTestHarness,
  makeTestHarness,
  waitFor,
  type TestDashboardHarness as Harness,
} from "./helpers/dashboard-harness.js";
import { publishRepoEnv, requestJson } from "./helpers/repo-env.js";

const TENANT_A = "tenant-cac107-a";
const HEAD = "cursor/session-work";
const STACKED = "stacked/topic";
const LATE = "late/branch";

// Empty-repo setup script: git init with no commit, so the start
// capture finds no HEAD and no branch (the F1 self-heal case).
const EMPTY_REPO_SCRIPT = [
  "#!/bin/bash",
  "set -e",
  "git init -q",
  "printf 'line1\\n' > app.txt",
  "",
].join("\n");

async function makeHarness(): Promise<Harness> {
  const { privatePem } = makeKeypair();
  const state: FakeGitHubPrState = { pulls: [samplePull()] };
  return makeTestHarness({
    dataDirPrefix: "cac-cac107-branch-",
    tenantA: TENANT_A,
    tenantB: "tenant-cac107-b",
    vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      fetchFn: fakeGitHubPrApi([], state),
      cloneFn: () => Promise.resolve(),
    },
  });
}

void test("folded branch: captured at session start, refreshed on branch switch, served on detail and list", { timeout: 180_000 }, async () => {
  const h = await makeHarness();
  const principalA = tenantPrincipal(TENANT_A);
  try {
    const stored = h.daemon.store.registerGitHubInstallation(TENANT_A, {
      installationId: "555",
      accountLogin: "tenant-cac107-a-org",
      accountId: "777",
      createdAt: new Date().toISOString(),
    });
    assert.equal(stored, true, "installation registration stored");
    await publishRepoEnv(h, principalA, "branch-env-a");

    const created = await h.daemon.createSession({ environment: "branch-env-a", project: "alpha", principal: principalA });
    const sid = created.session_id;
    await waitFor("session running", () => h.daemon.getState(sid, principalA)?.status === "running");

    // (a) Session start: folded state and the daemon state agree on
    // the branch, before any pull-request request is made.
    await waitFor("folded branch at start", () => h.daemon.getState(sid, principalA)?.branch === HEAD);
    assert.equal(h.daemon.getState(sid, principalA)?.branch, HEAD);
    assert.equal(h.daemon.store.foldSessionState(TENANT_A, sid)?.branch, HEAD);

    // (c) Payload read-back: the detail route serves the branch from
    // session state, and so does the list summary payload.
    const detail = await requestJson(h, "GET", `/api/sessions/${sid}`, h.asA);
    assert.equal(detail.status, 200);
    assert.equal((detail.body as { branch: string | null }).branch, HEAD);
    const list = await requestJson(h, "GET", "/api/sessions", h.asA);
    assert.equal(list.status, 200);
    const summaries = list.body as { session_id: string; branch: string | null }[];
    assert.equal(summaries.find((s) => s.session_id === sid)?.branch, HEAD);

    // (b) Branch switch through the live agent exec: the folded
    // branch follows mid-session, with no pull-request call.
    const agent = h.daemon.agentFor(sid, principalA);
    const execResult = await agent.exec(`git checkout -q -b ${STACKED}`);
    assert.equal(execResult.exit_code, 0);
    await waitFor("folded branch after switch", () => h.daemon.store.foldSessionState(TENANT_A, sid)?.branch === STACKED);
    assert.equal(h.daemon.getState(sid, principalA)?.branch, STACKED);

    // (d) Detached HEAD through the live agent exec: the confirmed
    // detach clears the folded branch back to null (CAC-107 F3).
    const detached = await agent.exec("git checkout -q $(git rev-parse HEAD)");
    assert.equal(detached.exit_code, 0);
    await waitFor("folded branch after detach", () => h.daemon.store.foldSessionState(TENANT_A, sid)?.branch === null);
    assert.equal(h.daemon.getState(sid, principalA)?.branch, null);

    await h.daemon.stopSession(sid, principalA);
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("folded branch: non-repo session folds branch null", { timeout: 180_000 }, async () => {
  const h = await makeHarness();
  const principalA = tenantPrincipal(TENANT_A);
  try {
    const created = await h.daemon.createSession({ environment: "default", project: "plain", principal: principalA });
    await waitFor("non-repo running", () => h.daemon.getState(created.session_id, principalA)?.status === "running");
    assert.equal(h.daemon.getState(created.session_id, principalA)?.branch, null);
    assert.equal(h.daemon.store.foldSessionState(TENANT_A, created.session_id)?.branch, null);
    // An exec on a non-repo session never invents a branch.
    await h.daemon.agentFor(created.session_id, principalA).exec("true");
    assert.equal(h.daemon.store.foldSessionState(TENANT_A, created.session_id)?.branch, null);
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("folded branch: repo session with no branch at start picks the branch up after the agent creates one", { timeout: 180_000 }, async () => {
  const h = await makeHarness();
  const principalA = tenantPrincipal(TENANT_A);
  try {
    const stored = h.daemon.store.registerGitHubInstallation(TENANT_A, {
      installationId: "555",
      accountLogin: "tenant-cac107-a-org",
      accountId: "777",
      createdAt: new Date().toISOString(),
    });
    assert.equal(stored, true, "installation registration stored");
    await publishRepoEnv(h, principalA, "branch-env-empty", EMPTY_REPO_SCRIPT);
    const created = await h.daemon.createSession({ environment: "branch-env-empty", project: "alpha", principal: principalA });
    const sid = created.session_id;
    await waitFor("empty-repo session running", () => h.daemon.getState(sid, principalA)?.status === "running");
    // The start capture found no commit and no branch.
    assert.equal(h.daemon.store.foldSessionState(TENANT_A, sid)?.branch, null);
    assert.equal(h.daemon.store.getSessionRecord(TENANT_A, sid)?.diff_base, null);
    assert.equal(h.daemon.store.getSessionRecord(TENANT_A, sid)?.head_branch, null);

    // The agent creates the first commit and a branch; the exec
    // refresh gate self-heals for the repo-bound environment.
    const agent = h.daemon.agentFor(sid, principalA);
    const made = await agent.exec(
      "git add -A && git -c user.email=test@example.com -c user.name=test commit -qm init && git checkout -q -b late/branch",
    );
    assert.equal(made.exit_code, 0);
    await waitFor("folded branch after late create", () => h.daemon.store.foldSessionState(TENANT_A, sid)?.branch === LATE);
    assert.equal(h.daemon.getState(sid, principalA)?.branch, LATE);

    await h.daemon.stopSession(sid, principalA);
  } finally {
    await cleanupTestHarness(h);
  }
});
