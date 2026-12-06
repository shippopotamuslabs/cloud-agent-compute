# Cloud Agent Compute (CAC)

Give an AI agent real, rented compute it can drive over MCP — without giving
it your machine.

CAC is a small daemon that exposes a coding-harness tool surface
(`session.create`, `session.exec`, file read/write/edit, background
processes, todos, messages) over the Model Context Protocol. When an agent
creates a session, the daemon rents a disposable micro-VM (a Fly.io
[Sprite](https://sprites.dev)), runs the agent's commands inside it, and
records everything the session does — every tool call, todo, message, and
outcome — as an append-only event log. Events travel over Cloudflare Queues
with guaranteed delivery, so the session record survives crashes and
restarts. A web dashboard renders the record live, and a wake hook can
notify the agent when a session finishes, fails, or parks itself waiting
for a human decision.

The agent is the only driver. The dashboard never dispatches work; its only
inputs are intent notes for the agent and approve/reject decisions on
environment setup scripts.

```
            MCP (stdio or HTTPS + bearer)
  agent  ───────────────────────────────►  daemon  ──►  Sprite (micro-VM)
                                             │            session workspace
                                             │ publish
                                             ▼
                                    Cloudflare Queues
                                             │ pull, persist, ack
                                             ▼
                                    SQLite event store ──► dashboard (you)
                                             │
                                             └──────────► wake hook (agent)
```

**Status:** working proof of concept, single-user. The full loop — daemon
on a Fly Machine, Sprites sessions, Queues event bus, dashboard, wake
hook — runs in production for its author. The dashboard UI is one
dependency-free HTML page, the in-session agent drives Sprites through
their exec API from the daemon side, and auth is static bearer tokens.
See [Known limitations](#known-limitations).

**Cost shape:** the daemon is a 1 vCPU / 1 GB Fly Machine that runs 24/7
(a few dollars a month). Sprites bill only while active and sleep when
idle. Queues are effectively free at this volume. Expect roughly
$10–35/month depending on how much session time you burn.

## Prerequisites

Accounts (all yours — CAC runs entirely on infrastructure you own):

| Service | Used for | Where |
|---|---|---|
| Fly.io | hosts the daemon (Fly Machine) and the session VMs (Sprites) | https://fly.io |
| Sprites | the session micro-VMs; a feature of Fly.io with its **own** token (see below) | https://sprites.dev |
| Cloudflare | the event bus (Queues) | https://cloudflare.com |

On your machine:

- Node.js **>= 22.5** (the daemon uses the built-in `node:sqlite`; there
  are zero runtime dependencies)
- `flyctl`, the Fly.io CLI — https://fly.io/docs/flyctl/install/
- git

## Setup, totally cold

### 1. Cloudflare: a token, two queues, one consumer

1. In the Cloudflare dashboard, create an API token with the permission
   **Account → Cloudflare Queues → Edit**, scoped to your account.
   (My Profile → API Tokens → Create Token → Custom token.) Save the
   token value somewhere safe for step 4; it is shown once.
2. Note your **account ID** (dashboard home, right-hand column, or the
   URL of any zone: `dash.cloudflare.com/<account-id>/...`).
3. Create two queues and attach a pull consumer to the first. In the
   dashboard: Workers & Pages → Queues → Create queue, twice. Or with
   the API (replace `<account-id>` and `<token>`):

   ```bash
   CF=https://api.cloudflare.com/client/v4/accounts/<account-id>/queues
   AUTH="Authorization: Bearer <token>"

   # the dead-letter queue first, then the main queue
   curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
     $CF -d '{"queue_name":"cac-events-dlq"}'
   curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
     $CF -d '{"queue_name":"cac-events"}'

   # list to get the queue_id of each
   curl -s -H "$AUTH" $CF

   # attach the HTTP pull consumer to cac-events
   curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
     $CF/<cac-events-queue-id>/consumers -d '{
       "type": "http_pull",
       "dead_letter_queue": "cac-events-dlq",
       "settings": {"batch_size": 100, "max_retries": 3,
                    "retry_delay": 0, "visibility_timeout_ms": 30000}
     }'
   ```

   Write down three values: your account ID, the `cac-events` queue ID,
   and the `cac-events-dlq` queue ID. The consumer settings matter:
   `max_retries: 3` plus the dead-letter queue are what make poison
   events land in the DLQ instead of looping forever.

### 2. Fly.io and Sprites: two different tokens

- Create a Fly.io account and install `flyctl`; run `fly auth login`.
- Go to **https://sprites.dev/account** and create a Sprites token.
  **This is not a Fly.io API token.** Sprites has its own token (a
  four-part string: org slug / org id / token id / token value). A
  Fly.io dashboard token will be rejected by the Sprites API with a 401.
  Save the Sprites token for step 4.

### 3. Build

```bash
git clone https://github.com/shippopotamuslabs/cloud-agent-compute
cd cloud-agent-compute
npm install
npm run build
npm test        # 19 tests, all should pass
```

### 4. Deploy the daemon to a Fly Machine

The daemon is the always-on control plane, so it gets its own tiny Fly
Machine with a persistent volume for the event store.

1. Pick an app name and region, and edit `fly.toml`: set `app` and
   `primary_region`, and replace the Cloudflare IDs with yours from
   step 1 (the file ships carrying the reference deployment's values):

   ```toml
   [env]
     CAC_BROKER = "cloudflare"
     CAC_CF_ACCOUNT_ID = "<your-account-id>"
     CAC_CF_QUEUE_ID = "<cac-events-queue-id>"
     CAC_CF_DLQ_ID = "<cac-events-dlq-queue-id>"
   ```

   (The other `[env]` entries ship set correctly; leave them.)

2. Create the app and its volume:

   ```bash
   fly apps create <your-app-name>
   fly volumes create cac_data --size 1 --region <your-region> -a <your-app-name>
   ```

3. Choose two passwords — one for the dashboard, one for the MCP
   endpoint. They are different credentials on purpose: the dashboard
   password can approve environment scripts, the MCP credential cannot
   open the dashboard, and vice versa. Generate them however you like
   (`openssl rand -hex 24` works). Then set all four secrets. Secrets
   are write-only on Fly — the daemon receives them as environment
   variables at boot and they are never readable back through the API:

   ```bash
   fly secrets set -a <your-app-name> \
     SPRITES_TOKEN=<sprites-token-from-step-2> \
     CAC_CF_API_TOKEN=<cloudflare-token-from-step-1> \
     CAC_DASHBOARD_TOKEN=<dashboard-password-you-chose> \
     CAC_MCP_TOKEN=<mcp-password-you-chose>
   ```

4. Deploy, and watch the boot log:

   ```bash
   fly deploy -a <your-app-name>
   fly logs -a <your-app-name>
   ```

   A healthy boot prints lines like:

   ```
   [cac] broker: cloudflare-queues
   [cac] provider local: available
   [cac] provider sprites: available
   [cac] data dir: /data
   [cac] dashboard: http://0.0.0.0:8734/ (token auth, read-only)
   [cac] mcp http: http://0.0.0.0:8734/mcp (bearer auth)
   ```

   If the broker line says the config is missing, one of the
   `CAC_CF_*` values or the token secret is wrong — the daemon refuses
   to boot rather than fall back silently.

5. Open the dashboard: `https://<your-app-name>.fly.dev/?token=<dashboard-password>`.
   The token is exchanged for an HttpOnly cookie and stripped from the
   URL. You should see an empty session list.

**Running locally instead:** the daemon also runs on any machine with
Node >= 22.5. Set the same variables in your shell (plus
`CAC_DATA_DIR=/path/to/data`) and run `npm start`. Without
`CAC_NO_STDIO=1` it serves MCP on stdio; the Sprites provider activates
whenever `SPRITES_TOKEN` is present, and `CAC_BROKER` unset keeps the
local SQLite broker, so a laptop run needs no Cloudflare at all.

### 5. Connect your agent (the MCP step)

The daemon speaks MCP two ways:

- **stdio** (local runs): point any MCP client at
  `node dist/src/index.js` with the env vars it needs.
- **HTTPS** (the Fly deployment): `POST https://<your-app-name>.fly.dev/mcp`
  with header `Authorization: Bearer <CAC_MCP_TOKEN value>`. It is the
  standard MCP Streamable HTTP transport, stateless, JSON-RPC in and out.

Generic remote-MCP client configuration, for clients that support it:

```json
{
  "mcpServers": {
    "cac": {
      "url": "https://<your-app-name>.fly.dev/mcp",
      "headers": { "Authorization": "Bearer <CAC_MCP_TOKEN value>" }
    }
  }
}
```

**Where the credential lives depends on your client** — that is the one
step this repo cannot do for you. The rule: the MCP credential is stored
in your agent client's own credential store (its connector settings, its
config file, its secret vault), never in this repo and never in the
dashboard. If your client supports custom connectors with a secure
credential prompt, prefer that over pasting the value into a plaintext
config file.

Verify the connection by calling `session.list` — an empty list means
you are connected and authenticated.

### 6. First session

From your agent, or any MCP client:

1. `session.create {"provider": "sprites", "project": "hello"}`
   → returns a `session_id`; the daemon creates a Sprite.
2. `session.exec {"session_id": "...", "command": "uname -a && whoami"}`
   → you are `sprite` in a fresh micro-VM.
3. `session.set_todos`, `session.post_message`, `session.write`,
   `session.read` — watch them appear in the dashboard in real time.
4. `session.complete {"session_id": "...", "summary": "..."}` then
   `session.stop {"session_id": "..."}` — the Sprite is destroyed; the
   session record stays in the dashboard forever.

### 7. Environments (optional, recommended)

A run session starts from a naked machine and **may not install
anything**. Reusable setups are built once, approved by you, and
snapshotted:

1. The agent calls `env.setup_start` and drives a setup session with the
   normal `session.*` tools, converging on a setup script
   (`env.set_script`).
2. `env.request_approval` marks it pending. You review the exact script
   in the dashboard and click Approve or Reject. Approval binds to that
   script revision — any later edit sends it back to draft.
3. The agent calls `env.publish`; the workspace is checkpointed.
4. `session.create {"environment": "<name>"}` restores the checkpoint.
   Creating against an unpublished environment fails loudly.

The `default` environment is implicitly published (empty workspace), so
none of this is required to start.

### 8. Wake hook (optional)

The daemon records a wake whenever a session completes, fails, enters
the waiting state, receives a dashboard intent note, or a background
process exits nonzero in a live session. The `cac-hook` CLI polls the
feed, prints each record as a JSON line, and marks it delivered only
after printing:

```bash
CAC_DASHBOARD_URL=https://<your-app-name>.fly.dev \
CAC_DASHBOARD_TOKEN=<dashboard-password> \
  npm run hook -- --once
```

Run it on a timer, from a supervisor, or from your agent runtime's hook
mechanism, and feed its stdout to the agent as notifications. Long-poll
mode (no `--once`) polls every 60s by default (`CAC_HOOK_INTERVAL_S`).

## Where every credential goes

| Credential | Get it from | Put it | Read by |
|---|---|---|---|
| Sprites token | sprites.dev/account | `fly secrets set SPRITES_TOKEN=...` (or shell env locally) | daemon's sprites provider |
| Cloudflare API token (Queues Edit) | Cloudflare dashboard → API Tokens | `fly secrets set CAC_CF_API_TOKEN=...` (or shell env / `CAC_CF_TOKEN_FILE`) | daemon's queues broker |
| Cloudflare account + queue IDs | Cloudflare dashboard / queue list call | `fly.toml` `[env]` (not secret) | daemon's queues broker |
| Dashboard password (you choose it) | your password generator | `fly secrets set CAC_DASHBOARD_TOKEN=...` | daemon; you type it into the dashboard URL once |
| MCP password (you choose it) | your password generator | `fly secrets set CAC_MCP_TOKEN=...`, and the same value in your MCP client's credential store | daemon; your agent client |
| Dashboard URL | `https://<your-app-name>.fly.dev` | your hook config (`CAC_DASHBOARD_URL`) and your browser | `cac-hook`, you |

Nothing secret is ever committed to this repo, written to the event
store, or returned by any tool.

## Configuration reference

The daemon loads configuration from a JSON file (`./cac.json` if present, or
the path in `CAC_CONFIG`) with sections for `broker`, `providers`, and `http`.
Environment variables override values from the file. Every env-only deployment
continues to work identically when no config file is present.

```json
{
  "dataDir": "./.data",
  "tenantId": "default",
  "noStdio": false,
  "broker": {
    "type": "cloudflare",
    "cloudflare": {
      "accountId": "<your-account-id>",
      "queueId": "<cac-events-queue-id>",
      "dlqId": "<cac-events-dlq-queue-id>"
    }
  },
  "providers": {
    "sprites": {
      "apiUrl": "https://api.sprites.dev"
    }
  },
  "http": {
    "host": "127.0.0.1",
    "port": 8734
  }
}
```

Inspect the effective merged configuration (with every secret masked) before
booting:

```bash
npm run config:print        # or: node dist/src/index.js --print-config
```

Keep secrets (`apiToken`, `token`, `dashboardPassword`, `mcpPassword`) out of
committed files — supply them via environment variables (or `fly secrets set`)
so they override the config file at runtime.

### Environment variable overrides

| Var | Config path | Meaning | Default |
|---|---|---|---|
| `CAC_CONFIG` | — | path to config JSON file | `./cac.json` if present |
| `CAC_DATA_DIR` | `dataDir` | event store, broker DB (local mode), workspaces, checkpoints | `./.data` |
| `CAC_TENANT_ID` | `tenantId` | tenant id stamped on every entity | `default` |
| `CAC_BROKER` | `broker.type` | `cloudflare` for Cloudflare Queues; anything else = local SQLite broker | `local` |
| `CAC_CF_API_TOKEN` | `broker.cloudflare.apiToken` | Cloudflare token (see above) | unset |
| `CAC_CF_TOKEN_FILE` | `broker.cloudflare.tokenFile` | file to read the Cloudflare token from instead | unset |
| `CAC_CF_ACCOUNT_ID` | `broker.cloudflare.accountId` | Cloudflare account ID (required with `CAC_BROKER=cloudflare`) | unset |
| `CAC_CF_QUEUE_ID` | `broker.cloudflare.queueId` | the main queue's ID (required with `CAC_BROKER=cloudflare`) | unset |
| `CAC_CF_DLQ_ID` | `broker.cloudflare.dlqId` | the dead-letter queue's ID (enables the dashboard DLQ view) | unset |
| `SPRITES_TOKEN` | `providers.sprites.token` | Sprites token; gates the sprites provider | unset (provider unavailable) |
| `CAC_SPRITES_TOKEN` | `providers.sprites.token` | alternate name for the same token | unset |
| `CAC_SPRITES_TOKEN_FILE` | `providers.sprites.tokenFile` | file to read the Sprites token from instead | unset |
| `CAC_SPRITES_API_URL` | `providers.sprites.apiUrl` | Sprites API base URL override (tests) | `https://api.sprites.dev` |
| `CAC_DASHBOARD_PASSWORD` | `http.dashboardPassword` | dashboard password; unset = no HTTP listener at all (deprecated alias: `CAC_DASHBOARD_TOKEN`) | unset |
| `CAC_DASHBOARD_PORT` | `http.port` | dashboard/MCP HTTP port | `8734` |
| `CAC_DASHBOARD_HOST` | `http.host` | bind address; `0.0.0.0` on Fly, loopback otherwise | loopback |
| `CAC_MCP_PASSWORD` | `http.mcpPassword` | MCP endpoint password; unset = no `/mcp` route (deprecated alias: `CAC_MCP_TOKEN`) | unset |
| `CAC_NO_STDIO` | `noStdio` | `1` = service mode (no stdio MCP; used on Fly) | `false` |
| `CAC_DASHBOARD_URL` | — | hook CLI only: dashboard base URL to poll | `http://127.0.0.1:8734` |
| `CAC_HOOK_INTERVAL_S` | — | hook CLI only: long-poll interval, seconds | `60` |

Note: the HTTP listener (dashboard + `/mcp`) exists only when
`CAC_DASHBOARD_PASSWORD` (`http.dashboardPassword`) is set, and `/mcp`
additionally requires `CAC_MCP_PASSWORD` (`http.mcpPassword`).

## Tools

Sessions: `session.create`, `session.exec` (`background: true` for
detached processes), `session.read`, `session.write`, `session.edit`,
`session.process_list`, `session.process_log`, `session.process_kill`,
`session.stop`, `session.set_todos`, `session.post_message`,
`session.get_state`, `session.list`, `session.set_waiting`,
`session.clear_waiting`, `session.complete`, `session.fail`.

Environments (setup sessions only, enforced by session kind):
`env.setup_start`, `env.set_script`, `env.request_approval`,
`env.publish`, `env.list`, `env.get`.

File operations are scoped to the session workspace; absolute paths and
`..` escapes are rejected. There is deliberately no install tool — a run
session gets exactly what its environment's published checkpoint
contains.

Dashboard routes: `GET /` and `GET /sessions/<id>` (UI),
`GET /api/sessions`, `GET /api/sessions/<id>`, `GET /api/environments`,
`GET /api/system` (DLQ view), `GET /api/events` (SSE), plus the only two
inputs — `POST /api/sessions/<id>/notes` (intent note) and
`POST /api/environments/<name>/approve|reject` — and the machine-only
hook feed `GET /api/wake`, `POST /api/wake/<id>/delivered`. Every other
write returns 405.

## Design invariants

- **Events are the record.** Session and environment state is folded
  from an append-only event log, never stored as mutable rows.
  `(tenant_id, session_id, seq)` is the events primary key, so a
  redelivered event folds as a harmless duplicate.
- **Ack only after persist.** The consumer writes to the event store
  first and acks the queue message second. A crash between the two means
  redelivery, not loss. A message that fails validation three times
  lands in the dead-letter queue, visible in the dashboard's System
  section.
- **The agent narrates nothing.** Every tool call is wrapped in
  `tool_call.started` / `tool_call.finished` events (tool, target,
  duration, exit status) by the session agent itself, so the timeline in
  the dashboard is complete by construction.
- **Approval binds to a script.** An environment can only be published
  from the approved state, and approval attaches to one exact setup
  script revision.
- **Wakes derive from the persisted log only** — never from raw queue
  traffic — and at most one wake record exists per triggering event.
  Heartbeats and ordinary tool calls never wake.
- **tenant_id everywhere.** Every table carries it. Today there is one
  tenant; the column exists so multi-tenancy is an auth refactor, not a
  data migration.

## Known limitations

- **128 KB queue messages.** Cloudflare Queues caps message size; an
  event carrying a larger payload (a huge exec output) fails loudly at
  publish instead of being truncated or dropped. Chunking is future
  work.
- **Sprites environment checkpoints are unsupported.** The local
  provider snapshots directories; on Sprites, `env.publish` fails loudly
  until the Sprites checkpoint API is wired and verified. Sprites run
  sessions use the `default` environment.
- **The outbox retry buffer is in memory** (flushed at every tool-call
  boundary). A hard kill mid-call can lose the in-flight event.
- **The in-session agent runs daemon-side** and drives the Sprite
  through its exec API; it does not yet live inside the Sprite.
- **Static bearer auth** on both HTTP surfaces (dashboard, MCP), with
  separate passwords per surface. No OAuth, no per-user accounts.
- **Single tenant**, despite the schema carrying `tenant_id`.

## Development

```bash
npm run build   # tsc -> dist/
npm test        # build + node --test (19 tests)
npm start       # node dist/src/index.js
```

Layout: `src/daemon.ts` is the control plane; `src/store.ts` the event
store and fold; `src/broker.ts` / `src/cf-broker.ts` the local and
Cloudflare brokers behind one async contract; `src/pump.ts` the
consumer; `src/outbox.ts` the agent-side publisher; `src/agent.ts` the
in-session agent; `src/providers/` the compute providers (`local`,
`sprites`); `src/mcp.ts` + `src/mcp-http.ts` the MCP transports;
`src/dashboard.ts` the HTTP dashboard; `src/wake.ts` the wake engine;
`src/hook-cli.ts` the `cac-hook` CLI. `DEPLOY.md` is the author's deploy
runbook for the reference deployment.
