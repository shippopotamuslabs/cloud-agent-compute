# Cloud Agent Compute (CAC)

Give an AI agent real, rented compute it can drive over MCP — without giving
it your machine.

CAC is a small daemon that exposes a coding-harness tool surface
(`session.create`, `session.exec`, file read/write/edit, background
processes, todos, messages) over the Model Context Protocol. When an agent
creates a session, the daemon rents a disposable micro-VM (a Fly.io
[Sprite](https://sprites.dev) or a [Fly Machine](https://fly.io/docs/machines/)),
runs the agent's commands inside it, and records everything the session does —
every tool call, todo, message, and outcome — as an append-only event log.
Events travel over Cloudflare Queues with guaranteed delivery, so the session
record survives crashes and restarts. A web dashboard renders the record live,
and wake notifications (both a polling CLI and an HMAC-signed webhook) notify
the agent when a session finishes, fails, or parks itself waiting for a human
decision.

The agent drives all coding work inside sessions. The dashboard lets you
inspect sessions, environments, and broker health, leave intent notes,
approve/reject/publish environments, stop active sessions, and archive or
restore finished records via append-only events.

```
            MCP (stdio or HTTPS + bearer)
  agent  ───────────────────────────────►  daemon  ──►  Sprite / Fly Machine
                                             │            session workspace
                                             │ publish
                                             ▼
                                    Cloudflare Queues
                                             │ pull, persist, ack
                                             ▼
                                    SQLite event store ──► dashboard (you)
                                             │
                                             ├──► wake webhook (HMAC-SHA256 POST)
                                             └──► cac-hook CLI (polling)
```

**Status:** working proof of concept, single-user. The full loop — daemon
on a Fly Machine, Sprites and Fly Machines session providers, Cloudflare
Queues event bus, dashboard, wake webhook + hook CLI — runs with zero
runtime dependencies. The dashboard UI is one dependency-free HTML page, the
in-session agent drives compute providers through their exec APIs from the
daemon side, and auth uses static bearer passwords. See
[Known limitations](#known-limitations).

**Cost shape:** the daemon is a 1 vCPU / 1 GB Fly Machine that runs 24/7
(a few dollars a month). Sprites bill only while active and sleep when
idle; Fly Machines bill only while running. Queues are effectively free at
this volume. Expect roughly $10–35/month depending on how much session time
you burn.

## Prerequisites

Accounts (all yours — CAC runs entirely on infrastructure you own):

| Service | Used for | Where |
|---|---|---|
| Fly.io | hosts the daemon (Fly Machine) and optional `fly-machines` session VMs | https://fly.io |
| Sprites | the primary session micro-VMs; a feature of Fly.io with its **own** token (see below) | https://sprites.dev |
| Cloudflare | the event bus (Queues) | https://cloudflare.com |

On your machine:

- Node.js **>= 22.5** (the daemon uses the built-in `node:sqlite`; there
  are zero runtime dependencies)
- `flyctl`, the Fly.io CLI — https://fly.io/docs/flyctl/install/
- git

## Setup, totally cold

### 1. Gather your Cloudflare, Fly.io, and Sprites tokens

1. **Cloudflare:**
   - In the Cloudflare dashboard, create an API token with the permission
     **Account → Cloudflare Queues → Edit**, scoped to your account.
     (My Profile → API Tokens → Create Token → Custom token.)
   - Note your **account ID** (dashboard home, right-hand column, or the
     URL of any zone: `dash.cloudflare.com/<account-id>/...`).
2. **Fly.io:**
   - Create a Fly.io account, install `flyctl`, and run `fly auth login`.
3. **Sprites:**
   - Go to **https://sprites.dev/account** and create a Sprites token.
     **This is not a Fly.io API token.** Sprites has its own token (a
     four-part string: org slug / org id / token id / token value). A
     Fly.io API token will be rejected by the Sprites API with a 401.

### 2. Build and run `cac setup`

```bash
git clone https://github.com/shippopotamuslabs/cloud-agent-compute
cd cloud-agent-compute
npm install
npm run build
npm test        # 44 tests, all should pass
```

Run `cac setup` (`npm run setup` or `cac-setup`) to provision the
Cloudflare queues (`cac-events-dlq`, `cac-events`, and the `http_pull`
consumer with `max_retries: 3`), generate CSPRNG `CAC_DASHBOARD_PASSWORD`
and `CAC_MCP_PASSWORD` credentials, render a Fly config from
`fly.toml.template`, and print the exact `fly` commands for you to run:

```bash
CAC_CF_ACCOUNT_ID=<your-account-id> \
CAC_CF_API_TOKEN=<cloudflare-token> \
SPRITES_TOKEN=<sprites-token> \
  npm run setup -- --app <your-app-name> --region iad --out fly.my-cac.toml
```

(Omit the env vars when running in an interactive terminal to be prompted
instead. Passing `--out fly.my-cac.toml` avoids touching the repository's
committed `fly.toml`; `cac setup` refuses to overwrite an existing file
unless `--force` is passed. Never commit secrets — `cac setup` writes no
tokens or passwords into any file, holds no Fly credentials, and prints
the two generated passwords **once** in a **SAVE IT NOW** block.)

If you prefer to provision Cloudflare Queues manually instead of using
`cac setup`, create `cac-events-dlq`, create `cac-events`, and attach an
`http_pull` consumer (`batch_size: 100`, `max_retries: 3`,
`retry_delay: 0`, `visibility_timeout_ms: 30000`,
`dead_letter_queue: "cac-events-dlq"`).

### 3. Deploy the daemon from the prebuilt container image

Run the four commands printed by `cac setup`:

1. Create the Fly app and its persistent volume:

   ```bash
   fly apps create <your-app-name>
   fly volumes create cac_data --size 1 --region iad -a <your-app-name>
   ```

2. Set all four secrets (copy the exact command from `cac setup`'s
   **SAVE IT NOW** output; secrets are write-only on Fly):

   ```bash
   fly secrets set -a <your-app-name> \
     SPRITES_TOKEN=<sprites-token> \
     CAC_CF_API_TOKEN=<cloudflare-token> \
     CAC_DASHBOARD_PASSWORD=<generated-dashboard-password> \
     CAC_MCP_PASSWORD=<generated-mcp-password>
   ```

3. Deploy from the prebuilt GHCR container image (no local Docker build or
   tarball upload required; `.github/workflows/publish-image.yml` publishes
   `ghcr.io/shippopotamuslabs/cloud-agent-compute:<tag>` and `:latest` on
   every `v*` tag):

   ```bash
   fly deploy -a <your-app-name> -c fly.my-cac.toml \
     --image ghcr.io/shippopotamuslabs/cloud-agent-compute:<tag>
   ```

   > **One-time GHCR step:** After the first `v*` tag push publishes the
   > image, a `shippopotamuslabs` org admin must flip the
   > `cloud-agent-compute` package visibility to **Public** in GitHub's
   > package settings so Fly.io can pull it without registry credentials.
   > (To build from source instead, use `fly deploy -a <your-app-name>`
   > with `[build] dockerfile = "Dockerfile"`.)

4. Watch the boot log (`fly logs -a <your-app-name>`):

   ```
   [cac] broker: cloudflare-queues
   [cac] provider local: unavailable (local provider is disabled in service mode...)
   [cac] provider sprites: available
   [cac] provider fly-machines: unavailable (...)
   [cac] data dir: /data
   [cac] dashboard: http://0.0.0.0:8734/ (password auth, read-only)
   [cac] mcp http: http://0.0.0.0:8734/mcp (bearer auth)
   ```

   If the broker line says config is missing, one of `CAC_CF_*` or
   `CAC_CF_API_TOKEN` is wrong — the daemon refuses to boot rather than fall
   back silently.

5. Open the dashboard:
   `https://<your-app-name>.fly.dev/?token=<CAC_DASHBOARD_PASSWORD>`.
   The password is exchanged for an `HttpOnly; Secure; SameSite=Strict`
   cookie and stripped from the URL. You should see an empty session list.

### 4. Verify with `cac doctor`

Run the read-only preflight/health check (`npm run doctor` or `cac-doctor`)
to verify your Sprites token, Cloudflare token and `http_pull`/DLQ wiring,
daemon reachability, dashboard password (`GET /api/sessions`), MCP password
(`POST /mcp` `tools/list`), and `/api/system`:

```bash
CAC_DASHBOARD_URL=https://<your-app-name>.fly.dev \
CAC_DASHBOARD_PASSWORD=<dashboard-password> \
CAC_MCP_PASSWORD=<mcp-password> \
CAC_CF_ACCOUNT_ID=<your-account-id> \
CAC_CF_API_TOKEN=<cloudflare-token> \
SPRITES_TOKEN=<sprites-token> \
  npm run doctor
```

Every check prints `PASS` or `FAIL` with a plain-language fix hint, and the
command exits nonzero if any check fails.

**Running locally instead:** the daemon also runs on any machine with
Node >= 22.5. Create a `cac.json` (or set env vars) and run `npm start`.
Without `CAC_NO_STDIO=1` it serves MCP on stdio (with the `local` provider
enabled); `CAC_BROKER` unset keeps the local SQLite broker, so a laptop
run needs no Cloudflare at all.

### 5. Connect your agent (the MCP step)

The daemon speaks MCP two ways:

- **stdio** (local runs): point any MCP client at
  `node dist/src/index.js` with your `cac.json` or env vars.
- **HTTPS** (the Fly deployment): `POST https://<your-app-name>.fly.dev/mcp`
  with header `Authorization: Bearer <CAC_MCP_PASSWORD>`. It is the
  standard MCP Streamable HTTP transport, stateless, JSON-RPC in and out.

Generic remote-MCP client configuration, for clients that support it:

```json
{
  "mcpServers": {
    "cac": {
      "url": "https://<your-app-name>.fly.dev/mcp",
      "headers": { "Authorization": "Bearer <CAC_MCP_PASSWORD>" }
    }
  }
}
```

**Where the credential lives depends on your client** — that is the one
step this repo cannot do for you. The rule: the MCP password is stored
in your agent client's own credential store (its connector settings, its
config file, its secret vault), never in this repo and never in the
dashboard. If your client supports custom connectors with a secure
credential prompt, prefer that over pasting the value into a plaintext
config file.

Verify the connection by calling `session.list` — an empty list means
you are connected and authenticated.

### 6. First session (`sprites` or `fly-machines`)

From your agent, or any MCP client:

1. `session.create {"provider": "sprites", "project": "hello"}`
   (or `"provider": "fly-machines"` when `CAC_FLY_API_TOKEN` and
   `CAC_FLY_MACHINES_APP` are configured) → returns a `session_id` and
   provisions a micro-VM.
2. `session.exec {"session_id": "...", "command": "uname -a && whoami"}`
   → runs inside the session workspace (`$HOME/cac-workspace` on Sprites,
   `/workspace/cac-workspace` on Fly Machines).
3. `session.set_todos`, `session.post_message`, `session.write`,
   `session.read` — watch them appear in the dashboard in real time.
4. `session.complete {"session_id": "...", "summary": "..."}` then
   `session.stop {"session_id": "..."}` — destroys the remote VM; the
   session record stays in the dashboard forever.

### 7. Environments (Clean-Room Verified Script Replay)

A run session starts from a naked machine and **may not install
anything** interactively. Reusable setups are defined as plain setup
scripts (no credentials, capped at 48 KB), approved by you against the
exact revision and SHA-256 hash, verified on a fresh disposable VM, and
replayed asynchronously when run sessions start:

1. The agent calls `env.setup_start` and drives a setup session with the
   normal `session.*` tools, converging on a setup script
   (`env.set_script`). Static scanning rejects literal secrets and checks
   serialized event size.
2. `env.request_approval` marks it pending with `script_revision` and
   `script_sha256`. You review the exact script in the dashboard and click
   Approve or Reject (a 409 conflict rejects stale approvals if the script
   changed). Approval attaches to that exact revision and hash — any later
   edit sends the draft back to `draft` without altering any already
   published version.
3. The agent calls `env.publish`; the daemon validates approval and hash
   synchronously, records `env.publish_started` (moving status to
   `publishing`), and returns promptly while verification runs in the
   background. The daemon provisions a fresh disposable verification VM on
   the environment's target provider (`local`, `sprites`, or
   `fly-machines`), runs the approved script non-interactively with a
   scrubbed environment (`bash -euo pipefail`,
   `DEBIAN_FRONTEND=noninteractive`), destroys the verification VM in
   `finally` on every outcome (and reaps orphaned verification VMs on
   boot), and emits `env.published` on exit 0 or `env.publish_failed` on
   failure/timeout (returning status to `approved` for retry). Both
   outcomes record a wake so the driver learns the result without polling.
4. `session.create {"environment": "<name>"}` provisions a fresh VM,
   delivers the published script (`/fs/write` on Sprites, `config.files`
   on Fly Machines), starts replay asynchronously, and returns immediately
   in `provisioning` status. On exit 0 the session transitions to
   `running`; on failure or timeout the VM is destroyed, `session.failed`
   is recorded, and a wake fires. Creating against an unpublished
   environment or a mismatched provider fails loudly.

The `default` environment is implicitly published (empty workspace), so
none of this is required to start.

**Stage timings.** A setup script can delimit provisioning stages with
inert comment markers, one per stage, in the form `# cac-stage: <name>`
(name: letters, digits, `-`, `_`). Keep markers at the top level of the
script: a marker-shaped line inside a heredoc body, a string, or a
function body is data or definition text, not a stage boundary (the
runner's scanner skips heredoc bodies and function definitions on a
best-effort basis, but top-level markers are the supported form). The replay runner times each stage as
the script executes and records the breakdown next to the total:
`published_verification_stages` on the environment (latest publish, or
`last_publish_error.stages` after a failed publish) and
`bootstrap_duration_ms` / `bootstrap_stages` on the session record,
readable through `env.get` and `session.get_state`. Stage durations sum
to the recorded total within a few seconds. A script without markers
replays as a single stage named `script`, and commands before the first
marker form the `preamble` stage. Markers are plain comments, so they
change the script hash like any other edit and ride the normal approval
flow.

**Restore fallback.** When a session create attempts a checkpoint
restore (ENC-1080) and the fork fails, creation falls back to the
script replay and the session record carries `restore_fallback` with
the attempted checkpoint id and the provider error (ENC-1118),
readable through `session.get_state`. A Sprites generation failure
(ENC-1123, below) is the one exception: it fails the create instead
of falling back.

**Sprites 2 only (ENC-1123).** CAC runs every sprite on Sprites 2.
Every Sprites API request carries the `Sprites-Api-Version:
2026-12-01` header, and sprite creation reads the created sprite's
generation back. The organization setting chooses the generation;
the API offers no per-create control. A create that lands on Sprites
1 deletes the sprite and fails, with the one-time fix named in the
error. A checkpoint restore whose source sprite sits on Sprites 1
fails the session create the same way. An organization that already
used Sprites 1 turns on Sprites 2 once in the Fly.io dashboard
(organization Settings, Sprites, Turn on Sprites 2). After the
switch, re-publish each environment so its checkpoint source is
created on Sprites 2.

Curated environments (ENC-806) are the operator-published environments
every tenant may read and run: `python-documents-data` and
`node-typescript` (allowlist in `src/curated-envs.ts`, operator setup
scripts in `docs/curated-environments/`). A tenant sees a published
curated environment with its display name and a Curated badge, and
`session.create` replays the published script under the tenant. Reads
and runs only: approve, reject, publish, archive, and setup against a
curated name answer the same unknown-environment error as a name that
does not exist. Every other operator environment stays operator-only.

#### Session outbox

Every run session workspace reserves `outbox/` for files the user
should keep (`src/artifact-outbox.ts` is the single code definition).
Setup sessions do not reserve `outbox/`. `session.create` returns
`outbox_dir` and `outbox_guidance`: the base guidance for a plain
environment, extended with the environment description for a curated
environment. MCP `initialize` returns the base guidance in
`instructions`. Put every file the user should keep in `outbox/`. At
session end, everything in `outbox/` transfers to the user
unconditionally. Files left outside `outbox/` stay temporary and are
removed when the session ends.

The reserved manifest file `outbox/outbox-manifest.json` gives
stable document identity for replaced files. The daemon
transfers it unconditionally like any other outbox file. It
returns as a normal artifact entry by
`GET /api/sessions/:id/artifacts`. The daemon never parses or
executes it at capture time. Enclave ingest owns LibraryItem
identity and migration execution. Tenant identity comes only
from the verified assertion. The manifest carries no tenant
field. A manifest entry that references another tenant's item
ID does nothing in the daemon. Enclave enforces ownership on
ingest.

Manifest contract:

```json
{
  "version": 1,
  "items": [
    { "filename": "notes/new-doc.md" },
    {
      "filename": "notes/updated-doc.md",
      "replaces_item_id": "item-123",
      "schema_version": 2,
      "schema_hash": "abc123",
      "migrations": {
        "renames": { "old_title": "title" },
        "drops": ["legacy"],
        "defaults": { "status": "draft" }
      }
    }
  ]
}
```

The root allows only `version` and `items`. `version` equals
`1`. Each entry allows only `filename`, `replaces_item_id`,
`schema_version`, `schema_hash`, and `migrations`. `filename`
is required. It names a file under `outbox/`. It does not name
the manifest itself. `replaces_item_id` gives the stable
LibraryItem ID for an update. A new document omits it.
`schema_version` is a positive integer. `schema_hash` is a
non-empty string. `migrations` allows only `renames`, `drops`,
and `defaults`. `renames` maps old state keys to new state
keys. `drops` lists state keys to remove. `defaults` sets a
key only when the key is absent. The parser also rejects
duplicate filenames. It rejects duplicate `replaces_item_id`
values. It rejects duplicate `drops` entries. It rejects
duplicate rename targets. It rejects a rename source that
also appears in `drops`. It rejects a rename target that is
also a rename source. It rejects `__proto__` as a rename
source. It rejects `__proto__` as a rename target. It rejects
`__proto__` as a `drops` entry. It rejects `__proto__` as a
`defaults` key. It rejects an empty rename source. It rejects
an empty rename target. It rejects empty `defaults` keys. It
rejects whitespace or control characters (including C1) in
`replaces_item_id`.

### 8. Wake notifications: webhook or `cac-hook` (optional)

The daemon records a durable wake whenever a session completes, fails,
enters the waiting state, receives a dashboard intent note, a background
process exits nonzero in a live session, or an environment publish
finishes (`env.published` or `env.publish_failed`).

**Option A — Push webhook:** set `CAC_WAKE_WEBHOOK_URL` (or
`wake.webhookUrl` in `cac.json`) and `CAC_WAKE_WEBHOOK_SECRET` (or
`wake.webhookSecret`). Whenever a new wake record is written, the daemon
fires a non-blocking POST with the JSON `WakeRecord` body and an
HMAC-SHA256 signature header:

```
X-CAC-Signature: sha256=<hex-hmac-sha256-of-raw-body>
```

Deliveries use a short timeout (`wake.webhookTimeoutMs`, default 5000 ms).
A failing or slow webhook never blocks or loses the durable wake record;
failures are logged to stderr.

**Option B — Polling CLI (`cac-hook`):** polls the feed, prints each
record as a JSON line, and marks it delivered only after printing:

```bash
CAC_DASHBOARD_URL=https://<your-app-name>.fly.dev \
CAC_DASHBOARD_PASSWORD=<dashboard-password> \
  npm run hook -- --once
```

Run it on a timer or from your agent runtime's hook mechanism. Long-poll
mode (no `--once`) polls every 60s by default (`CAC_HOOK_INTERVAL_S`).

## Where every credential goes

| Credential | Get it from | Put it | Read by |
|---|---|---|---|
| Sprites token | `sprites.dev/account` | `fly secrets set SPRITES_TOKEN=...` (or `CAC_SPRITES_TOKEN_FILE` / shell env) | daemon's `sprites` provider |
| Fly Machines API token + app (optional) | `fly tokens create ...` + Fly app name | `fly secrets set CAC_FLY_API_TOKEN=...` + `CAC_FLY_MACHINES_APP=...` | daemon's `fly-machines` provider |
| Cloudflare API token (Queues Edit) | Cloudflare dashboard → API Tokens | `fly secrets set CAC_CF_API_TOKEN=...` (or `CAC_CF_TOKEN_FILE` / shell env) | daemon's queues broker |
| Cloudflare account + queue IDs | `cac setup` / Cloudflare dashboard | generated `fly.toml` `[env]` or `cac.json` (not secret) | daemon's queues broker |
| Dashboard password | generated by `cac setup` | `fly secrets set CAC_DASHBOARD_PASSWORD=...` | daemon; you type it into the dashboard URL once |
| MCP password | generated by `cac setup` | `fly secrets set CAC_MCP_PASSWORD=...`, and in your MCP client's credential store | daemon; your agent client |
| Wake webhook secret (optional) | your secret generator | `fly secrets set CAC_WAKE_WEBHOOK_SECRET=...` and your webhook receiver | daemon's wake engine |
| Dashboard URL | `https://<your-app-name>.fly.dev` | `CAC_DASHBOARD_URL` and your browser | `cac-hook`, `cac-doctor`, you |

Nothing secret is ever committed to this repo, written to the event
store, or returned by any tool.

## Configuration reference

The daemon loads configuration from a JSON file (`./cac.json` if present, or
the path in `CAC_CONFIG`) with sections for `broker`, `providers`, `http`,
`wake`, and `github`. Environment variables override values from the file. Every
env-only deployment continues to work identically when no config file is
present.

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
      "apiUrl": "https://api.sprites.dev",
      "reaperIntervalMs": 60000,
      "reaperGraceMs": 600000,
      "reaperEnabled": true,
      "checkpointEnabled": true
    },
    "flyMachines": {
      "app": "<your-worker-app>",
      "region": "iad",
      "image": "debian:bookworm-slim",
      "apiUrl": "https://api.machines.dev"
    }
  },
  "http": {
    "host": "127.0.0.1",
    "port": 8734
  },
  "wake": {
    "webhookUrl": "https://example.com/cac-wake",
    "webhookTimeoutMs": 5000
  },
  "github": {
    "appId": "<github-app-id>",
    "installationId": "<installation-id>",
    "environmentRepos": {
      "stratum": "shippopotamuslabs/stratum"
    }
  }
}
```

Inspect the effective merged configuration (with every secret masked as
`"***"`) before booting:

```bash
npm run config:print        # or: node dist/src/index.js --print-config
```

Keep secrets (`apiToken`, `token`, `dashboardPassword`, `mcpPassword`,
`webhookSecret`) out of committed files — supply them via environment
variables (or `fly secrets set`) so they override the config file at
runtime.

### Environment variable overrides

| Var | Config path | Meaning | Default |
|---|---|---|---|
| `CAC_CONFIG` | — | path to config JSON file | `./cac.json` if present |
| `CAC_DATA_DIR` | `dataDir` | event store, broker DB (local mode), workspaces, checkpoints | `./.data` |
| `CAC_TENANT_ID` | `tenantId` | owner (break-glass) tenant id; tenant requests carry their own | `default` |
| `CAC_NO_STDIO` | `noStdio` | `1` = service mode (no stdio MCP; disables `local` provider unless opted in) | `false` |
| `CAC_ENABLE_LOCAL_PROVIDER` | — | `1` = allow the `local` provider in service mode (`CAC_NO_STDIO=1`) | unset |
| `CAC_ENV_BOOTSTRAP_TIMEOUT_MS` | `bootstrapTimeoutMs` | clean-room environment bootstrap timeout (ms) for publish and session replay | `600000` |
| `CAC_BROKER` | `broker.type` | `cloudflare` for Cloudflare Queues; anything else = local SQLite broker | `local` |
| `CAC_CF_API_TOKEN` | `broker.cloudflare.apiToken` | Cloudflare token (Queues Edit) | unset |
| `CAC_CF_TOKEN_FILE` | `broker.cloudflare.tokenFile` | file to read the Cloudflare token from instead | unset |
| `CAC_CF_ACCOUNT_ID` | `broker.cloudflare.accountId` | Cloudflare account ID (required with `CAC_BROKER=cloudflare`) | unset |
| `CAC_CF_QUEUE_ID` | `broker.cloudflare.queueId` | main queue ID (required with `CAC_BROKER=cloudflare`) | unset |
| `CAC_CF_DLQ_ID` | `broker.cloudflare.dlqId` | dead-letter queue ID (enables the dashboard DLQ view) | unset |
| `SPRITES_TOKEN` | `providers.sprites.token` | Sprites token; gates the `sprites` provider | unset (provider unavailable) |
| `CAC_SPRITES_TOKEN` | `providers.sprites.token` | alternate name for the Sprites token | unset |
| `CAC_SPRITES_TOKEN_FILE` | `providers.sprites.tokenFile` | file to read the Sprites token from instead | unset |
| `CAC_SPRITES_API_URL` | `providers.sprites.apiUrl` | Sprites API base URL override (tests) | `https://api.sprites.dev` |
| `CAC_SPRITE_REAPER_INTERVAL_MS` | `providers.sprites.reaperIntervalMs` | sprite orphan reconciler tick interval (ms) | `60000` |
| `CAC_SPRITE_REAPER_GRACE_MS` | `providers.sprites.reaperGraceMs` | how long an orphaned sprite must be observed before it is reaped (ms) | `600000` |
| `CAC_SPRITE_REAPER_ENABLED` | `providers.sprites.reaperEnabled` | `0` disables the sprite orphan reconciler; anything else enables it (when a Sprites token is set) | unset (enabled) |
| `CAC_SPRITE_CHECKPOINT_ENABLED` | `providers.sprites.checkpointEnabled` | `0` disables sprite checkpoint creation on environment publish; anything else enables it (when a Sprites token is set) | unset (enabled) |
| `CAC_FLY_API_TOKEN` | `providers.flyMachines.token` | Fly Machines token (`FLY_API_TOKEN` also accepted); gates `fly-machines` | unset (provider unavailable) |
| `FLY_API_TOKEN` | `providers.flyMachines.token` | fallback Fly token name | unset |
| `CAC_FLY_TOKEN_FILE` | `providers.flyMachines.tokenFile` | file to read the Fly token from instead | unset |
| `CAC_FLY_MACHINES_APP` | `providers.flyMachines.app` | Fly app hosting `fly-machines` session VMs (required for `fly-machines`) | unset |
| `CAC_FLY_MACHINES_REGION` | `providers.flyMachines.region` | Fly region for new session Machines | Fly default |
| `CAC_FLY_MACHINES_IMAGE` | `providers.flyMachines.image` | OCI image for `fly-machines` session VMs | `debian:bookworm-slim` |
| `CAC_FLY_MACHINES_API_URL` | `providers.flyMachines.apiUrl` | Fly Machines API base URL override (tests) | `https://api.machines.dev` |
| `CAC_DASHBOARD_PASSWORD` | `http.dashboardPassword` | dashboard password; unset = no HTTP listener (deprecated alias: `CAC_DASHBOARD_TOKEN`) | unset |
| `CAC_DASHBOARD_PORT` | `http.port` | dashboard/MCP HTTP port | `8734` |
| `CAC_DASHBOARD_HOST` | `http.host` | bind address; `0.0.0.0` on Fly, loopback otherwise | loopback |
| `CAC_MCP_PASSWORD` | `http.mcpPassword` | Legacy MCP endpoint bearer (owner break-glass); per-user tokens also present on `/mcp` (deprecated alias: `CAC_MCP_TOKEN`) | unset |
| `CAC_ASSERTION_SECRET` | `http.assertionSecret` | HMAC secret verifying gateway tenant assertions (ENC-1031) on `/mcp` (secret); matches the gateway's secret of the same name. Unset = gateway path unconfigured, presented assertions fail closed | unset |
| `CAC_ASSERTION_SECRET_PREVIOUS` | `http.assertionSecretPrevious` | Previous assertion HMAC secret, verify-only during rotation (secret) | unset |
| `CAC_ASSERTION_KID` | `http.assertionKid` | Key id of the current assertion secret; matches the gateway's `CAC_ASSERTION_KID` | `k1` |
| `CAC_ASSERTION_KID_PREVIOUS` | `http.assertionKidPrevious` | Key id of the previous assertion secret | `k0` |
| `CAC_BREAKGLASS_BEARER_MODE` | `http.breakglassBearerMode` | Break-glass bearer mode on `/mcp` (ENC-1044): `allow` keeps the legacy bearer as the owner break-glass path; `retire` makes the bearer a gateway-assertion transport only, and a bearer call with no assertion is refused. Flip to `retire` only after the dashboard admin sign-in and the gateway-assertion MCP cutover are both verified | `allow` |
| `CAC_FIREBASE_PROJECT_ID` | `firebase.projectId` | Firebase project id: expected ID-token audience and issuer | `enclave-497101` |
| `CAC_GOOGLE_OIDC_CLIENT_ID` | `googleOidc.clientId` | OAuth 2.0 web client id for server-side Google sign-in (ENC-1045); a public identifier. The sign-in flow is enabled only when the id and the secret are both set | unset |
| `CAC_GOOGLE_OIDC_CLIENT_SECRET` | `googleOidc.clientSecret` | OAuth client secret for the code exchange (secret); production carries it in Fly secrets only | unset |
| `CAC_GOOGLE_OIDC_REDIRECT_URI` | `googleOidc.redirectUri` | Redirect URI registered on the OAuth client; the daemon's callback route | `https://cac.enclave-app.com/auth/google/callback` |
| `CAC_ENTITLEMENT_URL` | `entitlement.url` | Enclave entitlement endpoint (POST `{uid, tenantId}`); unset keeps tenant spend closed | unset |
| `CAC_ENTITLEMENT_TOKEN` | `entitlement.token` | Bearer token for the entitlement endpoint (secret) | unset |
| `CAC_ENTITLEMENT_OVERRIDE_UIDS` | `entitlement.overrideUids` | Comma-separated uids that are always entitled | unset |
| `CAC_ENTITLEMENT_TIMEOUT_MS` | `entitlement.timeoutMs` | Entitlement request timeout (ms) | `2000` |
| `CAC_ENTITLEMENT_CACHE_TTL_MS` | `entitlement.cacheTtlMs` | Entitlement answer cache TTL (ms) | `60000` |
| `CAC_WAKE_WEBHOOK_URL` | `wake.webhookUrl` | URL to POST new wake records to as JSON | unset |
| `CAC_WAKE_WEBHOOK_SECRET` | `wake.webhookSecret` | HMAC-SHA256 secret for `X-CAC-Signature` webhook header | unset |
| `CAC_WAKE_WEBHOOK_TIMEOUT_MS` | `wake.webhookTimeoutMs` | wake webhook request timeout (ms) | `5000` |
| `CAC_VAULT_*` | — | operator vault secret values (any name with this prefix); the daemon lists names, the dashboard binds names to environments, sessions pull scoped values | unset |
| `CAC_GCP_SECRET_MANAGER_PROJECT_ID` | `gcp.secretManagerProjectId` | GCP project holding tenant vault ciphertext; defaults to the Firebase project | Firebase project |
| `CAC_GCP_SERVICE_ACCOUNT_EMAIL` | `gcp.serviceAccountEmail` | Secret Manager service account email; defaults to the SA JSON `client_email` | unset |
| `CAC_GCP_SERVICE_ACCOUNT_KEY_JSON` | `gcp.serviceAccountKeyJson` | Secret Manager service account JSON (secret); loadable from a Fly secret | unset |
| `CAC_GCP_SERVICE_ACCOUNT_KEY_FILE` | `gcp.serviceAccountKeyFile` | path to a service account JSON (or PEM) file | unset |
| `CAC_GCP_SERVICE_ACCOUNT_PRIVATE_KEY_PEM` | — | Secret Manager service account private key PEM (secret) | unset |
| `CAC_OTLP_ENDPOINT` | `telemetry.endpoint` | Grafana Cloud OTLP base URL (ENC-1035); the daemon appends `/v1/metrics` and `/v1/logs`. Unset = telemetry export off; every metric and log call becomes a no-op | unset |
| `CAC_OTLP_USERNAME` | `telemetry.username` | OTLP basic-auth username (Grafana Cloud instance ID) | unset |
| `CAC_OTLP_PASSWORD` | `telemetry.password` | OTLP basic-auth password (Grafana Cloud API token) (secret) | unset |
| `CAC_OTLP_EXPORT_INTERVAL_MS` | `telemetry.exportIntervalMs` | Telemetry flush interval (ms) | `30000` |
| `CAC_GITHUB_APP_ID` | `github.appId` | GitHub App id for vault token minting | unset |
| `CAC_GITHUB_OAUTH_CLIENT_ID` | `github.oauthClientId` | GitHub App OAuth client id for the tenant connect flow (ENC-1023); a public identifier | unset |
| `CAC_GITHUB_OAUTH_CLIENT_SECRET` | `github.oauthClientSecret` | GitHub App OAuth client secret for the code exchange (secret); production carries it in Fly secrets only | unset |
| `CAC_GITHUB_OAUTH_STATE_SECRET` | `github.oauthStateSecret` | HMAC secret signing connect state (secret); Fly secrets only in production | unset |
| `CAC_GITHUB_WEBHOOK_SECRET` | `github.webhookSecret` | HMAC secret verifying `POST /auth/github/webhook` deliveries (secret); Fly secrets only in production. Unset fails the route closed (503) | unset |
| `CAC_GITHUB_OAUTH_CALLBACK_ORIGIN` | `github.oauthCallbackOrigin` | Public origin for the fixed `/auth/github/callback` route (ENC-1025 swaps the host) | `https://cac.enclave-app.com` |
| `CAC_GITHUB_APP_INSTALLATION_ID` | `github.installationId` | GitHub App installation id for vault token minting (operator tenant only; tenants register their own via `POST /api/account/github-installation`) | unset |
| `CAC_GITHUB_API_URL` | `github.apiUrl` | GitHub API base URL (tests) | `https://api.github.com` |
| `CAC_GITHUB_ENV_REPOS` | `github.environmentRepos` | JSON object mapping environment or project names to `owner/repo` slugs for minted tokens | `{}` |
| `CAC_USAGE_LEDGER_URL` | `usageLedger.url` | ENC-811 shared-pool ledger endpoint (Enclave `usageLedgerApi`); the gate wires only when this, `CAC_USAGE_LEDGER_CALLER_EMAIL`, and the ledger caller key (`CAC_USAGE_LEDGER_CALLER_PRIVATE_KEY_PEM`) all resolve. Session, setup, and publish-verify creation reserve before provider spend and deny on any ledger failure. With the gate unwired, tenant and dashboard-operator spend deny (fail closed); owner break-glass still proceeds | unset |
| `CAC_USAGE_LEDGER_CALLER_PRIVATE_KEY_PEM` | `usageLedger.callerPrivateKeyPem` | private key for the ledger caller service account (secret); a dedicated credential for the ledger surface only | unset |
| — | `usageLedger.maxLivePerTenant` | per-tenant live-session cap enforced by the ledger gate (ENC-811) | `3` |
| — | `usageLedger.maxLifetimeMs` | lifetime cap per session hold; the reaper-interval sweeper settles holds past it | `14400000` (4h) |
| — | `usageLedger.estimatedLifetimeMs` | session lifetime estimate used to size each reserve | `3600000` (60min) |
| — | `usageLedger.timeoutMs` | ledger request timeout in ms; a timeout denies the create (fail closed) | `5000` |
| `CAC_USAGE_LEDGER_CALLER_EMAIL` | `usageLedger.callerEmail` | service-account email that mints the OIDC ID token for the ledger call; the caller service account has its own key (`CAC_USAGE_LEDGER_CALLER_PRIVATE_KEY_PEM`) | unset |
| `CAC_RATE_CARD_JSON` | `metering` | whole metering rate card as JSON: `{"version": "...", "currency": "USD", "perMinuteMicros": {"sprites": 123}}` (integer micro-USD per minute, >= 0); replaces the `cac.json` `metering` section when set | zero-price default card (`v0-unmetered`) |
| `CAC_TENANT_EVENT_BUDGET_BYTES` | `storage.tenantEventBudgetBytes` | per-tenant stored event payload byte budget (integer >= 1); new events past the budget throw and dead-letter (redeliveries of stored events still ack as duplicates; `session.archived`/`session.unarchived` always pass and still count). Ships off: set a value only after reading the `storage` block on `GET /api/system` | unset (unlimited) |
| `CAC_MAX_EVENT_BYTES` | `storage.maxEventBytes` | per-event payload byte cap (integer >= 1); larger payloads dead-letter (stored-event redeliveries still ack) | unset (no cap) |
| `CAC_DASHBOARD_URL` | — | `cac-hook` / `cac-doctor`: dashboard base URL | `http://127.0.0.1:8734` |
| `CAC_HOOK_INTERVAL_S` | — | `cac-hook`: long-poll interval, seconds | `60` |

Sprite orphan reconciler (ENC-809): when a Sprites token is configured,
the daemon periodically lists session sprites and reaps any sprite it
does not hold live (in-memory live sessions plus active publishes)
after observing it for the grace period; each reap is logged to stderr.
Grace is daemon-observed from first sighting, so a fresh boot reaps
nothing for at least the grace period. This assumes a single daemon
owns the data dir and the Sprites org scope. New sprites carry a new
name shape (`cac-<readable>-<tenant-hash>-<unique>`); existing sprites
keep their names and stay protected while live.

Usage metering (ENC-810): every settled session, setup session, and
publish-verification VM writes one metering record priced under a
versioned rate card (`cac.json` `metering` section:
`{rateCardVersion, currency, providers: {<provider>: <micro-USD per minute>}}`,
or the whole-card `CAC_RATE_CARD_JSON` env override above; prices print
unmasked in `--print-config`). `GET /api/usage` sums the caller's own
tenant records for a period (default: current UTC month). Warning: with
no rate card configured, the default card prices every provider at zero,
so usage shows real minutes at cost 0. That means unconfigured prices,
not free compute: set real per-provider prices before reading any cost
figure as money spent.

Note: the HTTP listener (dashboard + `/mcp`) exists only when
`CAC_DASHBOARD_PASSWORD` (`http.dashboardPassword`) is set. On `/mcp`,
per-user tokens minted in the dashboard present always, and
`CAC_MCP_PASSWORD` (`http.mcpPassword`) adds the legacy owner
break-glass bearer. When both
the new `*_PASSWORD` var and its deprecated `*_TOKEN` alias are set, the
new name wins; using only the deprecated name logs a one-line deprecation
warning.

### Firebase tenant auth and the entitlement contract

The dashboard accepts Firebase ID tokens from the configured project
(`CAC_FIREBASE_PROJECT_ID`, default `enclave-497101`). `POST
/api/auth/firebase` with JSON `{"idToken": "..."}` exchanges a verified
token for the same HttpOnly cookie session the password login sets,
bound to a tenant principal whose tenant id is the verified uid
(`sub`). A JWT-shaped `Authorization: Bearer` value on dashboard API
routes resolves the same tenant principal. Verified claims carrying
the admin custom claim (`admin: true`) resolve the dashboard operator
principal instead (ENC-1044). The login page offers both paths: "Sign
in with Google" is a plain link into the daemon's server-side OIDC
flow (ENC-1045: `GET /auth/google/start` and `GET
/auth/google/callback`, authorization code with PKCE, in
`src/google-oidc.ts`), which verifies the Google ID token, exchanges
it for a Firebase ID token through Identity Toolkit, and binds the
same cookie session the exchange route binds; the dashboard
password form remains as the fallback. The login page loads no
Firebase SDK and no Google script. The operator views (the Admin section,
`GET /api/system`) serve that principal, tenant principals receive
the 404 answer an unknown route receives on those surfaces, and the
operator principal lives on the dashboard surface only, so it never
presents on `/mcp`. Verification has zero
runtime dependencies: RS256 signatures check against Google's
securetoken JWKS with `node:crypto`, expiry is strict, and rejections
carry a machine-readable reason only, never token material.

Tenant spend runs through an entitlement gate at `session.create` and
at environment setup start (`env.setup_start`).
The daemon calls the Enclave functions endpoint (built on the Enclave
side, not in this repo):

- Request: `POST {CAC_ENTITLEMENT_URL}` with JSON `{"uid": "...",
  "tenantId": "..."}` and, when `CAC_ENTITLEMENT_TOKEN` is set, an
  `Authorization: Bearer` header.
- `200 {"entitled": true}` means entitled. `200 {"entitled": false}`
  and `404` mean not entitled. Any other status, a timeout, a network
  error, or a malformed body means unavailable.

Gate rules: an entitled answer, a cached entitled answer, or a uid in
`CAC_ENTITLEMENT_OVERRIDE_UIDS` lets the session start. Definitive
answers cache for `CAC_ENTITLEMENT_CACHE_TTL_MS`; unavailable is never
cached, so it denies now and retries on the next call. With no
`CAC_ENTITLEMENT_URL` set, tenant principals deny at both gated calls
(fail closed): tenant spend stays closed until the Enclave endpoint
ships and the URL is configured.

Owner break-glass principals (dashboard password or legacy token, MCP
bearer, and the stdio local transport) bypass the spend gate by
design and are unaffected. The operator funds break-glass compute
personally, so the gate does not apply to it. Credential domains stay
separate throughout: Firebase tokens are not accepted on `/api/wake`
(wake token only), the vault endpoints (session credentials only), or
`/mcp` (per-user `cac_mcp_` tokens resolve their owning tenant there; a Firebase ID token itself stays dashboard-only).

### Per-user MCP tokens

Each tenant mints its own MCP tokens in the dashboard Tokens page.
Minting asks for a label and returns the plaintext token one time, plus
the MCP endpoint URL and a ready harness config snippet:

```json
{
  "mcpServers": {
    "cac": {
      "url": "https://<your-app-name>.fly.dev/mcp",
      "headers": { "Authorization": "Bearer cac_mcp_..." }
    }
  }
}
```

The store keeps only the SHA-256 digest of each token. Presenting a
token as the `Authorization: Bearer` value on `/mcp` resolves the
token owner's tenant principal, and the daemon stamps the token's
last-used time. Revoking a token from the Tokens page starts the 401
answer on the very next MCP request, with the same body an unknown
token receives. Rotation is mint a fresh token, point the harness at
it, then revoke the previous token.

`CAC_MCP_PASSWORD` stays the owner break-glass credential on `/mcp`:
that bearer resolves the owner tenant exactly as before, and per-user
tokens resolve their owning tenant. A Firebase ID token stays a
dashboard credential and presents on dashboard routes only.
`CAC_BREAKGLASS_BEARER_MODE=retire` (ENC-1044) retires that direct
path: the bearer then transports gateway tenant assertions only, and
a bearer call with no assertion header is refused before any tool
runs. The mode defaults to `allow`, so the direct path stays live
until the operator flips it after the dashboard admin sign-in and the
gateway-assertion MCP cutover are both verified working.

### Per-request tenant scoping

Every daemon operation now runs under the acting principal. The tenant
for a request comes from the authenticated principal (a verified
Firebase token on the dashboard, a legacy credential binding the owner
break-glass principal, the stdio transport default), never from daemon
config and never from request or tool arguments.

- Sessions, environments, events, notes, todos, wake records, vault
  credentials, and the dead-letter list resolve inside the principal's
  tenant. Asking for another tenant's session or environment returns
  the same not-found answer as an id that does not exist.
- Live sessions, in-flight publishes, and event-ordering chains are
  keyed by tenant plus id, so same-named work under two tenants never
  collides. Wake evaluation runs one engine per tenant, created on the
  tenant's first event. Dashboard live streams deliver only the
  requesting tenant's events.
- The boot sweep covers the owner tenant plus every tenant found in
  the store, reaping each tenant's verification VMs under its own name
  prefix.
- The wake feed keeps its own credential: the wake token acts as the
  owner break-glass principal and lists owner wakes only. Tenant wake
  isolation holds at the daemon layer for later surfaces.

Still global by design: the GitHub environment-to-repository bindings
(`CAC_GITHUB_ENV_REPOS`, read only for the operator tenant's sessions
and environments; non-operator tenants mint under their own
registered installation and project slug, ENC-808), the wake
webhook URL and secret, provider credentials, and the entitlement
endpoint configuration. Per-user MCP tokens carry their owning tenant (see "Per-user MCP tokens" above).

### Operator and tenant dashboard views

The dashboard splits into an operator view and a tenant view, keyed by
the acting principal:

- `GET /api/account` returns the acting identity as
  `{"tenantId": "...", "kind": "tenant" | "operator", "entitlement": ...}`.
  Tenant principals carry the entitlement gate verdict (`entitled`,
  `not-entitled`, or `unavailable`); owner break-glass principals carry
  `kind: "operator"` with `entitlement: "operator"`. The route reads
  identity and gate state only. It starts no session and records no
  spend.
- `GET /api/system` belongs to the operator view. Owner break-glass
  principals receive the full payload (version, broker, uptime, live
  stream count, providers, sprite quota (`sprites_quota` with limit,
  in_use, checkpoint_in_use, and holders labeled session or
  checkpoint), wake webhook status (`webhook.configured`),
  storage numbers (including `tenant_event_budget_bytes`), tenant
  counts, wakes, and dead letters).
  Tenant principals receive `404 {"error": "not found"}`, the same
  answer an unknown API route receives.
- Tenant view: Sessions, Environments, Tokens, and Account entries fill
  the header and the mobile bar, and a visit to `/system` or a System
  subpage shows the Account page. The Account page shows tenant id, account type, and
  entitlement state in plain words, with a link to the Tokens page.
  Usage reporting is `GET /api/usage` (below).
- Operator view: the System section splits into Overview (`/system`:
  overview cards, sprite quota, compute providers, dead-letter queue),
  Hooks (`/system/hooks`), and Storage (`/system/storage`: per-tenant
  event log sizes, database and file sizes, volume free space, and the
  tenant event budget), plus an Account nav entry showing the operator
  account.
- Admin section (`/admin`, operator principals only): tenant principals
  receive the same `404 {"error": "not found"}` answer as an unknown
  route, for the page and for every admin API path. The APIs are
  `GET /api/admin/tenants` (per-tenant event counts and payload bytes,
  trailing-30-day usage totals, the rate card version, the current
  tenant event budget, and the rate card), `GET /api/admin/rate-card`
  (version, currency, and per-provider micros per hour),
  `GET /api/admin/vault-status` (whether Secret Manager is configured
  and its project id),
  `GET /api/admin/reconciler` (last run, reaped count, inflight and
  candidate counts, and recent sprite reaps), and
  `POST /api/admin/budget` with `{"bytes": <positive integer> | null}` to
  set or clear the per-tenant event budget. A budget set through the API
  applies immediately and stays in memory until restart; cac.json and
  the environment remain the boot source. The change is audit-logged to
  the daemon stderr as an `[cac] admin audit:` line.

The wake feed keeps its own credential domain in both views. The wake
token still opens only the wake routes and acts as the owner break-glass
principal there.

### Entitlement fail-closed audit

The launch-gate spend-path proof lives in
[`docs/fail-closed-audit.md`](docs/fail-closed-audit.md).

### Management API contract for app clients

The Enclave Android app and the Omni desktop app consume a fixed
subset of the dashboard `/api/*` routes. The contract is
[`docs/management-api.md`](docs/management-api.md): version 1,
authenticated with a Firebase ID token Bearer credential, scoped to
the caller's tenant. It covers account (`GET /api/account`, which
carries `managementApiVersion: 1`), sessions, environments, MCP
tokens, and the SSE event stream, plus error shapes and the v1
pagination rule (complete lists, no cursor parameters). Canonical
example responses live in `docs/management-api.examples.json`, and
`test/management-contract.test.ts` fails on any drift between the
live server, the doc, and the fixture. Usage reporting at
`/api/usage` (ENC-810, additive in v1) answers the caller's own
tenant usage only.

### Re-keying the tenant id (one-shot)

`cac-rekey-tenant` rewrites every `tenant_id` in the local database
files from one tenant name to another (`events.db`, and the local
`broker.db` when present), rewrites the tenant segment in stored session
paths, and renames `workspaces/tenants/<old>` when present. It exists to
move the production tenant from its legacy name (`sean`) to the owner's
Firebase uid (ENC-802). Run it before deploying a config whose
`CAC_TENANT_ID` names the uid:

1. When the broker is Cloudflare Queues, drain the Cloudflare queues and
   verify backlog 0 before stopping the daemon. In-flight messages for
   the old tenant otherwise dead-letter, because the tool only rewrites
   the local database files.
2. Stop the daemon.
3. Take a backup after the daemon has stopped. Back up `events.db` (for
   example with `VACUUM INTO` a timestamped copy), the local `broker.db`
   when present, and the whole `workspaces` tree.
4. Dry-run, check the printed counts, then run it for real:

```bash
node dist/src/rekey-tenant-cli.js --data-dir <dir> --from sean --to <uid> --dry-run
node dist/src/rekey-tenant-cli.js --data-dir <dir> --from sean --to <uid>
```

The tool refuses when source and target are the same, when the target
tenant already has rows, when the source tenant has no rows, when
`workspaces/tenants/<new>` already exists, or when a database schema
does not carry exactly the expected tenant tables. A dry run opens the
databases read-only and moves no rows, although SQLite sidecar files may
appear. If a real run commits the databases but fails to rename the
workspace directory, re-running the tool resumes and completes the
rename.

### Event store size and backup

The append-only event log is the record, and it only grows. Watch it
through the `storage` block on `GET /api/system` (operator principals
only; tenant principals get the usual 404 there): per-tenant event
counts and payload bytes, the `events.db` page size and freelist, the
`events.db` and `-wal` file sizes, and free bytes on the data dir
volume (which also holds workspaces and, in local broker mode,
`broker.db`). Payload bytes understate on-disk bytes (row, index, and
WAL overhead), so size any budget from the file and database numbers,
not the payload sum alone.

The growth budgets ship off (unset means unlimited). Set
`CAC_TENANT_EVENT_BUDGET_BYTES` (or `storage.tenantEventBudgetBytes`
in cac.json) to a per-tenant payload-byte ceiling after reading the
current numbers above; an event that would cross the ceiling throws
at append time and dead-letters through the broker instead of
persisting, a redelivery of an already-stored event still acks as a
duplicate, and `session.archived` / `session.unarchived` always pass
(and still count) so an over-budget tenant can always archive from
the dashboard. `CAC_MAX_EVENT_BYTES` caps a single payload the same
way. The operator tenant runs under the same budget when one is set.

Backups are manual, with the daemon stopped:

1. Read the `storage` block on `GET /api/system` and note the sizes.
2. Stop the daemon.
3. Copy `events.db` with SQLite's online backup into a timestamped
   file, for example `VACUUM INTO 'events-backup-YYYYMMDD-HHMM.db'`
   against `events.db`; in local broker mode, do the same for
   `broker.db`. On Fly, a volume snapshot (`fly volumes snapshots
   create`) covers the whole data volume in one step.
4. Restore by replacing `events.db` (and `broker.db` in local mode)
   with the backup copy while the daemon stays stopped, then start
   the daemon. A stale `-wal` / `-shm` pair beside a replaced
   `events.db` must go with the old file, never across.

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

Dashboard routes: `GET /`, `GET /sessions/<id>`, `GET /environments`,
`GET /environments/<name>`, `GET /admin` (operator UI), and `GET /system` (UI), `GET /api/sessions`,
`GET /api/sessions/<id>`, `GET /api/sessions/<id>/events`,
`GET /api/sessions/<id>/pull-requests`,
`GET /api/sessions/<id>/pull-requests/<number>`,
`GET /api/environments`, `GET /api/environments/<name>`,
`GET /api/system` (overview, providers, wakes, DLQ),
`GET /api/admin/tenants|rate-card|vault-status|reconciler` and
`POST /api/admin/budget` (operator admin surface), `GET /api/events` (SSE),
`GET /api/vault/secrets` (vault secret names),
management writes `POST /api/sessions/<id>/notes|stop|archive|unarchive`,
`POST /api/sessions/<id>/pull-requests/<number>/merge`,
`POST /api/environments/<name>/approve|reject|publish|archive|unarchive`, and
`POST /api/environments/<name>/vault-secrets/bind|unbind` (vault scoping),
the machine-only hook feed `GET /api/wake`, `POST /api/wake/<id>/delivered`,
and the vault machine endpoints `POST /api/vault/exchange`,
`POST /api/vault/pull`. Every other write returns 405.

Vault: daemon environment variables named `CAC_VAULT_*` are vault
secrets. Fly holds the values (`fly secrets set`); the dashboard holds
names and environment bindings as `env.secret_bound` /
`env.secret_unbound` events. At `session.create` the daemon writes a
one-time bootstrap token through the provider file channel to a tmpfs
path inside the guest (`/dev/shm/.cac-vault-<session-id>`, mode 0400);
the session exchanges it once at `POST /api/vault/exchange` for a
session credential, the daemon shreds the file, and pulls at
`POST /api/vault/pull` with the credential as a Bearer value return
the secrets bound to the session's environment. The GitHub App key
(`CAC_VAULT_GITHUB_APP_KEY`) takes a dedicated path: the daemon mints
a repository-scoped installation token (contents + pull-requests, one
hour) with the GitHub API and returns the token; the key itself stays
on the daemon. Bootstrap tokens and credentials are stored as SHA-256
digests; vault requests and responses stay out of every log.

Tenant vault (ENC-807): a tenant's full secret values are encrypted
client-side with the user's vault key (the Enclave AES-256-GCM format)
and uploaded as opaque ciphertext to `POST
/api/vault/secrets/:name/ciphertext`; GCP Secret Manager stores the
ciphertext only and never sees plaintext or keys. The tenant unlocks
with `POST /api/vault/unlock` (the 32-byte key stays in daemon memory
for 15 minutes), binds names to their own environments, and sessions
pull decrypted values at pull time only. This path activates only
when the `gcp` config above is fully set (project, service account
email, and key material); unconfigured it stays exactly as before.
GitHub App minting is per-tenant (ENC-808): a tenant registers their
own installation once with `POST /api/account/github-installation`
(the daemon verifies it exists for the configured App and stores the
account login and id), binds `CAC_VAULT_GITHUB_APP_KEY` (the name
binds only with a registration and needs no Secret Manager entry and
no unlock), and sessions mint under that installation and their
project slug at pull. The operator installation stays config-only
(`CAC_GITHUB_APP_INSTALLATION_ID`). V1 registration verifies the
installation exists for this App; the strong setup-redirect
ownership proof is a named follow-up.

## Vault secrets and GitHub access: setting up a new repository

The vault exists so a session can work in a private repository without
any credential living inside the guest. The model, briefly:

- **Fly is the only secret store.** Values are set with
  `fly secrets set` on the daemon app and reach the daemon as
  environment variables. Any variable named `CAC_VAULT_*` is
  vault-eligible; the daemon's own working credentials (the Sprites
  token, the dashboard and MCP passwords) live outside the prefix and
  can never be scoped into a session.
- **The dashboard manages scoping, never values.** It lists vault
  secret *names* and records which names are bound to which
  environment (`env.secret_bound` / `env.secret_unbound` events). It
  never sees or stores a value.
- **Sessions pull at runtime.** A session exchanges a one-time
  bootstrap token for a session credential, then pulls the values
  bound to its environment. Ordinary secrets come back as values. The
  GitHub App key is special: the daemon uses it to mint a
  repository-scoped installation token (contents + pull-requests
  write, one-hour life) and returns only the token. The key itself
  never enters a sprite.

### One-time GitHub App setup

Done once for the daemon; every repository after the first reuses it.

1. **Create the app.** In the GitHub organization (or account) that
   owns the repositories: Settings → Developer settings → GitHub Apps
   → New GitHub App. Repository permissions: **Contents: Read and
   write**, **Pull requests: Read and write**, **Metadata: Read-only**
   (mandatory). **Checks: Read-only** and **Commit statuses:
   Read-only** let the session pull-request viewer fill per-check
   status; without those two grants the viewer still opens and
   reports checks as unavailable. The webhook can stay disabled; CAC
   never receives one.
   Under "Where can this GitHub App be installed?", restrict it to the
   owning account. Note the **App ID** from the app's settings page.
2. **Generate the private key.** On the same settings page, generate a
   private key and download the `.pem`. GitHub offers the download
   exactly once — treat the file as the secret it is and delete local
   copies once step 3 is done.
3. **Install the app on the first repository.** App settings →
   Install App → select the account → "Only select repositories" →
   pick the repository. Note the **installation ID** (the number in
   the installation settings URL).
4. **Set the daemon's secrets:**

   ```bash
   fly secrets set \
     CAC_VAULT_GITHUB_APP_KEY="$(cat cac-worker.private-key.pem)" \
     CAC_GITHUB_APP_ID=<app-id> \
     CAC_GITHUB_APP_INSTALLATION_ID=<installation-id> \
     CAC_GITHUB_ENV_REPOS='{"<environment>": "<owner>/<repo>"}' \
     -a <your-daemon-app>
   ```

   `CAC_GITHUB_ENV_REPOS` maps an environment (or project) name to the
   repository its sessions may receive tokens for. Setting secrets
   restarts the daemon.
5. **Bind the key to the environment.** In the dashboard, open the
   environment and bind `CAC_VAULT_GITHUB_APP_KEY` from its vault
   secrets list. Binding a name the daemon does not actually hold is
   rejected, so a missing entry means step 4 did not land.

### Adding another repository later

No new secrets, no new key, no deploy keys:

1. Install the same app on the new repository (app settings →
   Install App → add it to the selected repositories).
2. Add the mapping to `CAC_GITHUB_ENV_REPOS` with `fly secrets set`,
   e.g. `'{"stratum": "shippopotamuslabs/stratum", "docs": "shippopotamuslabs/docs"}'`
   (set the full JSON object; it replaces the previous value).
3. Bind `CAC_VAULT_GITHUB_APP_KEY` to the new repository's environment
   in the dashboard.

That is the whole procedure. Sessions created under that environment
can mint tokens for the new repository immediately.

### How a session uses it

1. At `session.create`, the daemon writes a one-time bootstrap token
   through the provider's file channel to a tmpfs path inside the
   guest, `/dev/shm/.cac-vault-<session-id>` (mode 0400) — never as
   part of an exec command. The token lives for ten minutes and is
   stored daemon-side only as a SHA-256 digest.
2. The guest reads the file and exchanges it once at
   `POST /api/vault/exchange` for a session credential; the daemon
   then shreds the guest file. A second exchange with the same token
   fails.
3. The guest pulls at `POST /api/vault/pull` with the credential in
   the `Authorization: Bearer` header. The response carries the
   environment's bound values plus, for the GitHub key, a
   `github_installation_token` (the token, its expiry, and the
   repository it is scoped to).
4. The guest uses the minted token as an HTTPS password with the
   conventional username, entirely in memory:

   ```bash
   git clone https://x-access-token:<token>@github.com/<owner>/<repo>.git
   ```

   The token expires after one hour; pull again for a fresh one.

Security invariants the flow relies on:

- The app key never leaves the daemon; guests only ever hold
  repository-scoped tokens with a one-hour life.
- Vault tokens and secret values never appear in exec command strings
  or the event log. Keep them out of anything a session writes to
  disk or prints: exec traffic and tool output are recorded.
- Guests need no deploy keys, no stored git credentials, and no SSH
  keys for GitHub — a fresh guest with nothing but the bootstrap file
  can clone, push a branch, and open a pull request.
- Unbinding a secret takes effect on the next pull, and a session's
  credential is revoked when the session stops.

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

- **48 KB setup script cap (128 KB queue messages).** Cloudflare Queues
  caps message size at 128 KB; setup scripts are capped at 48 KB raw
  UTF-8 and checked against worst-case JSON escaping so `env.*` events
  never exceed the broker limit. Other huge payloads (e.g. giant exec
  outputs) still fail loudly at publish instead of being truncated or
  dropped.
- **The outbox retry buffer is in memory** (flushed at every tool-call
  boundary). A hard kill mid-call can lose the in-flight event.
- **The in-session agent runs daemon-side** and drives the remote VM
  through its exec API; it does not yet live inside the VM.
- **Static bearer auth** on both HTTP surfaces (dashboard, MCP), with
  separate passwords per surface. No OAuth, no per-user accounts.
- **Single tenant**, despite the schema carrying `tenant_id`.

## Development

```bash
npm run build         # tsc -> dist/
npm test              # build + node --test (44 tests)
npm start             # node dist/src/index.js
npm run config:print  # effective merged config with secrets masked
npm run setup         # cac-setup CLI (Cloudflare Queues + fly.toml.template)
npm run doctor        # cac-doctor CLI (read-only health checks)
npm run hook          # cac-hook CLI (wake feed poller)
npm run rekey-tenant  # cac-rekey-tenant CLI (one-shot tenant_id re-key)
```

Layout: `src/daemon.ts` is the control plane; `src/config.ts` and
`src/env.ts` load configuration and deprecation-aliased env vars;
`src/store.ts` the event store and fold; `src/broker.ts` /
`src/cf-broker.ts` the local and Cloudflare brokers behind one async
contract; `src/pump.ts` the consumer; `src/outbox.ts` the agent-side
publisher; `src/agent.ts` the in-session agent; `src/providers/` the
compute providers (`local`, `sprites`, `fly-machines`); `src/mcp.ts` +
`src/mcp-http.ts` the MCP transports; `src/dashboard.ts` and
`src/auth-throttle.ts` the HTTP dashboard and auth throttling;
`src/wake.ts` the wake engine + webhook dispatcher; `src/setup.ts` /
`src/setup-cli.ts` the `cac setup` command; `src/doctor.ts` /
`src/doctor-cli.ts` the `cac doctor` command; `src/hook-cli.ts` the
`cac-hook` CLI. `fly.toml.template` and
`.github/workflows/publish-image.yml` support container-image deploys;
`DEPLOY.md` is the author's deploy runbook for the reference deployment.
