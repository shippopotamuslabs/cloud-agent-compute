# Cloud Coding Compute (CAC) — Phases 1–3

An MCP daemon that gives Tensor rented compute with a durable, centralized
session record — built for Sean, single-user. It implements the design in
`~/workspace/your_files/cloud-coding-compute-design.md`.

**Phase 1 (skeleton):** MCP daemon, session registry, SQLite event store,
provider interface with `local` and `sprites` providers, in-session agent
with automatic tool-call event capture, and a local durable broker
implementing the guaranteed-delivery contract.

**Phase 2 (harness surface):** the read side — the folded session state
exposes todos (normalized, per-item status), the message feed, the
tool-call timeline, processes, intent notes, and last activity;
`session.get_state` / `session.list` MCP tools serve it; and a read-only
dashboard web UI renders it live, with intent notes as its one input.

**Phase 3 (setup flow, this code):** the environment lifecycle from design
§5 — setup sessions (`kind: "setup"`) that build an environment on a naked
workspace, a versioned setup script, dashboard approval as the human gate,
checkpoint publishing, and run sessions that restore the published
checkpoint. The wake-up hook (Phase 4) is not here yet — but the dashboard
emits the `intent.note_left` and `env.*` events the hook will read.

## Layout

```
src/
  types.ts              event types, session state shapes, DEFAULT_TENANT
  store.ts              SQLite event store + registry; session state = fold of events
  broker.ts             Broker interface + LocalBroker (SQLite queue, leases, DLQ)
  pump.ts               consumer: persist first, ack after; nack -> redeliver -> DLQ
  outbox.ts             agent-side publisher: per-session seq numbers, store-and-forward buffer
  channel.ts            ExecChannel primitive ("run a shell command in the workspace")
  agent.ts              in-session agent: exec/read/write/edit/process tools on ExecChannel,
                        emits tool_call.started/finished + process events automatically
  providers/
    index.ts            ComputeProvider interface (+ Phase 3 snapshot/restore)
    local.ts            sessions = working directories + child processes on this machine;
                        checkpoints = directory snapshots under $CAC_DATA_DIR/checkpoints
    sprites.ts          Fly.io Sprites REST client (activates only with credentials, see below)
  daemon.ts             control plane wiring store + broker + pump + providers + agents;
                        addIntentNote() (dashboard notes) and appendEnvDecision()
                        (dashboard approval) both go broker -> persisted log;
                        Phase 3: startSetupSession / setEnvScript / requestEnvApproval /
                        publishEnvironment, kind-gated to setup sessions
  mcp.ts                MCP over stdio (JSON-RPC), tools/list + tools/call
  dashboard.ts          read-only HTTP dashboard (own port) + SSE live updates;
                        Phase 3 adds the environments view + approve/reject input
  index.ts              entrypoint (stdio MCP + optional dashboard)
test/
  e2e.test.ts           spawns the real daemon, drives it over MCP stdio, verifies the store + fold
  broker.test.ts        poison event -> DLQ; unacked -> redelivery; duplicates fold harmlessly
  sprites.test.ts       credential gate + documented API shape against a mock HTTP server
  harness.test.ts       Phase 2 fold: todos/messages/timeline, get_state + list tools, intent notes
  dashboard.test.ts     Phase 2 dashboard: token auth, folds over HTTP, note POST, read-only surface, SSE
  env.test.ts           Phase 3: kind gating, approval gate, publish, checkpoint restore, dashboard decisions
```

## Invariants worth knowing

- **tenant_id everywhere.** Every table (`environments`, `sessions`,
  `events`, broker `queue`/`dlq`) carries `tenant_id`. Today there is one
  tenant (`CAC_TENANT_ID`, default `sean`); the column exists so a future
  multi-tenant version is an auth/billing refactor, not a data migration.
- **Events are the record.** Session state is never a mutable row; it is
  folded from the append-only event log (`store.foldSessionState`).
  `(tenant_id, session_id, seq)` is the events primary key, so redelivered
  events are duplicates that fold harmlessly.
- **Ack only after persist.** The pump writes to the store first and acks
  second. A crash between them means redelivery, not loss. Events that fail
  validation repeatedly (poison) land in the broker's DLQ after 3 attempts.
- **The agent narrates nothing.** Every tool call is wrapped in
  `tool_call.started`/`tool_call.finished` (tool, target, duration, exit
  status) by the in-session agent itself. `session.set_todos` and
  `session.post_message` emit only their own events, per the design.
- **Environments are folded too (Phase 3).** An environment's status
  (draft → pending_approval → approved → published) is derived from its
  `env.*` events, carried by its setup session — never a mutable row.
  A rejection returns it to draft, and so does any setup-script change:
  what gets approved is a specific script. Published versions and their
  checkpoints survive later setup passes; `session.create` always restores
  the latest published version.

## Run it

Requires Node >= 22.5 (uses the built-in `node:sqlite`). Zero runtime
dependencies; TypeScript is a dev dependency only.

```bash
export PATH=~/workspace/tools/node-22/bin:$PATH   # this machine's Node 22
npm install
npm run build

CAC_DATA_DIR=./.data node dist/src/index.js      # serves MCP on stdio
```

## Dashboard (Phase 2)

The dashboard is a separate HTTP listener on the same process (MCP stays on
stdio). It is **disabled unless `CAC_DASHBOARD_TOKEN` is set**:

```bash
CAC_DASHBOARD_TOKEN=<a-secret> CAC_DATA_DIR=./.data node dist/src/index.js
# -> [cac] dashboard: http://127.0.0.1:8734/ (token auth, read-only)
```

Open `http://127.0.0.1:8734/?token=<CAC_DASHBOARD_TOKEN>` in a browser —
the token is exchanged for an HttpOnly cookie and stripped from the URL.
API clients send `Authorization: Bearer <token>` instead. Every route
requires the token; no token configured means no listener at all. Port via
`CAC_DASHBOARD_PORT` (default 8734, loopback only). This is a local v1
auth model; it will sit behind the real site auth later.

Routes:

| Route | What |
|---|---|
| `GET /` | session list UI (status, environment, project, last activity) + environments section |
| `GET /sessions/<id>` | session detail UI: todos, message feed, tool-call timeline, processes, intent notes |
| `GET /environments` | environments UI: status, published version, current setup script, approval buttons |
| `GET /api/sessions` | JSON: folded summaries for all sessions |
| `GET /api/sessions/<id>` | JSON: full folded state for one session |
| `GET /api/environments` | JSON: folded state for all environments (status, version, script + history) |
| `GET /api/environments/<name>` | JSON: full folded state for one environment |
| `GET /api/events` | SSE stream, pushed when an event is **persisted** (the same log the Phase 4 hook will read) |
| `POST /api/sessions/<id>/notes` | input #1: appends one `intent.note_left` event (`{"text": "..."}`) |
| `POST /api/environments/<name>/approve` | input #2 (Phase 3): appends one `env.approved` event |
| `POST /api/environments/<name>/reject` | input #2 (Phase 3): appends one `env.rejected` event |

The surface is strictly read-only apart from those two inputs — any other
write method returns 405. Neither input performs an action: a note is an
event Tensor sees later, and an approval decision only flips the
environment's folded state — Tensor still has to call `env.publish`
explicitly afterwards. Approve/Reject buttons render **only** for
`pending_approval` environments, and the endpoints refuse (400) when the
environment is not pending. Detail view deliberately omits git diff stats:
the dashboard reads only the persisted event log, and a stopped local
session's workspace is deleted, so a diff would not be reliable. Plain
dependency-free HTML/CSS/JS, rendered with `textContent` throughout.

Environment variables:

| Var | Meaning | Default |
|---|---|---|
| `CAC_DATA_DIR` | where `events.db`, `broker.db`, session workspaces, and environment checkpoints live | `./.data` |
| `CAC_TENANT_ID` | the single tenant id stamped on every entity | `sean` |
| `CAC_DASHBOARD_TOKEN` | bearer token enabling the dashboard; unset = dashboard disabled | unset |
| `CAC_DASHBOARD_PORT` | dashboard HTTP port (loopback) | `8734` |
| `SPRITES_TOKEN` | Fly/Sprites API token — **gates the sprites provider** | unset (provider unavailable) |
| `CAC_SPRITES_API_URL` | Sprites API base URL override (tests) | `https://api.sprites.dev` |

Point any MCP client at the daemon as a stdio server, e.g.:

```json
{ "command": "node", "args": ["dist/src/index.js"], "env": { "CAC_DATA_DIR": "/path/to/.data" } }
```

(The final Muse connector connect step is a separate, credential-gated
step — see the build status file.)

## Tools

`session.create`, `session.exec` (with `background: true` for detached
processes), `session.read`, `session.write`, `session.edit`,
`session.process_list`, `session.process_log`, `session.process_kill`,
`session.stop`, `session.set_todos`, `session.post_message`, plus the
Phase 2 read tools: `session.get_state` (one session's folded state from
the persisted log — works for stopped sessions too) and `session.list`
(all sessions with folded status and last activity).

Phase 3 adds the environment setup surface (design §5):

| Tool | What |
|---|---|
| `env.setup_start` | start a **setup session** for a named environment-to-be, on a naked workspace; returns its session_id |
| `env.set_script` | setup sessions only: record/replace the setup script (each call is a new numbered revision; history kept) |
| `env.request_approval` | setup sessions only: mark the environment `pending_approval` with the current script attached |
| `env.publish` | setup sessions only, and only from `approved`: snapshot the setup workspace as the new version's checkpoint |
| `env.list` / `env.get` | environments with folded status, published version, current script, and full script history |

The setup tools are gated by **session kind**: calling them with a run
session's id fails. There is deliberately **no install tool** anywhere in
the surface — a run session gets exactly what the published checkpoint
contains, and that is the point (design §6, install freeze). The flow:

1. `env.setup_start {environment: "stratum-android"}` → setup session.
2. Drive it with the normal `session.*` tools until the project's checks
   run; converge on the setup script; `env.set_script`.
3. `env.request_approval` → Sean reviews the script in the dashboard and
   clicks Approve (or Reject → back to draft).
4. `env.publish` → version 1, checkpoint stored.
5. `session.create {environment: "stratum-android"}` → the checkpoint is
   restored into the new session's workspace before it starts. Creating
   against a draft/pending/approved-but-unpublished environment fails.
   The Phase 1 `default` environment stays implicitly published (no
   checkpoint, empty workspace) so the skeleton loop needs zero setup.

File operations are scoped to the session workspace — absolute paths and
`..` escapes are rejected. Background processes are `setsid`-detached with
pid/log/exit files under `.cac-runtime/proc/` in the workspace, so they
belong to the session, not to any connection.

## Providers

- **local** — always available. A session is a directory under
  `$CAC_DATA_DIR/workspaces/tenants/<tenant>/sessions/<id>/workspace` plus
  child processes. `session.stop` deletes the workspace. Environment
  checkpoints are directory snapshots under
  `$CAC_DATA_DIR/checkpoints/tenants/<tenant>/environments/<name>/v<n>/`,
  copied out of the setup workspace **excluding `.cac-runtime/`**, and
  copied back in on `session.create`.
- **sprites** — real client code against the documented Sprites REST API
  (`PUT /v1/sprites/{name}`, `POST /v1/sprites/{name}/exec`,
  `DELETE /v1/sprites/{name}`, `Authorization: Bearer <token>`). It reports
  itself **unavailable** and makes no network calls unless `SPRITES_TOKEN`
  (or `CAC_SPRITES_TOKEN`) is present. It has **not** been run against live
  Fly — that waits on Sean's account. Its request shapes are verified
  against a mock server in `test/sprites.test.ts`. Note: for Phase 1 the
  in-session agent runs daemon-side and drives the Sprite through the exec
  API; deploying the agent inside the Sprite is a later refinement.
  **Checkpoints on sprites are unsupported until live:** the documented
  client surface used here exposes no checkpoint/snapshot endpoint, so
  `snapshotWorkspace`/`restoreWorkspace` throw a clear error rather than
  recording a checkpoint that does not exist — `env.publish` on a sprites
  setup session fails loudly and the environment stays `approved`.

## Tests

```bash
npm test    # builds, then runs node --test over dist/test/*.test.js
```

Expected: 9 tests, all passing — broker contract (3), MCP end-to-end (1),
sprites gate + mock API (2), Phase 2 harness fold + tools (1), Phase 2
dashboard HTTP (1), Phase 3 setup flow (1). The e2e test spawns the real
daemon subprocess, creates a session on the local provider,
writes/reads/edits a file, runs foreground and background exec, kills the
background process, stops the session, then opens the event store and
asserts the persisted events and the folded state (status, todos,
messages, tool calls with durations, process exit). The harness test
scripts a session in-process and asserts the folded todos/messages/
timeline, `session.get_state` / `session.list`, and intent notes on live
and stopped sessions. The dashboard test drives the real HTTP surface:
token auth (401s), folds served from persisted events, the note POST
appending exactly one event and changing nothing else, 405s for every
other write, and an SSE frame on a newly persisted event. The env test
drives the whole Phase 3 loop over MCP + dashboard: run sessions refused
the setup tools by kind, publish refused before approval, approval via the
dashboard endpoints (token-gated, exactly one event), publish at v1, a run
session restored from the checkpoint (files present, `.cac-runtime`
absent, checkpoint surviving the setup session's destruction), the reject
path back to draft, and env events reaching the SSE stream.

## Known simplifications

- The outbox retry buffer is in memory (flushed at every tool-call
  boundary). A production in-Sprite agent should spill it to disk.
- The `session.checkpoint` tool (snapshotting a *run* session mid-flight,
  design §4) is still not built; Phase 3 checkpoints are environment
  checkpoints taken at `env.publish`. The `default` environment is
  auto-created on the local provider and stays implicitly published.
- Sprites environment checkpoints are unsupported until the provider is
  live (see Providers) — publish on sprites fails loudly by design.
- Exit codes for signal-killed background processes are backstopped by an
  EXIT trap plus a liveness check; a hard-killed wrapper can yield
  `exit_code: null` with a note rather than a numeric code.
- The MCP layer implements the stdio JSON-RPC protocol directly (no SDK),
  covering `initialize`, `tools/list`, `tools/call`, and `ping`.
