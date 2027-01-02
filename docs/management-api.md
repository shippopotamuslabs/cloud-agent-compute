# CAC Management API

Version 1. This document is the client contract for the
`/api/*` subset that the Enclave Android app and the Omni desktop app
consume. Client teams code against this document and the canonical
examples in `docs/management-api.examples.json`. The contract test in
`test/management-contract.test.ts` holds the live server to this text.

## Scope and non-goals

- View and manage only. Clients list and inspect sessions and
  environments, stop and archive sessions, approve or reject
  environments, publish approved environments, and manage per-user
  MCP tokens.
- There is no session-create endpoint and no prompt endpoint in this
  API. Session creation stays on MCP, driven from harnesses. A client
  creates sessions by talking to MCP, never by calling this API.
- Operator-only surfaces stay outside this contract. `GET /api/system`
  answers a tenant caller with the standard 404 body, byte-identical
  to an unknown route. The vault surfaces are additive v1 for tenants
  (ENC-807): a tenant reads only their own vault names, uploads only
  ciphertext, unlocks only their own vault key in memory, and binds
  only names present under their own tenant. Operator catalog and
  binding semantics stay env-sourced for the operator.

## Authentication

Every request carries a Firebase ID token as a Bearer credential:

```text
Authorization: Bearer <firebase-id-token>
```

- ID tokens expire after 1 hour. The client refreshes the token with
  Firebase Auth and sends the fresh token on the next request.
- The caller's tenant id is the verified `uid` claim (the token
  subject). Every response is scoped to that tenant. Asking for
  another tenant's object returns the same 404 answer as an object
  that does not exist.
- The website exchanges a token for a browser cookie session at
  `POST /api/auth/firebase` with body `{"idToken": "..."}`. That
  exchange is a website convenience. App and desktop clients send the
  Bearer token directly and skip the exchange.

### Credential domains

Each credential in this system unlocks exactly one credential
domain. The domains stay separate:

| Credential | Surface it unlocks | This API accepts it? |
|---|---|---|
| Firebase ID token (Bearer) | This Management API | Yes, clients use this |
| Per-user MCP token (`cac_mcp_...`) | `/mcp` only | No, answers 401 here |
| Wake token (`CAC_WAKE_TOKEN`) | Wake feed (`/api/wake...`) only | No, answers 401 here |
| Vault session credential | Vault machine endpoints only | No |
| Gateway tenant assertion + MCP service credential | Artifact fetch routes, `/mcp` gateway calls, and gateway-forwarded `/api/*` management calls (ENC-1336) | Assertion routes only |
| Legacy dashboard password or token | Owner break-glass (operator path) | Break-glass only, not a client path |

The artifact fetch routes (CAC-96) form their own domain. The
gateway presents its service credential plus a short-lived signed
tenant assertion in the `x-cac-tenant-assertion` header. The
daemon verifies the assertion and acts as the asserted tenant.
Dashboard credentials and Firebase sign-ins do not open these
routes. An operator account receives the same treatment as any
tenant account here.

Legacy dashboard credentials bind the owner break-glass principal.
They keep working for the operator. Client software uses Firebase ID
tokens only.

## Conventions

- Bodies are JSON. Responses carry `content-type: application/json`
  and `cache-control: no-store`.
- Success statuses: 200 for reads and for actions that complete in
  place (session stop, token revoke), 201 for creates and for actions
  that append an event (token mint, intent note, archive/unarchive,
  environment approve/reject/archive/unarchive), and 202 for
  environment publish, which starts asynchronous verification. The
  per-endpoint reference lists the exact status for each route.
- Errors always answer `{"error": "<message>"}` with a string
  message. Clients read the status code and treat the message as
  display text.

| Status | Meaning |
|---|---|
| 400 | Validation failed: malformed JSON, a missing or blank field, or a value outside its allowed shape |
| 401 | Unauthenticated: no credential, an expired or invalid Firebase token, or a credential from another domain (MCP token, wake token) |
| 404 | Unknown route, unknown object, or another tenant's object. The body is byte-identical in all three cases |
| 405 | Method not allowed on this route. Includes any attempt to create a session through this API (`POST /api/sessions`) |
| 409 | Conflict with current state: session already stopped or archived, stale approval revision or hash, environment not in the required state, or a working diff that cannot be read because the workspace is gone or the session has no git baseline |
| 413 | Request body larger than 16384 bytes |
| 500 | Internal failure while handling the request |
| 503 | Event stream limit reached (`GET /api/events` only) |

- An unknown `GET /api/*` path answers 404. An unmatched non-GET
  `/api/*` path answers 405.
- Pagination in v1 (ENC-1010): the unpaged form remains the default.
  List endpoints called without paging parameters return the complete
  list in creation order, as before, and clients must read the whole
  list. Two lists also accept opt-in paging parameters and answer an
  envelope instead of a bare array: `GET /api/sessions` (limit,
  offset, status, environment, kind, archived, q, sort) and
  `GET /api/wake` (scope, limit, offset). Page size defaults to 50
  and caps at 200 (limit must be an integer from 1 to 200; offset a
  non-negative integer). Invalid paging values answer 400 with a
  plain `{"error": "..."}` message. Every other list stays unpaged
  in version 1. The store supplies the unpaged order: sessions and
  environments in creation order, tokens in creation order.
- Field naming mirrors the domain folds. Session and environment
  payloads use snake_case keys (`session_id`, `script_sha256`,
  `todo_progress`). Account and MCP token surfaces use camelCase
  (`tenantId`, `managementApiVersion`, `createdAt`, `lastUsedAt`).
  Clients code to the per-endpoint shapes as documented; key casing
  is part of the v1 contract.
- Request bodies stay small. The 413 limit is 16384 bytes.

## Compatibility

Within version 1, changes are additive only. New fields may appear in
responses at any time, and clients must ignore fields they do not
know. A breaking change (a removed or renamed field, a changed type,
a changed status) bumps the integer version.

Clients discover the version from `GET /api/account`, which carries
`managementApiVersion` (a number, currently `1`) for tenant and
operator callers alike.

## Usage

`GET /api/usage` (ENC-810, additive within v1) reports the caller's
own settled metering records: session, setup, and publish-verification
lifetimes priced under the daemon's versioned rate card. Every
principal, tenant and operator alike, sees only its own tenant's
usage; the tenant comes from the principal, never from a query
parameter.

The period is `started_at` within `[from, to)`; both parameters are
optional ISO timestamps and default to the current UTC calendar
month. A session spanning a period boundary counts wholly in the
period where it started. Costs are integer micro-dollars
(`costMicros`) summed exactly as cited on each record when it
settled; records are never repriced under a newer card. The response
carries the daemon's current `rateCardVersion`, which may differ
from the version cited on older rows in the period.

Until the operator configures real prices, the default rate card
prices every provider at zero: usage then shows real minutes at
`costMicros: 0`. Zero means unconfigured, not free compute. See
`GET /api/usage` in the endpoint reference.

Records settled before active metering landed carry no `activeMs`
(ENC-1143). `totals`, `byProvider`, and `byRateCard` cover metered
records only (records carrying `activeMs`); those records alone feed
active minutes and cost. Legacy records report apart in `legacy`:
their session counts, wall-clock `minutes` from `lifetimeMs`, and
settled `costMicros` exactly as cited when they settled. No record
appears in both groups, and nothing is recomputed for legacy rows.
`windowBasis` names the timestamp that selected the period:
`started_at` here; the admin trailing-30-day window uses
`stopped_at` (settlement date) instead. `byRateCard` groups metered
records by the rate-card version and currency cited on each record; per-card
sessions, minutes, and cost sum exactly to the metered totals,
including zero-priced cards (minutes at cost 0).

## Endpoint reference

All endpoints require the Firebase ID token Bearer credential and
answer inside the caller's tenant. Response examples for every
endpoint live in `docs/management-api.examples.json`.

### Account

#### GET /api/account

200 with the acting identity and the API version:

```json
{
  "tenantId": "example-tenant-id",
  "kind": "tenant",
  "entitlement": "entitled",
  "managementApiVersion": 1
}
```

`kind` is `"tenant"` for Firebase callers and `"operator"` for the
owner break-glass principal. `entitlement` is the gate verdict for
tenants (`entitled`, `not-entitled`, or `unavailable`) and
`"operator"` for break-glass. Errors: 401 unauthenticated.

#### GET /api/usage

200 with the caller's settled usage for one period:

```json
{
  "tenantId": "example-tenant-id",
  "period": { "from": "2026-01-01T00:00:00.000Z", "to": "2026-02-01T00:00:00.000Z" },
  "rateCardVersion": "v1",
  "currency": "USD",
  "totals": { "sessions": 2, "setupSessions": 1, "verifyRuns": 1, "lifetimeMs": 3661000, "activeMs": 3661000, "minutes": 61.01666666666667, "activeMinutes": 61.01666666666667, "costMicros": 61000000 },
  "legacy": { "sessions": 0, "setupSessions": 0, "verifyRuns": 0, "lifetimeMs": 0, "minutes": 0, "costMicros": 0 },
  "byProvider": [{ "provider": "local", "sessions": 4, "lifetimeMs": 3661000, "activeMs": 3661000, "costMicros": 61000000 }],
  "byRateCard": [{ "rateCardVersion": "v1", "currency": "USD", "sessions": 2, "setupSessions": 1, "verifyRuns": 1, "activeMs": 3661000, "activeMinutes": 61.01666666666667, "costMicros": 61000000 }],
  "windowBasis": "started_at"
}
```

Query: `from` and `to` are optional ISO timestamps selecting records
whose `started_at` falls in `[from, to)` (`windowBasis` answers
`"started_at"` on this endpoint); both default to the
current UTC calendar month. `totals.sessions` counts metered run sessions,
`setupSessions` metered setup sessions, and `verifyRuns` metered publish
verifications; `byProvider[].sessions` counts metered records of every kind
for that provider. `activeMs` is heartbeat-supported active execution
time derived from the persisted event log; `activeMinutes` is
`activeMs / 60000`. `minutes` is the metered records' wall-clock field,
`lifetimeMs / 60000`. Records settled before active metering carry no
`activeMs`: they are excluded from `totals`, `byProvider`, and
`byRateCard`, and report only in `legacy` (session counts, wall-clock
`minutes`, settled `costMicros`). `byRateCard[]` groups metered records
by the rate-card version and currency cited on each record and sums exactly to
`totals`. Errors: 401;
400 for a malformed period (`from`/`to` unparseable or `from >= to`).
Tenant parameters are not accepted: a `tenantId` query parameter is
ignored and the caller's own usage answers.

#### GET /api/account/github-installation

200 with the caller's registered GitHub App installation:
`{"installationId": "<digits>", "accountLogin": "<login>", "accountId": "<digits>", "registeredAt": "<timestamp>", "repositories": ["<owner/repo>"], "connected": true}`.
`repositories` is the webhook-tracked repository set for the installation, sorted
(ENC-1023 P2-B); `connected` is false when the OAuth connection is disconnected.
The four id fields are `null` (with `repositories: []` and `connected: false`) when
no installation is registered.
Tenant principals only; the operator answers 400
`{"error": "github installation registration is tenant-only"}` because
the operator installation stays config-managed. Errors: 401.

#### POST /api/account/github-installation

Registers the GitHub App installation the caller's tenant mints
tokens under. Body: `{"installationId": "<positive integer>"}` (a
JSON string of digits or a positive integer number). The daemon
verifies the installation exists for the configured GitHub App and
stores the verified account login and id. 201 with the same shape
as the GET. Tenant principals only; the operator answers 400 as
above. Errors: 401; 400 for a malformed id, an unconfigured GitHub
App on the daemon, or any installation that cannot be verified
(unknown, suspended, already registered to a tenant, or the
operator's config installation all answer the one uniform message
`{"error": "github app installation could not be verified"}`).
Registering again while a registration exists fails the same way;
unregister first. Version 1 verifies the installation exists for
this App; the strong setup-redirect ownership proof is a named
follow-up.

#### POST /api/account/github-installation/unregister

Removes the caller's registration. No request body is required. 200
with `{"ok": true}`. Tenant principals only; the operator answers
400 as above. Errors: 401; 404
`{"error": "no github app installation is registered"}` when no
installation is registered for the caller.

### Sessions

#### GET /api/sessions

200 with the complete list of the caller's sessions in creation
order. Each element is a session summary: `session_id`, `kind`,
`status`, `live`, `archived`, `archived_at`, `environment`,
`project`, `provider`, `created_at`, `last_activity_at`,
`event_count`, `waiting_question`, `todo_progress` (`{done, total}`),
`last_error`, `completion_summary`, `title` (the agent-supplied
plain-language session name, or null when the session is unnamed),
and `branch` (the workspace branch last observed by the daemon, or
null when unknown).
Errors: 401.

Paged form (ENC-1010, additive): passing any of `limit`, `offset`,
`status`, `environment`, `kind`, `archived`, `q`, or `sort` answers
an envelope instead of the bare array:
`{"sessions": [...], "total": <filtered count>, "limit": <n>,
"offset": <n>, "session_total": <all sessions>, "running_total":
<raw running count>, "archivable_total": <count>,
"duplicate_title_counts": {"<row title>": <count>}, "facets":
{"status": {"active": n, "waiting": n, "completing": n, "done": n,
"failed": n, "stopped": n}, "environments": {"<name>": n}, "archived": n}}`.
`sessions` elements keep the summary shape above. Parameters:
`limit` (integer 1 to 200, default 50; `offset` alone keeps the
default), `offset` (integer >= 0, default 0), `status` (comma list
of category ids `active`, `waiting`, `completing`, `done`, `failed`,
`stopped`; absent means all six, empty means none), `environment` (comma list
of names), `kind` (`run`, `setup`, or `all`), `archived` (`include`
or `exclude`, default `exclude`), `q` (search text over project,
environment, provider, session id, waiting question, last error,
and completion summary), and `sort` (`activity-desc` default,
`activity-asc`, `project-asc`, or `project-desc`). `total` counts
the filtered set before slicing; `session_total`,
`running_total`, `archivable_total`, and `facets` cover the full
unfiltered set on every page. `duplicate_title_counts` counts row
titles (trimmed title, else project, else display name) over the
full filtered set before slicing. `running_total` counts the raw
`running` status. `archivable_total` counts sessions eligible for
Archive finished: not archived, no live handle, and a finished
status (`done`, `failed`, or `stopped`). Status facets exclude
archived sessions, whose count rides in `facets.archived`;
environment facets count every session, archived included. A
`completing` session (CAC-97) has its terminal outcome recorded but
unacked artifacts still in custody; its folded `status` reads
`completing` until the last artifact ack releases it to `done`,
`failed`, or `stopped`. Errors:
401; 400 for a limit outside 1 to 200 or non-integer, a negative or
non-integer offset, an unknown status category, a kind outside
`run`/`setup`/`all`, an archived value outside
`include`/`exclude`, or an unknown sort (plain `{"error": "..."}`
messages).

#### GET /api/sessions/:id

200 with the full folded session state (all summary fields in their
state form, plus `todos`, `messages`, `tool_calls`, `processes`,
`intent_notes`, `waiting`, `completion`, `failure`, `diff`, `last_seq`)
and a `live` flag. `bootstrap_duration_ms` (number or null) and
`bootstrap_stages` (array or null) carry the create-time bootstrap
replay timings (ENC-1079): both are null until the replay finishes,
then the total duration and one entry per stage, each
`{stage, start_ms, end_ms, duration_ms, exit_code}` with epoch
millisecond timestamps from the replaying machine and a null
`exit_code` for a stage that was cut off. `restore_fallback` (object or
null, ENC-1118) records a checkpoint-restore attempt that failed and
fell back to replay: `{checkpoint_ref, error, at}` with the attempted
checkpoint id, the redacted provider error, and the creation
timestamp; it stays null when no restore was attempted or the restore
succeeded. `diff` is null until settle-time capture lands for
a repository-bound session, then `{base, diff, truncated}`; the list
summary never carries diff text. `artifacts` lists the files copied
out of the session outbox when the session ends (CAC-95), each
`{artifact_id, filename, mime, size, sha256}` with `size` the total
decoded byte count across all parts; it stays empty until the
end-of-session copy captures a file, and the file contents ride
the `session.artifact_captured` events. An artifact appears here
when all parts are present with consistent metadata and shapes
that sum to `size`; byte verification happens at download, not
here. An acknowledged artifact (CAC-96) leaves this list at the
ack. Errors: 401; 404 `{"error": "unknown session"}` for an
unknown id or another tenant's session, byte-identical either way.

#### GET /api/sessions/:id/working-diff

200 with the session's live working diff against its recorded git
baseline, read from the session workspace (ENC-1066). This is the
pre-PR view: unpushed work that GitHub does not have. The daemon
never sources this payload from GitHub, and never falls back to the
settle-time `diff` on `GET /api/sessions/:id`. Tenant identity comes
from the verified Bearer token only; a `tenantId` query parameter is
ignored.

```json
{
  "session_id": "example-session-id",
  "base_ref": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "base_sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "head_sha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "clean": false,
  "truncated": false,
  "file_max_bytes": 65536,
  "total_max_bytes": 524288,
  "files": [
    {
      "path": "app.txt",
      "old_path": null,
      "status": "modified",
      "additions": 1,
      "deletions": 0,
      "binary": false,
      "diff": "diff --git a/app.txt b/app.txt\n...",
      "truncated": false
    }
  ]
}
```

`base_sha` is the baseline commit recorded when the session started.
`base_ref` is that same SHA: the daemon stores no separate branch
name for the comparison. `head_sha` is the workspace HEAD at read
time. `clean` is true only when `files` is empty. Each file carries
`path`, `status` (`added`, `deleted`, or `modified`), `additions`,
`deletions`, `binary`, the per-file unified `diff`, and `truncated`.
`old_path` is the previous path on a rename and `null` otherwise.
Untracked files appear as `added`. The payload includes tracked
changes versus the baseline whether or not they are committed.

Size caps: each file `diff` truncates at `file_max_bytes` (65536)
and the sum of file diffs truncates at `total_max_bytes` (524288).
A truncated file sets that file's `truncated` to true. Any truncated
file sets the top-level `truncated` to true. Files still appear in
`files` after the total cap; their `diff` is empty and the daemon
runs no further per-file git reads for those rows.

Errors: 401; 404 `{"error": "unknown session"}` for an unknown id,
a malformed id, or another tenant's session, byte-identical either
way; 409 `{"error": "session workspace is unavailable"}` when the
workspace cannot be reached or has no `.git`; 409
`{"error": "session has no git baseline"}` when the session has no
recorded baseline; 500 `{"error": "git diff failed"}` when git
cannot produce the diff, including when a git listing or diff is
cut by the channel output cap. A failure never answers 200 with an
empty `files` list.

#### GET /api/sessions/:id/artifacts

200 with the session's captured artifacts that sit in daemon
custody and await acknowledgement (CAC-96). The tenant comes
from the verified tenant assertion only. The same service
credential transports the assertion, as on `/mcp`.

```json
{
  "session_id": "example-session-id",
  "artifacts": [
    {
      "artifact_id": "example-artifact-id",
      "filename": "report.txt",
      "mime": "text/plain",
      "size": 6,
      "sha256": "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03"
    }
  ]
}
```

Each entry carries `artifact_id`, `filename`, `mime`, `size`,
and `sha256`. `size` is the total byte count. `sha256` is the
hex digest of the whole file. The daemon assembles the custody
parts and verifies length and hash before an artifact appears
here. Incomplete or damaged custody stays out of the list. An
acknowledged artifact leaves custody and leaves this list.

The reserved manifest file `outbox/outbox-manifest.json`
returns as a normal artifact entry in this list. The daemon
transfers it unconditionally like any other outbox file. The
daemon never parses or executes it at capture time. Enclave
ingest owns document identity and migration execution. Tenant
identity comes only from the verified assertion. The manifest
carries no tenant field. A manifest entry that references
another tenant's item ID does nothing in the daemon. Enclave
enforces ownership on ingest. The full manifest contract
lives in the [Session outbox section of the README](../README.md#session-outbox).

Errors: 401 for a missing, forged, or expired assertion, and
for an assertion presented without the service credential.
404 `{"error": "not found"}` for an unknown session id or
another tenant's session, byte-identical either way.

#### GET /api/sessions/:id/artifacts/:artifactId

200 with the artifact bytes. The daemon reassembles the custody
parts and verifies the total length and SHA-256 first. The
response carries the artifact mime type as the content type, a
`Content-Disposition: attachment` header with the file basename,
and `cache-control: no-store`. The tenant comes from the
verified tenant assertion only.

Errors: 401 for a missing, forged, or expired assertion, and
for an assertion presented without the service credential.
404 `{"error": "not found"}` for every lookup failure: an
unknown session, an unknown artifact id, another tenant's
session or artifact, an acknowledged artifact, and incomplete
or damaged custody. The body is byte-identical in all cases.

#### POST /api/sessions/:id/artifacts/:artifactId/ack

201 with `{ok, session_id, artifact_id, seq, type}`. The daemon
appends one `session.artifact_acked` event carrying the
artifact id, verifies the event persisted, and replies. The
event log stays append-only. The ack ends daemon custody: the
artifact leaves the list above, download answers the shared
404 body, and the folded session state drops the artifact. The
tenant comes from the verified tenant assertion only.

Errors: 401 for a missing, forged, or expired assertion, and
for an assertion presented without the service credential.
404 `{"error": "not found"}` for every lookup failure,
byte-identical as on download. A second ack for the same
artifact answers 404.

#### GET /api/sessions/:id/pull-requests

200 with the pull requests GitHub reports for the session's bound
repository and head branch (ENC-1069). The daemon resolves the
repository from the session environment, refreshes `head_branch`
from a live workspace or the settle-time capture, and lists PRs
with the caller's GitHub App installation token. The token never
appears in the response. Tenant identity comes from the verified
Bearer token only; a `tenantId` query parameter is ignored. The
daemon follows GitHub list pages until a short page, up to 10
pages of 100.

```json
{
  "session_id": "example-session-id",
  "repo": "octocat/hello-world",
  "head_branch": "cursor/session-work",
  "pull_requests": [
    {
      "number": 12,
      "title": "Add session PR viewer",
      "state": "open",
      "draft": false,
      "merged": false,
      "html_url": "https://github.com/octocat/hello-world/pull/12",
      "author": "octocat",
      "base_ref": "main",
      "head_ref": "cursor/session-work",
      "head_sha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }
  ]
}
```

`state` is `open`, `closed`, `merged`, or `draft`. An empty
`pull_requests` array is success when GitHub has no PR for that
head. Errors: 401; 404 `{"error": "unknown session"}` for an
unknown id, a malformed id, or another tenant's session,
byte-identical either way; 409
`{"error": "session has no bound repository"}` when the session
environment has no GitHub slug; 409
`{"error": "session has no head branch"}` when no named branch is
known; 409
`{"error": "no github app installation is registered for this tenant"}`
when the tenant has no installation; 409
`{"error": "github app minting is not configured on the daemon"}`
when minting is unconfigured; 500
`{"error": "github request failed"}` when GitHub cannot list the
PRs; 500 with a repository-inaccessible message when the bound
slug is outside the caller's installation.

#### GET /api/sessions/:id/pull-requests/:number

200 with the pull request detail the in-app viewer needs: title,
body, state, refs, author, checks rollup, review summary, merge
block reason, and per-file patches. The PR must belong to the
session's bound repository and head branch; any other number
answers 404 `{"error": "unknown pull request"}`. File patches use
the working-diff caps: `file_max_bytes` 65536 and `total_max_bytes`
524288. The body truncates at `body_max_bytes` 65536.
`unresolved_conversation_count` is the unresolved review-thread
count, or `null` when GitHub does not return thread resolution.
Tenant identity comes from the verified Bearer token only.

Errors: 401; 404 unknown session or unknown pull request; 409 for
the same missing repository, branch, or installation cases as the
list route; 500 `{"error": "github request failed"}`.

#### POST /api/sessions/:id/pull-requests/:number/merge

Merges a session-linked pull request with the tenant GitHub App
installation token. GitHub branch protection stays in force. The
daemon never sends an admin bypass. The merge PUT includes the
`head_sha` inspected before the merge, so a moved head answers
conflict. Body is optional JSON: `{"merge_method": "squash"}`.
`merge_method` may be `merge`, `squash`, or `rebase` and defaults
to `squash`. An empty body uses the default.

200 with
`{"ok": true, "merged": true, "sha": "<commit>", "message": "Pull Request successfully merged", "pull_request": { ...detail }}`.
`pull_request` matches `GET /api/sessions/:id/pull-requests/:number`.

Errors: 401; 400 for a malformed body or a `merge_method` outside
the three allowed values; 404 unknown session or unknown pull
request; 409 `{"error": "pull request is not mergeable"}` when the
PR is draft, closed, already merged, blocked, or GitHub answers
that it cannot merge; 409
`{"error": "pull request merge conflict"}` when GitHub reports a
conflict; 409 for the same missing repository, branch, or
installation cases as the list route; 413 oversized body; 500
GitHub failure.

#### GET /api/sessions/:id/events

200 with `{"session_id": "...", "events": [...]}`. Each event carries
`seq`, `type`, `ts`, and the event `payload` object. Payload keys
vary by event type. Errors: 401; 404 `{"error": "unknown session"}`
as above.

#### POST /api/sessions/:id/stop

Stops the session through the daemon's single `checkpointStopSession` path
when live (capture checkpoint, verify via provider read-back, destroy
workspace, record stopped event, settle metering), or reconciles a non-live
session record after a restart. No request body is required. 200 with
`{"ok": true, "session_id": "...", "stopped": true, "was_live": <bool>, "status": "<status>", "checkpoint_id": "<id>|null", "expires_at": "<iso>|null"}`.
Errors: 401; 404 unknown or another tenant's session; 409 when the
session is already done, failed, or stopped, or when an in-flight turn
is running (`code: "session_busy"`); 502 when checkpoint capture or
read-back verification fails (`code: "checkpoint_capture_failed"`,
`"checkpoint_verification_failed"`, or `"provider_unsupported"`) — in
all 409/502 cases the live workspace stays running.

#### POST /api/sessions/:id/archive

Archives a terminal session. No request body is required. 201 with
`{"ok": true, "session_id": "...", "archived": true, "seq": <n>, "type": "session.archived"}`.
Errors: 401; 404 unknown or another tenant's session; 409 when the
session is live, still active, or already archived.

#### POST /api/sessions/:id/unarchive

Restores an archived session. No request body is required. 201 with
`{"ok": true, "session_id": "...", "archived": false, "seq": <n>, "type": "session.unarchived"}`.
Errors: 401; 404 unknown or another tenant's session; 409 when the
session holds the conflicting archived state.

#### POST /api/sessions/archive-finished

Archives every finished, unarchived session of the caller in one
call (ENC-1010). No request body is required. Eligibility matches
the single-session archive action in bulk: not archived, no live
handle, and a finished status (`done`, `failed`, or `stopped`);
each archived session appends its own `session.archived` event
through the same path. 201 with
`{"ok": true, "archived": <n>}`. A second call right after answers
`{"ok": true, "archived": 0}`. Errors: 401.

#### POST /api/sessions/:id/notes

Appends an intent note to the session log. Body:
`{"text": "<non-blank string>"}`. 201 with
`{"ok": true, "seq": <n>, "type": "intent.note_left"}`. Errors: 401;
400 for a missing, blank, or non-string `text` or malformed JSON;
404 unknown or another tenant's session; 413 oversized body.

### Environments

#### GET /api/environments

200 with the complete list of the caller's environments in creation
order. Each element is the full folded environment state plus
`session_count`, `live_session_count`, and `setup_session_live`.
Environment state carries the additive fields `curated` (boolean),
`display_name` (string or null), `owner_tenant_id` (string), and
`repo` (string or null: the GitHub slug bound at creation, cloned
into sessions of this environment; null when unbound).
`published_verification_stages` (array or null, ENC-1079) carries the
per-stage timings of the latest publish verification replay, in the
same `{stage, start_ms, end_ms, duration_ms, exit_code}` shape as the
session `bootstrap_stages`; it is null until the first publish, and
after a failed publish the failed replay's stages ride on
`last_publish_error.stages` instead.
`published_checkpoint_ref`, `published_checkpoint_source_ref`,
`published_checkpoint_sha256`, and `published_checkpoint_revision`
(ENC-1080) describe the checkpoint recorded by the latest publish; each
is null for a publish that recorded no checkpoint.
`last_checkpoint_error` (ENC-1093, CAC-111) records why the latest
publish has no checkpoint: capture failed, capture is turned off, or
the provider cannot capture checkpoints. The publish still succeeds
checkpoint-less. It is null after a clean checkpointed publish and
for legacy publishes that predate the record. Curated tenant views
carry the four `published_checkpoint_*` fields and this record from
the operator fold, except when the operator environment binds a
repository: a repo-bound publish checkpoint carries the cloned repo
checkout, so the quartet stays operator-only and tenant views replay
instead of forking operator files.
Errors: 401.

#### POST /api/environments

Starts a setup session for a named environment. Body:
`{"environment": "...", "provider"?: "...", "repo"?: "owner/name"}`.
`repo` binds one GitHub repository at creation: a connected GitHub
App installation is required first (Account page GitHub section),
and the slug must be accessible with that installation. 201 with
`{"ok": true, "session_id": "...", "environment": "...", "provider":
"...", "repo": <string|null>}`. Errors: 401; 400 for a malformed
slug, a missing GitHub connection, an inaccessible repository, or
another creation refusal (message verbatim).

#### GET /api/environments/:name

200 with one environment in the same enriched shape as the list
element. Errors: 401; 404 `{"error": "unknown environment"}` for an
unknown name or another tenant's environment, byte-identical either
way.

#### Curated environments

Two operator-published environments are curated: every tenant may
read them and start sessions from them. The curated slugs are
`python-documents-data` (display name `Python (documents & data)`)
and `node-typescript` (display name `Node / TypeScript`).

For a tenant caller, curated entries appear in `GET
/api/environments` after the caller's own environments and answer
`GET /api/environments/:name` when the operator fold is published
and not archived. A curated entry carries `curated: true`,
`display_name`, `description` (including the session outbox guidance),
and `owner_tenant_id` set to the operator tenant,
and its `vault_secrets` and `vault_secret_names` are empty. Own
environments carry `curated: false`, `display_name: null`, and
`description: null`.

Curated visibility is read and run only. Approve, reject, publish,
archive, and unarchive attempts on a curated name answer the same
404 `unknown environment` error as a name that does not exist, and
append no event under any tenant. Every other operator environment,
including the published Enclave environment and any operator draft,
pending, or archived curated state, stays invisible to tenants:
reads answer the standard 404 and modify attempts answer the same
404 as a nonexistent name.

#### POST /api/environments/:name/approve

Approves the exact script revision on screen. Body:
`{"script_revision": <int >= 1>, "script_sha256": "<64 hex chars>"}`,
both required and both bound to the pending revision. 201 with
`{"ok": true, "type": "env.approved", "environment": "...", "script_revision": <n>, "script_sha256": "..."}`.
Errors: 401; 400 when the revision or hash is missing or malformed;
404 unknown or another tenant's environment; 409 when the pending
script changed since it was displayed (reload and review the latest
script), or the environment sits outside `pending_approval`.

#### POST /api/environments/:name/reject

Rejects the pending script revision. Body is optional; when
`script_revision` or `script_sha256` is present it must match the
pending revision. 201 with
`{"ok": true, "type": "env.rejected", "environment": "...", "script_revision": <n|null>, "script_sha256": "<hex|null>"}`.
Errors: 401; 404 unknown or another tenant's environment; 409 when
the environment sits outside `pending_approval` or the supplied
revision is stale.

#### POST /api/environments/:name/publish

Publishes the approved script revision. Approval binds to one exact
script revision, and publish starts verification for the approved
revision only. Body:
`{"script_revision": <int>, "script_sha256": "<64 hex chars>"}`, both
required and both matching the approved revision. 202 (accepted,
verification runs asynchronously) with
`{"ok": true, "environment": "...", "target_version": <n>, "status": "publishing", "provider": "...", "strategy": "...", "script_revision": <n>, "script_sha256": "..."}`.
Errors: 401; 400 when the revision or hash is missing or malformed;
404 unknown or another tenant's environment; 409 when the environment
is archived, already publishing, or outside the approved state, or
the approved script changed (reload before publishing).

#### POST /api/environments/:name/archive

Archives the environment. No request body is required. 201 with
`{"ok": true, "environment": "...", "archived": true, "seq": <n>, "type": "env.archived"}`.
Errors: 401; 400 for the default environment; 404 unknown or another
tenant's environment; 409 while publishing or while a session is
live inside the environment.

#### POST /api/environments/:name/unarchive

Restores an archived environment. No request body is required. 201
with `{"ok": true, "environment": "...", "archived": false, "seq": <n>, "type": "env.unarchived"}`.
Errors: 401; 404 unknown or another tenant's environment; 409 when
the environment holds the conflicting archived state.

#### GET /api/environments/:name/branches

200 with live branches for a repository-bound environment, sorted with
the default branch first and remaining branches alphabetically:
`{"environment": "...", "repo": "owner/name", "default_branch": "main", "branches": [{"name": "main", "sha": "<sha>", "protected": true}]}`.
Errors: 401; 404 unknown or another tenant's environment; 409 when the
environment has no bound repository, when GitHub App minting is
unconfigured, or when the tenant has no registered GitHub App
installation; 500 when GitHub returns an error.

### Checkpoints

#### GET /api/checkpoints

200 with session checkpoints for the acting tenant, sorted newest
first (`taken_at DESC`). Query parameters: `environment` (optional
environment name filter), `branch` (optional git branch filter), and
`include_expired` (optional `true`/`1` or `false`/`0`; defaults to
`false`). Each item carries `checkpoint_id`, `session_id`,
`environment`, `repo`, `branch`, `head_commit`, `title`, `taken_at`,
`last_activity_at`, `expires_at`, and `dirty_at_capture`. Internal
provider source references stay private to the daemon. Errors: 400 for
invalid `include_expired`; 401 unauthenticated.

### MCP tokens

#### GET /api/mcp-tokens

200 with `{"tokens": [...]}` in creation order. Each token summary
carries `id`, `label`, `createdAt`, `lastUsedAt`, and `revokedAt`
(timestamps or null). Summaries carry digests only at rest on the
server side; the plaintext token value appears solely in the mint
response. Errors: 401.

#### POST /api/mcp-tokens

Mints a per-user MCP token for the caller's tenant. Body:
`{"label": "<string>"}`; the label is required, trimmed, and at most
80 characters. 201 with
`{"id": "...", "label": "...", "createdAt": "...", "token": "cac_mcp_..."}`.
The plaintext `token` is shown once, at mint time; store it
immediately. Errors: 401; 400 for a missing, blank, or over-long
label or malformed JSON; 413 oversized body.

#### POST /api/mcp-tokens/:id/revoke

Revokes a token. No request body is required. 200 with
`{"ok": true, "id": "..."}`. Errors: 401; 404
`{"error": "unknown mcp token"}` for an unknown id, another tenant's
token, or an already-revoked token.

### Tenant vault secrets

Tenant vault values are full per-tenant secrets, encrypted
client-side with the user's vault key (the Enclave ciphertext format)
before they reach the daemon. The daemon stores ciphertext only; it
decrypts in memory at pull time after an unlock, and plaintext never
persists, logs, or enters an event. The dashboard manages names and
bindings only.

#### GET /api/vault/secrets

200 with `{"names": ["CAC_VAULT_..."]}`. For a tenant caller the list
is their own Secret Manager names (empty when the store is
unconfigured), plus `CAC_VAULT_GITHUB_APP_KEY` when the caller has a
registered GitHub App installation (see Account above); for the
operator it is the env-sourced catalog. Errors:
401; 500 when the tenant secret store is unavailable.

#### POST /api/vault/secrets/:name/ciphertext

Uploads one ciphertext for the caller's tenant. Tenant principals
only; the operator answers 400. Body:
`{"ciphertext_b64": "<base64>", "alias": "<optional string>"}`. The
alias must match the alias the encrypting client bound into the
ciphertext. When provided, the alias must be 1-63 characters of
lowercase letters, digits, `-`, or `_`; any other alias is rejected
with 400. When omitted, the alias defaults to the vault name itself
(pull tries the vault name as a candidate). Re-uploading under the
same name refreshes the recorded alias to match the latest
ciphertext. 201 with `{"ok": true}`. Errors: 401; 400 for a bad name,
a label-unsafe alias, non-base64 or oversized ciphertext, or an
unconfigured secret store; 413 for a body over 32768 bytes.

#### POST /api/vault/unlock

Loads the caller's 32-byte vault key into daemon memory for 15
minutes. Tenant principals only; the operator answers 400. Body:
`{"dek_b64": "<base64>"}`. 200 with
`{"ok": true, "expires_at": "<timestamp>"}`. Errors: 401; 400 for a
non-base64 or wrong-length key.

#### POST /api/environments/:name/vault-secrets/bind

Binds a vault name to one of the caller's own environments. Body:
`{"secret_name": "CAC_VAULT_..."}`. 201 with
`{"ok": true, "type": "env.secret_bound", "environment": "...", "secret_name": "...", "bound": true, "changed": <bool>}`.
Errors: 401; 400 for an invalid name, a name not set for this tenant
(upload it first), or an unconfigured secret store; 404 for an unknown
or another tenant's environment. `unbind` mirrors bind with type
`env.secret_unbound` and `bound: false`; unbinding never needs a
registration or a stored secret.

Special case: `CAC_VAULT_GITHUB_APP_KEY` binds for a tenant iff a
GitHub App installation is registered for that tenant (Account
section above), with no Secret Manager entry and no vault unlock
involved; unregistered, bind answers 400
`{"error": "no github app installation is registered for this tenant"}`.
At pull time the daemon mints the installation token for a bound
GitHub key ahead of the Secret Manager and unlock checks, under the
session tenant's own registered installation and the session
record's project slug. A Secret Manager entry under that name is
never listed, bound, decrypted, or delivered. With no registration
the pull reports the GitHub name unavailable while every other
bound secret still delivers; a failed mint (for example a revoked
installation) degrades the same way on both the tenant and operator
paths.

### Wake feed (machine endpoint)

`GET /api/wake` is the hook feed, unlocked by the wake token (or the
operator credential), never by a tenant Firebase token. Without
paging parameters it answers the legacy bare array of undelivered
wake records, oldest first, unchanged for the hook CLI. Passing
`scope`, `limit`, or `offset` answers a paged envelope (ENC-1010):
`{"records": [...], "total": <scope count>, "pending_total": <n>,
"delivered_total": <n>, "limit": <n>, "offset": <n>, "scope":
"<scope>"}`. Parameters: `scope` (`pending`, `delivered`, or
`all`; a limit without a scope defaults to `pending`), `limit`
(integer 1 to 200, default 50), and `offset` (integer >= 0, default
0). Ordering: `pending` keeps the legacy hook order (id ascending);
`delivered` is newest first (id descending); `all` reads the
pending group first (id descending inside the group), then the
delivered group (id descending), so a page crossing the group
boundary fills from the head of the delivered group. `total` counts
the requested scope; `pending_total` and `delivered_total` count
their groups either way. Records keep the wake record shape (`id`,
`tenant_id`, `session_id`, `condition`, `event_seq`, `detail`,
`created_at`, `delivered`, `delivered_at`). Errors: 401; 400 for a
scope outside `pending`/`delivered`/`all`, a limit outside 1 to 200
or non-integer, or a negative or non-integer offset (plain
`{"error": "..."}` messages). `POST /api/wake/:id/delivered` is
unchanged.

### Live updates

#### GET /api/events

Server-sent events for live updates. 200 with
`content-type: text/event-stream`. The stream opens with a
`: connected` comment. Each frame carries
`data: {"session_id": "...", "seq": <n>, "type": "...", "ts": "..."}`
for events persisted under the caller's tenant only, and heartbeat
comments keep the stream warm. Errors: 401; 503
`{"error": "too many event streams"}` at the stream limit. Polling
the GET endpoints above is equally supported; clients pick either
pattern.

### Operator reconciler status

#### GET /api/admin/reconciler

Operator-only (a tenant caller receives the standard 404 body). This
surface sits outside the v1 client contract above; its shape is
recorded here and in `docs/management-api.examples.json` because the
contract test holds it. Answers 200:

```json
{
  "last_run_at": "2026-01-01T00:00:00.000Z",
  "last_reaped": 0,
  "inflight": false,
  "candidates": 0,
  "recent_reaps": [],
  "zombie_sessions_reaped": 0,
  "recent_zombie_reaps": []
}
```

`last_run_at` is the last tick time (or null before the first tick),
`last_reaped` counts sprites reaped by that tick, `inflight` reports
a running tick, and `candidates` counts sprites inside their grace
window. `recent_reaps` lists recent sprite reaps, newest first, as
`{"name", "tenant_id", "session_id", "reaped_at"}` entries capped at
50. `zombie_sessions_reaped` is the lifetime count of zombie sessions
reaped by the same reconciler (ENC-999), and `recent_zombie_reaps`
lists recent zombie reaps, newest first and capped at 50, as
`{"tenant_id", "session_id", "sprite_name", "age_ms", "reaped_at"}`
entries (`sprite_name` is null when the session had no sprite to
destroy). The Admin page renders the zombie fields only when present,
so a daemon predating this deploy shows the panel unchanged.

### Event log storage budget

`POST /api/admin/budget` (operator-only) sets one stored-payload byte
cap that applies to each tenant individually; the Admin page scopes
its form and its stored-vs-budget usage line to a selected tenant.
The runtime change applies in memory right away and lasts until the
daemon restarts. At the next boot the daemon reads the budget from
`cac.json` (`storage.tenantEventBudgetBytes`) or the
`CAC_TENANT_EVENT_BUDGET_BYTES` environment variable (the env value
wins when both are set); `null` clears the cap.

## Worked boundary cases

- `POST /api/sessions` answers 405 `{"error": "method not allowed on
  this route"}`. Session creation lives on MCP, from harnesses.
- `GET /api/usage` answers the caller's own tenant usage only (see
  Usage above); naming another tenant changes nothing.
- An MCP token or a wake token presented as a Bearer credential on
  any endpoint in this document answers 401
  `{"error": "unauthorized: dashboard auth required"}`.
