# AGENTS.md — cloud-agent-compute

Cloud Agent Compute (CAC): a single-owner daemon that runs coding-agent
sessions on rented cloud compute (Fly Sprites, Fly Machines, or the local
machine), records everything as an append-only event log, and serves a
read-only dashboard plus an MCP endpoint. TypeScript on Node 22, zero
runtime dependencies. The README is the full guide; this file is the
rules an agent working here must not break.

## Contracts: the Shippopotamus Gospels

The shared canon lives in the `contracts/gospel/` submodule
(shippopotamuslabs/gospels), pinned to a release tag. The pin is
deliberate: a gospel change reaches this repo only when the pin is
bumped in its own commit that says it did.

What binds this repo:

- **WUMBO-GOSPEL.md** — every word a user reads: dashboard copy, CLI
  output, error messages. Labels state the positive case; no negation
  pivots, no hype, no teacher voice, no em dashes.
- **PALETTE.md / PALETTE-LIGHT.md, GLASS-BARS-GOSPEL.md,
  BUTTON-SHAPE-GOSPEL.md** — the dashboard's look: gospel tokens, glass
  bars, full-pill buttons that morph on press. They are written for
  Compose; apply the tokens and principles to the web UI, not the
  Android mechanics.
- **ARCHITECTURE-GOSPEL.md, CODE-STYLE-GOSPEL.md, TESTING-GOSPEL.md** —
  written for Kotlin/Android; their principles carry (dependency
  direction, domain rules on domain models, fakes over mocks, classical
  testing). Where they conflict with this file or the stack below, this
  file wins.

## Secrets — the hard rules

- **Never commit a secret.** Not in code, tests, fly.toml, fixtures, or
  commit messages. fly.toml carries public identifiers only (account
  and queue IDs, app name, URLs). Test fixtures use obvious fakes.
- **Real credentials live in exactly two places:** Fly secrets
  (write-only, injected at runtime) and the owner's Secure Vault /
  connector store. Nothing else. Never write a real credential to a
  file in this repo, including "temporary" ones.
- **Credential domains stay separate.** The dashboard password (stored
  only as a scrypt hash, `CAC_DASHBOARD_PASSWORD_HASH`), the MCP
  password, the wake token (`CAC_WAKE_TOKEN`, scoped to the wake feed
  only), the Sprites token, and the Cloudflare token each unlock one
  surface. Never widen a credential's scope to make something work, and
  never accept one domain's credential on another domain's surface.
- **Never print, log, or echo a secret value.** Diagnostics log shapes
  only (which channel carried something, its length). Never log a
  fingerprint of an expected credential — it is an offline
  brute-force oracle for a weak password.
- Adding a credential follows the existing pattern: env var + cac.json
  field in `src/config.ts`, masked in the redacted config print,
  documented in the README's config reference.

## Design invariants

- **Events are the record.** State is folded from the append-only event
  log, never stored as mutable rows. `(tenant_id, session_id, seq)` is
  the events primary key.
- **Ack only after persist.** The broker consumer writes to the event
  store first and acks second; three failed validations dead-letter.
- **The agent narrates nothing.** Tool calls are wrapped in
  `tool_call.started` / `tool_call.finished` events by the session
  agent itself, so the dashboard timeline is complete by construction.
- **Approval binds to a script.** Environments publish only from the
  approved state, and approval attaches to one exact setup-script
  revision.
- **Wakes derive from the persisted log only**, at most one per
  triggering event. Heartbeats and ordinary tool calls never wake.
- **tenant_id everywhere.** One tenant today; the column keeps
  multi-tenancy an auth refactor, not a data migration.
- **The dashboard is event-sourced** with explicit management routes:
  intent notes (`notes`), session `stop`/`archive`/`unarchive`,
  environment `approve`/`reject`/`publish`/`archive`/`unarchive`, and
  the wake delivered-marking. Any new mutating route needs the owner's
  explicit approval first, and `CAC_WAKE_TOKEN` remains scoped strictly
  to the wake feed.
- **Zero runtime dependencies.** Node builtins only (`node:sqlite`,
  `node:http`, `node:crypto`). A change that adds a dependency is
  wrong by definition here.

### One-shot tenant re-key exception

The `cac-rekey-tenant` operator tool (ENC-802) is the one named
exception to the append-only rule above. It rewrites only the
`tenant_id` column, a primary key component, on existing rows in the
six events store tables and in the local broker tables when present.
Event payloads, sequence numbers, timestamps, and row order stay
unchanged, so folds under the new tenant match folds under the old
tenant. Preconditions hold on every run: a full backup comes first,
the daemon is stopped, a dry run comes first, and the target tenant
is empty. The tool enforces the empty target and refuses matching
source and target names, empty sources, existing target workspace
directories, and unexpected schemas. This tool is a one-shot operator
step. Runtime code paths keep events append-only.

## Working rules

- Commits go through `gcommit` (the gitguard wrapper), never raw
  `git commit`.
- One pull request per change, targeting roughly 400–500 lines of
  production code (tests do not count). Slices keep main green.
- PR titles follow `type(scope): imperative subject (KEY-123)`;
  squash merges make them commit subjects on main. The prefix list
  is single-sourced in `.github/prompts/commit-subject-prefix.txt`
  and enforced by the PR Title workflow.
- Merge only with required checks green and no outstanding review
  findings; an open finding blocks the merge and is addressed in the
  PR, not deferred to a follow-up ticket.
- **Never squash-merge Mon–Fri 09:00–17:00 America/New_York** — GitHub
  stamps squash merges with the merge-click time.
- Verify every merge by reading back main's head afterward; a merge
  API response alone is not proof.
- Releases: bump the version in package.json + package-lock.json,
  merge, tag `v*` on the merge commit. The tag publishes the GHCR
  image. Production deployment is automated (owner's call,
  2026-12-18): the Deploy to Fly workflow runs on every push to main,
  and only a green build + test run deploys that commit's GHCR image
  to `browntown-cac-daemon`. The workflow's `FLY_API_TOKEN` deploy
  token (production environment secret) is the owner's to mint and
  rotate; a manual `fly deploy --image ...` stays the fallback when
  GitHub Actions is unavailable.

## Commands

- `npm test` — build + full test suite (mock servers only; live
  verification is a separate, deliberate step with throwaway resources
  that get cleaned up).
- `npm run build` — typecheck + compile to `dist/`.
- `npm run passwd` — mint a dashboard password hash (owner-run).
- `npm run doctor` / `npm run setup` — read-only health checks /
  provisioning plan.

## Layout

- `src/daemon.ts` — session + environment orchestration, event pump.
- `src/store.ts` — the SQLite event store and folds.
- `src/broker.ts`, `src/cf-broker.ts` — delivery contract + Cloudflare
  Queues implementation.
- `src/providers/` — one file per compute provider behind the shared
  provider interface (local, sprites, fly-machines).
- `src/dashboard.ts`, `src/dashboard-client.ts`, `src/dashboard-styles.ts`,
  `src/dashboard-format.ts` — HTTP surface, Gospel UI shell, tokens, and pure formatters.
- `src/mcp.ts`, `src/mcp-http.ts` — the MCP tool surface (stdio + HTTP).
- `src/agent.ts` — the in-session agent; every tool call becomes events.
- `src/config.ts` — the one config loader (env over cac.json).
- `test/` — node:test suites against mock servers and temp dirs.
