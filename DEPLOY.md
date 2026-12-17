# Deploying the daemon to its Fly Machine

One-time setup, run from Sean's laptop. Everything else (code, config) is
already in this bundle. Tensor cannot run these steps: Fly deployment
needs flyctl with the account token, and Muse's access to that token is
vault-mediated by design.

Bundle contents: Dockerfile, docker-entrypoint.sh, fly.toml, DEPLOY.md,
package.json, and dist/ (without dist/test). The entrypoint must ship
with the Dockerfile — the image will not build without it.

## 0. Install flyctl and sign in

```sh
curl -L https://fly.io/install.sh | sh
fly auth login
```

The installer prints a PATH line to add to your shell profile if `fly`
is not found afterward (usually `export PATH="$HOME/.fly/bin:$PATH"`).

## 1. Create the app and its volume

From this bundle's directory:

```sh
fly apps create browntown-cac-daemon
fly volumes create cac_data --size 1 --region iad -a browntown-cac-daemon
```

If the app name is taken, pick another, change `app =` in fly.toml to
match, and use that name in every `-a` below.

## 2. Set the secrets (write-only — no read ever returns them)

```sh
fly secrets set \
  CAC_DASHBOARD_TOKEN=<the dashboard token Tensor gave you> \
  SPRITES_TOKEN=<the dedicated cac-daemon Sprites token> \
  -a browntown-cac-daemon
```

Use the dedicated Sprites token created for the daemon (the one named
cac-daemon at sprites.dev/account), not the token Muse's connector uses.

## 3. Deploy

From a prebuilt GHCR image (recommended — no local build or tarball upload):

```sh
fly deploy --image ghcr.io/shippopotamuslabs/cloud-agent-compute:<tag> -a browntown-cac-daemon
```

> **One-time GHCR setup:** After the first `v*` tag push publishes the image,
> a `shippopotamuslabs` org admin must flip the `cloud-agent-compute` package
> visibility from Private to **Public** in GitHub's package settings so Fly.io
> can pull it without registry credentials (the Actions workflow cannot change
> package visibility itself).

Or, to build directly from a local checkout:

```sh
fly deploy -a browntown-cac-daemon
```

## 4. Verify

```sh
fly logs -a browntown-cac-daemon
```

Look for two lines:

- `[cac] provider sprites: available`
- `[cac] dashboard: http://0.0.0.0:8734/ (token auth, read-only)`

The canonical production hostname is `cac.enclave-app.com` (Fly app
`browntown-cac-daemon`). One-time account-side setup, before opening
the dashboard: `flyctl certs create cac.enclave-app.com -a
browntown-cac-daemon` and a DNS CNAME `cac` to
`browntown-cac-daemon.fly.dev`.

Then open the dashboard (same token as before, now at its permanent
address):

https://cac.enclave-app.com/?token=<the dashboard token>

The fly.dev hostname keeps working during the transition, and
`fly deploy` is unchanged. Clients (MCP connector, Enclave app
setting, cac-hook `CAC_DASHBOARD_URL`) repoint to the new name.

## Later updates

Production deploys itself. The Deploy to Fly workflow
(`.github/workflows/deploy.yml`) runs on every push to main: the full
build and test suite runs first, and only a green run builds the
container image, publishes it to GHCR under the commit SHA, and runs
`fly deploy --image` for that exact image against
`browntown-cac-daemon`. A red run never reaches production. The same
workflow can be run by hand from the Actions tab (workflow_dispatch);
running it from an older commit's ref is the rollback path.

One-time CD setup (owner, from a laptop with flyctl signed in):

```sh
fly tokens create deploy -a browntown-cac-daemon -x 8760h
```

Copy the whole token, including the `FlyV1 ` prefix, into a GitHub
secret named `FLY_API_TOKEN` on the `production` environment (repo
Settings, Environments, production, Environment secrets). The token is
scoped to this one app. Rotate it before it expires and revoke it from
the Fly dashboard if it ever leaks. Without this secret the deploy job
fails with a message naming the missing setup, and production stays on
the previous release.

The GHCR `cloud-agent-compute` package must be Public before the first
automated deploy, the same one-time flip as section 3: Fly's hosts pull
the image independently of the GitHub runner's registry login, so a
private package fails the deploy at the pull step.

The manual `fly deploy` commands in section 3 stay valid as a fallback
when GitHub Actions is unavailable.

App secrets rotate with `fly secrets set` (takes effect on the next deploy or
machine restart) and revoke instantly at sprites.dev/account for the
Sprites token.

## Retiring the scaffolding Sprite

Once this Machine is verified, the `cac-daemon` Sprite from step 1 is
dead scaffolding — Tensor deletes it and its `daemon` service.

## Step 4: Cloudflare Queues broker

The daemon's event bus can run through Cloudflare Queues instead of the
local SQLite broker. Non-secret config lives in fly.toml [env]:

- `CAC_BROKER=cloudflare`
- `CAC_CF_ACCOUNT_ID` — the Cloudflare account id
- `CAC_CF_QUEUE_ID` — the `cac-events` queue id
- `CAC_CF_DLQ_ID` — the `cac-events-dlq` queue id

The API token is a secret (Account > Queues > Edit on the one account):

```
fly secrets set CAC_CF_API_TOKEN=<value> -a browntown-cac-daemon
```

Boot logs print `[cac] broker: cloudflare-queues` when active. Removing
`CAC_BROKER` (or setting it to anything else) falls back to the local
broker on the next deploy. The two queues and the http_pull consumer
(max_retries 3, dead_letter_queue cac-events-dlq) are created once via
the Cloudflare API; see the goal status file for the recorded ids.
