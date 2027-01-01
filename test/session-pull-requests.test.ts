// ENC-1069: session pull-request listing. HTTP tests cover tenant
// scoping, missing installation, unbound sessions, and credential
// domains. GitHub is a fake; no live network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { tenantPrincipal, type Principal } from "../src/principal.js";
import { GITHUB_APP_KEY_SECRET } from "../src/vault.js";
import {
  PULL_REQUEST_FILE_MAX_BYTES,
  SessionPullRequestError,
  listPullRequestsForHead,
  summarizePullRequest,
} from "../src/github-prs.js";
import { captureHeadBranch, isValidHeadBranch } from "../src/repo-binding.js";
import { LocalExecChannel } from "../src/channel.js";
import { ADMIN_AUDIT_SESSION_ID } from "../src/types.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { makeKeypair } from "./helpers/tenant-vault.js";
import { fakeGitHubPrApi, samplePull, type FakeGitHubPrState } from "./helpers/github-pr-fake.js";
import type { RecordedGitHubCall } from "./helpers/github-fake.js";
import {
  cleanupTestHarness,
  makeTestHarness,
  waitFor,
  type TestDashboardHarness as Harness,
} from "./helpers/dashboard-harness.js";

const SLUG = "shippopotamuslabs/stratum";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const HEAD = "cursor/session-work";
const MCP_LEGACY = "legacy-mcp-credential";

const GIT_SCRIPT = [
  "#!/bin/bash",
  "set -e",
  "printf 'line1\\n' > app.txt",
  "git init -q",
  "git add -A",
  "git -c user.email=test@example.com -c user.name=test commit -qm init",
  "git checkout -q -b cursor/session-work",
  "",
].join("\n");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

async function requestJson(
  h: Harness,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; body: unknown; text: string; cacheControl: string | null }> {
  const res = await fetch(h.base + path, {
    method,
    headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    text,
    body: JSON.parse(text) as unknown,
    cacheControl: res.headers.get("cache-control"),
  };
}

async function publishRepoEnv(h: Harness, principal: Principal, name: string): Promise<void> {
  const daemon = h.daemon;
  const setup = await daemon.startSetupSession({ environment: name, repo: SLUG, principal });
  const scripted = await daemon.setEnvScript(setup.session_id, GIT_SCRIPT, principal);
  await daemon.requestEnvApproval(setup.session_id, principal);
  await daemon.appendEnvDecision(
    name,
    "approved",
    { script_revision: scripted.script_revision, script_sha256: scripted.script_sha256 },
    principal,
  );
  await daemon.publishEnvironment(setup.session_id, principal);
  await waitFor(`publish of ${name}`, () => {
    const s = daemon.store.foldEnvironmentState(principal.tenantId, name);
    return s?.status === "published";
  });
  await daemon.stopSession(setup.session_id, principal).catch(() => undefined);
}

async function makeHarness(state: FakeGitHubPrState, calls: RecordedGitHubCall[] = []): Promise<Harness> {
  const { privatePem } = makeKeypair();
  return makeTestHarness({
    dataDirPrefix: "cac-enc1069-list-",
    tenantA: TENANT_A,
    tenantB: TENANT_B,
    mcpToken: MCP_LEGACY,
    vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      fetchFn: fakeGitHubPrApi(calls, state),
      cloneFn: () => Promise.resolve(),
    },
  });
}

function registerInstallation(h: Harness, tenantId: string, installationId: string): void {
  const stored = h.daemon.store.registerGitHubInstallation(tenantId, {
    installationId,
    accountLogin: tenantId === TENANT_A ? "tenant-a-org" : "tenant-b-org",
    accountId: tenantId === TENANT_A ? "777" : "888",
    createdAt: new Date().toISOString(),
  });
  assert.equal(stored, true, "installation registration stored");
}

void test("summarizePullRequest maps draft, merged, and required fields", () => {
  const open = summarizePullRequest(samplePull());
  assert.equal(open?.state, "open");
  assert.equal(summarizePullRequest(samplePull({ draft: true }))?.state, "draft");
  assert.equal(summarizePullRequest(samplePull({ draft: true, state: "closed" }))?.state, "closed");
  assert.equal(summarizePullRequest(samplePull({ merged: true, merged_at: "2026-12-20T00:00:00Z", state: "closed" }))?.state, "merged");
});

void test("captureHeadBranch reads a named branch and rejects detached HEAD", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-head-branch-"));
  try {
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    git(dir, ["config", "user.name", "test"]);
    writeFileSync(join(dir, "app.txt"), "x\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "init"]);
    git(dir, ["checkout", "-q", "-b", HEAD]);
    const channel = new LocalExecChannel(dir);
    assert.equal(await captureHeadBranch(channel), HEAD);
    git(dir, ["checkout", "-q", "--detach"]);
    assert.equal(await captureHeadBranch(channel), null);
    assert.equal(isValidHeadBranch(HEAD), true);
    assert.equal(isValidHeadBranch("HEAD"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("listPullRequestsForHead keeps only the session head branch", async () => {
  const pulls = await listPullRequestsForHead(
    {
      apiUrl: "https://github.fake",
      fetchFn: fakeGitHubPrApi([], {
        pulls: [samplePull(), samplePull({ number: 13, head: { ref: "other", sha: "dddddddddddddddddddddddddddddddddddddddd" } })],
      }),
    },
    "fake-minted-token",
    SLUG,
    HEAD,
  );
  assert.equal(pulls.length, 1);
  assert.equal(pulls[0].number, 12);
});

void test("listPullRequestsForHead follows GitHub pages past the first 100", async () => {
  const pulls = Array.from({ length: 101 }, (_, i) => samplePull({ number: i + 1 }));
  const listed = await listPullRequestsForHead(
    { apiUrl: "https://github.fake", fetchFn: fakeGitHubPrApi([], { pulls }) },
    "fake-minted-token",
    SLUG,
    HEAD,
  );
  assert.equal(listed.length, 101);
  assert.equal(listed[100].number, 101);
});

void test("GET session pull-requests: happy path, isolation, missing installation, unbound repo", { timeout: 180_000 }, async () => {
  const calls: RecordedGitHubCall[] = [];
  const state: FakeGitHubPrState = { pulls: [samplePull()] };
  const h = await makeHarness(state, calls);
  const principalA = tenantPrincipal(TENANT_A);
  const principalB = tenantPrincipal(TENANT_B);
  try {
    registerInstallation(h, TENANT_A, "555");
    registerInstallation(h, TENANT_B, "666");
    await publishRepoEnv(h, principalA, "pr-env-a");
    await publishRepoEnv(h, principalB, "pr-env-b");

    const createdA = await h.daemon.createSession({ environment: "pr-env-a", project: "alpha", principal: principalA });
    const sidA = createdA.session_id;
    await waitFor("session A running", () => h.daemon.getState(sidA, principalA)?.status === "running");
    // CAC-107: the branch is captured at session start (the async
    // bootstrap baseline refresh), so it is already recorded before
    // any pull-request request probes it live.
    assert.equal(h.daemon.store.getSessionRecord(TENANT_A, sidA)?.head_branch, HEAD);

    const listed = await requestJson(h, "GET", `/api/sessions/${sidA}/pull-requests`, h.asA);
    assert.equal(h.daemon.store.getSessionRecord(TENANT_A, sidA)?.head_branch, HEAD);
    await h.daemon.stopSession(sidA, principalA);
    await waitFor("session A stopped", () => {
      const status = h.daemon.getState(sidA, principalA)?.status;
      return status === "stopped" || status === "done" || status === "failed";
    });
    assert.equal(h.daemon.store.getSessionRecord(TENANT_A, sidA)?.head_branch, HEAD);
    const listedAfterStop = await requestJson(h, "GET", `/api/sessions/${sidA}/pull-requests`, h.asA);
    assert.equal(listedAfterStop.status, 200);
    assert.equal((listedAfterStop.body as { head_branch: string }).head_branch, HEAD);
    assert.equal(listed.status, 200);
    assert.equal(listed.cacheControl, "no-store");
    const body = listed.body as {
      session_id: string;
      repo: string;
      head_branch: string;
      pull_requests: { number: number; title: string; head_ref: string }[];
    };
    assert.equal(body.session_id, sidA);
    assert.equal(body.repo, SLUG);
    assert.equal(body.head_branch, HEAD);
    assert.equal(body.pull_requests.length, 1);
    assert.equal(body.pull_requests[0].number, 12);
    assert.equal(listed.text.includes("fake-minted-token"), false);
    assert.equal(listed.text.includes("fake-broad-token"), false);
    for (const call of calls) {
      assert.equal((call.authorization ?? "").includes("BEGIN"), false);
    }
    const listMints = calls.filter(
      (call) =>
        call.url.endsWith("/access_tokens") &&
        (call.body as { repository_ids?: unknown; permissions?: { pull_requests?: string } } | null)?.repository_ids !==
          undefined &&
        (call.body as { permissions?: { pull_requests?: string } }).permissions?.pull_requests === "read",
    );
    assert.ok(listMints.length >= 1, "list mints a pull_requests:read token");
    for (const call of listMints) {
      assert.deepEqual((call.body as { permissions?: unknown }).permissions, { pull_requests: "read" });
    }

    const ignoredTenant = await requestJson(h, "GET", `/api/sessions/${sidA}/pull-requests?tenantId=${TENANT_B}`, h.asA);
    assert.equal(ignoredTenant.status, 200);

    const createdB = await h.daemon.createSession({ environment: "pr-env-b", project: "beta", principal: principalB });
    const sidB = createdB.session_id;
    await waitFor("session B running", () => h.daemon.getState(sidB, principalB)?.status === "running");

    const unknown = await requestJson(h, "GET", "/api/sessions/no-such-session/pull-requests", h.asA);
    const cross = await requestJson(h, "GET", `/api/sessions/${sidB}/pull-requests`, h.asA);
    assert.equal(unknown.status, 404);
    assert.equal(cross.status, 404);
    assert.deepEqual(unknown.body, { error: "unknown session" });
    assert.equal(cross.text, unknown.text, "cross-tenant pull-requests 404 matches unknown session");

    const malformed = await requestJson(h, "GET", "/api/sessions/%E0%A4%A/pull-requests", h.asA);
    assert.equal(malformed.status, 404);
    assert.deepEqual(malformed.body, { error: "unknown session" });

    const unbound = await h.daemon.createSession({ environment: "default", project: "plain", principal: principalA });
    await waitFor("unbound running", () => h.daemon.getState(unbound.session_id, principalA)?.status === "running");
    const noRepo = await requestJson(h, "GET", `/api/sessions/${unbound.session_id}/pull-requests`, h.asA);
    assert.equal(noRepo.status, 409);
    assert.deepEqual(noRepo.body, { error: "session has no bound repository" });

    const unauth = await fetch(`${h.base}/api/sessions/${sidA}/pull-requests`);
    assert.equal(unauth.status, 401);
    const mcp = await requestJson(h, "GET", `/api/sessions/${sidA}/pull-requests`, { authorization: `Bearer ${MCP_LEGACY}` });
    assert.equal(mcp.status, 401);
    assert.deepEqual(mcp.body, { error: "unauthorized: dashboard auth required" });
    const wake = await requestJson(h, "GET", `/api/sessions/${sidA}/pull-requests`, h.asWake);
    assert.equal(wake.status, 401);
    assert.deepEqual(wake.body, { error: "unauthorized: dashboard auth required" });
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("GET session pull-requests: missing GitHub installation answers 409", { timeout: 180_000 }, async () => {
  const h = await makeHarness({ pulls: [samplePull()] });
  const principalA = tenantPrincipal(TENANT_A);
  try {
    registerInstallation(h, TENANT_A, "555");
    await publishRepoEnv(h, principalA, "pr-env-missing");
    const created = await h.daemon.createSession({ environment: "pr-env-missing", project: "alpha", principal: principalA });
    await waitFor("session running", () => h.daemon.getState(created.session_id, principalA)?.status === "running");
    h.daemon.store.unregisterGitHubInstallation(TENANT_A);
    const missing = await requestJson(h, "GET", `/api/sessions/${created.session_id}/pull-requests`, h.asA);
    assert.equal(missing.status, 409);
    assert.deepEqual(missing.body, { error: "no github app installation is registered for this tenant" });
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("GET session pull-request detail: checks, reviews, files, truncation, isolation", { timeout: 180_000 }, async () => {
  const huge = "x".repeat(PULL_REQUEST_FILE_MAX_BYTES + 2048);
  const state: FakeGitHubPrState = {
    pulls: [
      samplePull(),
      samplePull({
        number: 13,
        head: { ref: "other-branch", sha: "dddddddddddddddddddddddddddddddddddddddd" },
        html_url: "https://github.com/shippopotamuslabs/stratum/pull/13",
      }),
    ],
    files: {
      12: [
        {
          filename: "app.txt",
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: "@@ -1 +1 @@\n-line1\n+line2\n",
        },
        {
          filename: "big.txt",
          status: "added",
          additions: 1,
          deletions: 0,
          patch: huge,
        },
      ],
    },
    checks: {
      bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: [
        { name: "Build and test", status: "completed", conclusion: "success" },
      ],
    },
    combinedState: { bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: "success" },
    reviews: { 12: [{ user: { login: "reviewer" }, state: "APPROVED", body: "LGTM" }] },
    comments: { 12: [{ user: { login: "reviewer" }, body: "note" }] },
  };
  const h = await makeHarness(state);
  const principalA = tenantPrincipal(TENANT_A);
  const principalB = tenantPrincipal(TENANT_B);
  try {
    registerInstallation(h, TENANT_A, "555");
    registerInstallation(h, TENANT_B, "666");
    await publishRepoEnv(h, principalA, "pr-detail-a");
    await publishRepoEnv(h, principalB, "pr-detail-b");
    const createdA = await h.daemon.createSession({ environment: "pr-detail-a", project: "alpha", principal: principalA });
    const sidA = createdA.session_id;
    await waitFor("session A running", () => h.daemon.getState(sidA, principalA)?.status === "running");

    const detail = await requestJson(h, "GET", `/api/sessions/${sidA}/pull-requests/12`, h.asA);
    assert.equal(detail.status, 200);
    assert.equal(detail.cacheControl, "no-store");
    const body = detail.body as {
      title: string;
      body: string;
      state: string;
      checks: { overall: string; runs: { name: string }[] };
      review: { decision: string; conversation_count: number };
      files: { path: string; truncated: boolean; diff: string }[];
      truncated: boolean;
      mergeable: boolean;
    };
    assert.equal(body.title, "Add session PR viewer");
    assert.equal(body.body, "Viewer body");
    assert.equal(body.state, "open");
    assert.equal(body.mergeable, true);
    assert.equal(body.checks.overall, "passing");
    assert.equal(body.checks.runs[0].name, "Build and test");
    assert.equal(body.review.decision, "approved");
    assert.equal(body.review.conversation_count, 1);
    assert.equal(body.files.length, 2);
    assert.equal(body.truncated, true);
    assert.equal(body.files.find((file) => file.path === "big.txt")?.truncated, true);
    assert.equal(detail.text.includes("fake-minted-token"), false);

    const otherBranch = await requestJson(h, "GET", `/api/sessions/${sidA}/pull-requests/13`, h.asA);
    assert.equal(otherBranch.status, 404);
    assert.deepEqual(otherBranch.body, { error: "unknown pull request" });

    const createdB = await h.daemon.createSession({ environment: "pr-detail-b", project: "beta", principal: principalB });
    await waitFor("session B running", () => h.daemon.getState(createdB.session_id, principalB)?.status === "running");
    const unknown = await requestJson(h, "GET", "/api/sessions/no-such-session/pull-requests/12", h.asA);
    const cross = await requestJson(h, "GET", `/api/sessions/${createdB.session_id}/pull-requests/12`, h.asA);
    assert.equal(unknown.status, 404);
    assert.equal(cross.text, unknown.text);

    const badNumber = await requestJson(h, "GET", `/api/sessions/${sidA}/pull-requests/0`, h.asA);
    assert.equal(badNumber.status, 404);
    assert.deepEqual(badNumber.body, { error: "unknown pull request" });
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("POST session pull-request merge: success, blocked, conflict, isolation", { timeout: 180_000 }, async () => {
  const calls: RecordedGitHubCall[] = [];
  const state: FakeGitHubPrState = {
    pulls: [
      samplePull(),
      samplePull({
        number: 14,
        mergeable: false,
        mergeable_state: "dirty",
        html_url: "https://github.com/shippopotamuslabs/stratum/pull/14",
      }),
      samplePull({
        number: 15,
        html_url: "https://github.com/shippopotamuslabs/stratum/pull/15",
      }),
      samplePull({
        number: 16,
        html_url: "https://github.com/shippopotamuslabs/stratum/pull/16",
      }),
    ],
    mergeStatus: {
      15: { status: 409, body: { message: "Head branch was modified. Review and try the merge again." } },
    },
    files: {
      12: [{ filename: "app.txt", status: "modified", additions: 1, deletions: 0, patch: "@@\n+ok\n" }],
      16: [{ filename: "app.txt", status: "modified", additions: 1, deletions: 0, patch: "@@\n+ok\n" }],
    },
    checks: {
      bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: [
        { name: "Build and test", status: "completed", conclusion: "success" },
      ],
    },
    combinedState: { bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: "success" },
  };
  const h = await makeHarness(state, calls);
  const principalA = tenantPrincipal(TENANT_A);
  const principalB = tenantPrincipal(TENANT_B);
  try {
    registerInstallation(h, TENANT_A, "555");
    registerInstallation(h, TENANT_B, "666");
    await publishRepoEnv(h, principalA, "pr-merge-a");
    await publishRepoEnv(h, principalB, "pr-merge-b");
    const createdA = await h.daemon.createSession({ environment: "pr-merge-a", project: "alpha", principal: principalA });
    const sidA = createdA.session_id;
    await waitFor("session A running", () => h.daemon.getState(sidA, principalA)?.status === "running");

    const blocked = await requestJson(h, "POST", `/api/sessions/${sidA}/pull-requests/14/merge`, h.asA, {});
    assert.equal(blocked.status, 409);
    assert.deepEqual(blocked.body, { error: "pull request is not mergeable" });

    const conflict = await requestJson(h, "POST", `/api/sessions/${sidA}/pull-requests/15/merge`, h.asA, { merge_method: "squash" });
    assert.equal(conflict.status, 409);
    assert.deepEqual(conflict.body, { error: "pull request merge conflict" });

    const badMethod = await requestJson(h, "POST", `/api/sessions/${sidA}/pull-requests/12/merge`, h.asA, { merge_method: "octopus" });
    assert.equal(badMethod.status, 400);
    assert.deepEqual(badMethod.body, { error: "merge_method must be merge, squash, or rebase" });

    const merged = await requestJson(h, "POST", `/api/sessions/${sidA}/pull-requests/12/merge`, h.asA);
    assert.equal(merged.status, 200);
    assert.equal(merged.cacheControl, "no-store");
    const body = merged.body as { ok: boolean; merged: boolean; sha: string; pull_request: { state: string } };
    assert.equal(body.ok, true);
    assert.equal(body.merged, true);
    assert.equal(body.sha, "cccccccccccccccccccccccccccccccccccccccc");
    assert.equal(body.pull_request.state, "merged");
    assert.equal(merged.text.includes("fake-minted-token"), false);
    const mergePuts = calls.filter((call) => call.method === "PUT" && call.url.endsWith("/pulls/12/merge"));
    assert.equal(mergePuts.length, 1);
    assert.deepEqual(mergePuts[0].body, {
      merge_method: "squash",
      sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    const mergeMints = calls.filter(
      (call) =>
        call.url.endsWith("/access_tokens") &&
        (call.body as { permissions?: { contents?: string; pull_requests?: string } } | null)?.permissions?.contents ===
          "write",
    );
    assert.ok(mergeMints.length >= 1, "merge mints a contents:write token");
    const audit = h.daemon.store.getEvents(TENANT_A, ADMIN_AUDIT_SESSION_ID);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].type, "admin.audit");
    assert.deepEqual(audit[0].payload, {
      action: "session_pull_request_merged",
      session_id: sidA,
      pull_request: 12,
      merge_method: "squash",
      sha: "cccccccccccccccccccccccccccccccccccccccc",
      actor_tenant_id: TENANT_A,
    });

    state.failDetailAfterMerge = true;
    const mergedAfterDetailFail = await requestJson(h, "POST", `/api/sessions/${sidA}/pull-requests/16/merge`, h.asA, {});
    assert.equal(mergedAfterDetailFail.status, 200);
    const fallback = mergedAfterDetailFail.body as { ok: boolean; merged: boolean; sha: string; pull_request: { state: string; merged: boolean } };
    assert.equal(fallback.ok, true);
    assert.equal(fallback.merged, true);
    assert.equal(fallback.sha, "cccccccccccccccccccccccccccccccccccccccc");
    assert.equal(fallback.pull_request.state, "merged");
    assert.equal(fallback.pull_request.merged, true);

    const createdB = await h.daemon.createSession({ environment: "pr-merge-b", project: "beta", principal: principalB });
    await waitFor("session B running", () => h.daemon.getState(createdB.session_id, principalB)?.status === "running");
    const unknown = await requestJson(h, "POST", "/api/sessions/no-such-session/pull-requests/12/merge", h.asA, {});
    const cross = await requestJson(h, "POST", `/api/sessions/${createdB.session_id}/pull-requests/12/merge`, h.asA, {});
    assert.equal(unknown.status, 404);
    assert.equal(cross.text, unknown.text);
    assert.deepEqual(unknown.body, { error: "unknown session" });

    const mcp = await requestJson(h, "POST", `/api/sessions/${sidA}/pull-requests/12/merge`, { authorization: `Bearer ${MCP_LEGACY}` }, {});
    assert.equal(mcp.status, 401);
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("listPullRequestsForHead: GitHub failure is github_failed", async () => {
  await assert.rejects(
    () =>
      listPullRequestsForHead(
        { apiUrl: "https://github.fake", fetchFn: fakeGitHubPrApi([], { pulls: [] }) },
        "wrong-token",
        SLUG,
        HEAD,
      ),
    (err: unknown) => err instanceof SessionPullRequestError && err.code === "github_failed",
  );
});
