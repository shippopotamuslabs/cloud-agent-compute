# Cloud Coding Compute (CAC) — Phase 1

An MCP daemon that gives Tensor rented compute with a durable, centralized
session record — built for Sean, single-user. It implements the design in
`~/workspace/your_files/cloud-coding-compute-design.md`.

**Phase 1 scope (this code):** the skeleton loop end to end — MCP daemon,
session registry, SQLite event store, provider interface with `local` and
`sprites` providers, in-session agent with automatic tool-call event
capture, and a local durable broker implementing the guaranteed-delivery
contract. Dashboard (Phase 2), environment setup flow (Phase 3), and the
wake-up hook (Phase 4) are not here yet.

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
    index.ts            ComputeProvider interface
    local.ts            sessions = working directories + child processes on this machine
    sprites.ts          Fly.io Sprites REST client (activates only with credentials, see below)
  daemon.ts             control plane wiring store + broker + pump + providers + agents
  mcp.ts                MCP over stdio (JSON-RPC), tools/list + tools/call
  index.ts              entrypoint
test/
  e2e.test.ts           spawns the real daemon, drives it over MCP stdio, verifies the store + fold
  broker.test.ts        poison event -> DLQ; unacked -> redelivery; duplicates fold harmlessly
  sprites.test.ts       credential gate + documented API shape against a mock HTTP server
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

## Run it

Requires Node >= 22.5 (uses the built-in `node:sqlite`). Zero runtime
dependencies; TypeScript is a dev dependency only.

```bash
export PATH=~/workspace/tools/node-22/bin:$PATH   # this machine's Node 22
npm install
npm run build

CAC_DATA_DIR=./.data node dist/src/index.js      # serves MCP on stdio
```

Environment variables:

| Var | Meaning | Default |
|---|---|---|
| `CAC_DATA_DIR` | where `events.db`, `broker.db`, and session workspaces live | `./.data` |
| `CAC_TENANT_ID` | the single tenant id stamped on every entity | `sean` |
| `SPRITES_TOKEN` | Fly/Sprites API token — **gates the sprites provider** | unset (provider unavailable) |
| `CAC_SPRITES_API_URL` | Sprites API base URL override (tests) | `https://api.sprites.dev` |

Point any MCP client at the daemon as a stdio server, e.g.:

```json
{ "command": "node", "args": ["dist/src/index.js"], "env": { "CAC_DATA_DIR": "/path/to/.data" } }
```

(The final Muse connector connect step is a separate, credential-gated
step — see the build status file.)

## Tools (Phase 1 surface)

`session.create`, `session.exec` (with `background: true` for detached
processes), `session.read`, `session.write`, `session.edit`,
`session.process_list`, `session.process_log`, `session.process_kill`,
`session.stop`, plus `session.set_todos` and `session.post_message` wired
to events now (full harness/dashboard behavior is Phase 2).

File operations are scoped to the session workspace — absolute paths and
`..` escapes are rejected. Background processes are `setsid`-detached with
pid/log/exit files under `.cac-runtime/proc/` in the workspace, so they
belong to the session, not to any connection.

## Providers

- **local** — always available. A session is a directory under
  `$CAC_DATA_DIR/workspaces/tenants/<tenant>/sessions/<id>/workspace` plus
  child processes. `session.stop` deletes the workspace.
- **sprites** — real client code against the documented Sprites REST API
  (`PUT /v1/sprites/{name}`, `POST /v1/sprites/{name}/exec`,
  `DELETE /v1/sprites/{name}`, `Authorization: Bearer <token>`). It reports
  itself **unavailable** and makes no network calls unless `SPRITES_TOKEN`
  (or `CAC_SPRITES_TOKEN`) is present. It has **not** been run against live
  Fly — that waits on Sean's account. Its request shapes are verified
  against a mock server in `test/sprites.test.ts`. Note: for Phase 1 the
  in-session agent runs daemon-side and drives the Sprite through the exec
  API; deploying the agent inside the Sprite is a later refinement.

## Tests

```bash
npm test    # builds, then runs node --test over dist/test/*.test.js
```

Expected: 6 tests, all passing — broker contract (3), MCP end-to-end (1),
sprites gate + mock API (2). The e2e test spawns the real daemon
subprocess, creates a session on the local provider, writes/reads/edits a
file, runs foreground and background exec, kills the background process,
stops the session, then opens the event store and asserts the persisted
events and the folded state (status, todos, messages, tool calls with
durations, process exit).

## Known Phase 1 simplifications

- The outbox retry buffer is in memory (flushed at every tool-call
  boundary). A production in-Sprite agent should spill it to disk.
- `session.checkpoint` and the `env.*` setup surface are Phase 3, not
  stubbed here. Named environments are registry rows; the `default`
  environment is auto-created on the local provider.
- Exit codes for signal-killed background processes are backstopped by an
  EXIT trap plus a liveness check; a hard-killed wrapper can yield
  `exit_code: null` with a note rather than a numeric code.
- The MCP layer implements the stdio JSON-RPC protocol directly (no SDK),
  covering `initialize`, `tools/list`, `tools/call`, and `ping`.
