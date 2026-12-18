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

Code changes redeploy with the same `fly deploy` from an updated bundle.
Secrets rotate with `fly secrets set` (takes effect on the next deploy or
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
