# Curated environments

Curated environments are operator-published environments that every
tenant may read and run (ENC-806). The allowlist lives in
`src/curated-envs.ts`; Sean names additions there. Every other
operator environment stays operator-only, including the published
Enclave environment.

| Slug | Display name | Setup script |
|---|---|---|
| `python-documents-data` | Python (documents & data) | `python-documents-data.sh` |
| `node-typescript` | Node / TypeScript | `node-typescript.sh` |

These scripts are operator-published definitions. CAC never seeds
them automatically and never synthesizes them at boot: an operator
publishes each one through the normal approval flow, and tenants see
the environment only once that publish completes.

## Execution model

Publish verification and session replay run the exact approved
script on a fresh VM with `bash -euo pipefail`, a scrubbed
environment (`env -i` with minimal POSIX variables and
`DEBIAN_FRONTEND=noninteractive`), and stdin from `/dev/null`
(see `src/env-bootstrap.ts`). Scripts stay idempotent: every
provisioning step keeps working when it runs again on a machine
that already has the tool. Scripts fail loudly: a missing tool at
the end of the script exits nonzero, verification records
`env.publish_failed`, and no version publishes.

## Publish steps

For each curated slug, as the operator:

1. Call `env.setup_start` with the slug, for example
   `{"environment": "python-documents-data"}`.
2. Call `env.set_script` on the setup session with the full text of
   the matching script in this directory.
3. Call `env.request_approval` on the setup session.
4. In the dashboard, review the exact script revision and SHA-256
   and click Approve. Approval binds to that one revision.
5. Call `env.publish` on the setup session (or Publish in the
   dashboard). CAC verifies the approved script on a fresh
   disposable VM and records `env.published` on success.
6. Tenants now see the environment in their environment list with
   its display name and a Curated badge, and `session.create` with
   the slug replays the published script.

A later script edit starts a new draft revision and voids the
outstanding approval. The last published version keeps serving
tenant sessions until a new version publishes through the same
flow.

## Session outbox

Every run session workspace reserves `outbox/` for files the user
should keep (single code definition in `src/artifact-outbox.ts`).
Setup sessions do not reserve `outbox/`. Put every file
the user should keep in `outbox/`. At session end, everything in
`outbox/` transfers to the user unconditionally. Files left outside
`outbox/` stay temporary and are removed when the session ends.

## Office document previews

The `python-documents-data` setup script installs
`cac-render-preview`. Run it on each Office document you place in
`outbox/`. The helper renders a PDF preview beside the document
with LibreOffice headless. The preview name is the full document
filename plus `.preview.pdf`. `report.xlsx` pairs with
`report.xlsx.preview.pdf`. `report.docx` pairs with
`report.docx.preview.pdf`. The helper accepts documents inside an
`outbox/` directory only. The helper prints the preview path on
success.

## Living HTML documents

A living HTML document stores its state through the host bridge.
Enclave ENC-1088 provides `window.CACBridge` on device. Call
`window.CACBridge.getState()` on load to read the item state as one
JSON object. Call `window.CACBridge.setState(state)` on every change
with the whole JSON object. Store state through the bridge only.
Never use `localStorage`, `sessionStorage`, `IndexedDB`, or invented
storage APIs.

Write each living document as one self-contained HTML file. Put CSS
and JS inline. Use assets only as data URIs or generated inline
content. Use no sibling asset paths and no external references.

Declare the state schema inside the HTML. Add a script element with
type `application/json` and the attribute
`data-cac-state-schema`. Give the element version 1 plus a `keys`
map. Give each key a type (`string`, `number`, `boolean`, `array`,
or `object`) and a default value that matches its type.

Preserve existing state keys on edits. When a key must change,
declare `renames`, `drops`, and `defaults` in the reserved outbox
manifest (see the manifest convention in `src/artifact-outbox.ts`).
Keep `replaces_item_id` stable for updates.

Run `cac-validate-html` on the file inside the session before you
leave it in `outbox/`. The check helps you catch contract errors
early. The Enclave on-device gate stays the publish authority.

Both curated setup scripts install `cac-validate-html`. The
`python-documents-data` script and the `node-typescript` script
install the same helper. Run the helper like this:

```
cac-validate-html <file.html> [--state <sample-state.json>] [--manifest <outbox-manifest.json>]
```

Pass exactly one HTML file. Pass `--state` with a sample state file
when you want the helper to feed that state to the page. Pass
`--manifest` with an outbox manifest file when you want the helper
to check the manifest entry and the state migrations for the file.
On success the helper prints the file path exactly as you pass it
and exits `0`. On failure the helper prints each error to stderr
with the prefix `cac-validate-html: ` and exits `1`. Usage errors
also exit `1`. The helper writes no files. The helper gives
headless page code a 5 second budget. It terminates the worker
thread shortly after the budget ends, so a synchronous loop
after an await still fails with a timed-out script error.

The helper checks that the target is a regular readable file. The
helper rejects forbidden persistence APIs. The helper rejects
external and relative references, including `srcset` candidates,
poster images, and object data. The helper requires exactly one
valid state schema block. The helper loads the page scripts in a
headless stub and checks every `CACBridge.setState` call against
the schema. With `--state`, the helper checks the sample state
against the schema. With `--manifest`, the helper checks the
manifest and the entry for the file. The helper matches the entry
by the longest exact filename suffix of the target path. With a
manifest entry and a schema, the helper checks rename targets and
migration defaults against the schema, with or without `--state`.
With `--state` and `--manifest`, the helper also checks the sample
state after the migrations apply.

`cac-validate-html` is a fast-loop advisory check inside the
session. The Enclave on-device headless WebView gate (ENC-1096)
remains the publish authority. A script edit voids prior approval
under the publish flow above.
