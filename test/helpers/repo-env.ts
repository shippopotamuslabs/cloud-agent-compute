// Shared repo-environment helpers for the session pull-request and
// folded-branch suites (CAC-107): one setup-script fixture, one JSON
// request helper, and the publish-a-repo-bound-environment flow.

import type { Principal } from "../../src/principal.js";
import { waitFor, type TestDashboardHarness as Harness } from "./dashboard-harness.js";

const SLUG = "shippopotamuslabs/stratum";

export const GIT_SCRIPT = [
  "#!/bin/bash",
  "set -e",
  "printf 'line1\\n' > app.txt",
  "git init -q",
  "git add -A",
  "git -c user.email=test@example.com -c user.name=test commit -qm init",
  "git checkout -q -b cursor/session-work",
  "",
].join("\n");

export async function requestJson(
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

export async function publishRepoEnv(
  h: Harness,
  principal: Principal,
  name: string,
  script: string = GIT_SCRIPT,
): Promise<void> {
  const daemon = h.daemon;
  const setup = await daemon.startSetupSession({ environment: name, repo: SLUG, principal });
  const scripted = await daemon.setEnvScript(setup.session_id, script, principal);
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
