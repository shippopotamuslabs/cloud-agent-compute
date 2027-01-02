# CAC-118 Sprites 2 Checkpoint Restore Drill Findings

- **Ran at:** `2027-01-02T13:57:18.130Z`
- **Base URL:** `https://api.sprites.dev`
- **Verdict:** **`NO_GO_SOURCE_DELETE_REMOVES_CHECKPOINTS`** (live `POST /fork` returns `409 sprite_deleted` after `DELETE /v1/sprites/{name}`)
- **Existing sprites (preflight):** `4`
- **Org metadata:** `{"name":"browntown-development","running":0,"warm":0,"cold":4,"running_limit":100,"warm_limit":100}`
- **Checkpoint survived source delete for forking:** `false`
- **Cold-delete probe:** `tested=true`, initial=`409 sprite_not_running`, `required_wake=true`, after_wake=`204`

## Key Findings

1. **`DELETE /v1/sprites/{name}` permanently prevents checkpoint fork-restore.**
   - `GET /v1/sprites/{name}/checkpoints` still returns `200` with the checkpoint metadata after deletion, **but** `POST /v1/sprites/{name}/fork` fails with **`409 sprite_deleted`** (`{"error":{"code":"sprite_deleted","message":"Sprite deleted.","details":{},"request_id":"GPb4fHoyAjJ5mBu4QpYB"}}`).
2. **Deleting a checkpoint on a cold-stopped sprite requires waking it first.**
   - `DELETE /v1/sprites/{name}/checkpoints/{id}` while cold returned **`409 sprite_not_running`** (`request_id: GPb4e4V9hbTlDMUMEy8C`).
   - Waking via `POST /v1/sprites/{name}/exec` (`true` -> `200`) allowed the retry `DELETE` to return **`204`**.
3. **Org limits are not capped at 3 sprites.**
   - `browntown-development` already held 4 cold/suspended sprites and reported `running_limit: 100`, `warm_limit: 100`.
4. **Two bugs caught and fixed in this PR:**
   - `parseCheckpointList` in `src/providers/sprites-wire.ts` rejected bare JSON arrays; live Sprites 2 returns `[{"id":"...","comment":"...","create_time":"...","is_auto":false}]`. Updated `parseCheckpointList` to accept top-level arrays (keeping `{checkpoints:[...]}` and `{items:[...]}` envelopes for compatibility).
   - `src/checkpoint-restore-drill.ts` seeded `/workspace/drill-repo` instead of `SpritesProvider`'s actual `workdir` (`$HOME/cac-workspace/drill-repo`) and sent `encoding: "base64"` instead of `output_encoding: "base64"`, causing the first live-source control fork assertion to report a false negative.

## Live HTTP Evidence Log

| Step | Method | Path | Status | Result / Body |
| --- | --- | --- | --- | --- |
| `preflight.list_sprites` | GET | `/v1/sprites` | 200 | `{"name":"browntown-development","running":0,"suspended":4,...}` |
| `source.create` | POST | `/v1/sprites` | 201 | Created `cac-drill-src-e43eac83` |
| `source.get` | GET | `/v1/sprites/cac-drill-src-e43eac83` | 200 | Sprite metadata returned |
| `source.seed_repo` | POST | `/v1/sprites/cac-drill-src-e43eac83/exec` | 200 | Seeded repo |
| `checkpoint.create` | POST | `/v1/sprites/cac-drill-src-e43eac83/checkpoint` | 200 | `ID: cac-drill-ckpt-1`, `checkpoint created` |
| `checkpoint.list_before_delete` | GET | `/v1/sprites/cac-drill-src-e43eac83/checkpoints` | 200 | `[{"id":"cac-drill-ckpt-1","comment":"CAC-118 restore drill","create_time":"2027-01-02T13:57:24.103Z","is_auto":false}]` |
| `cold_probe.create_checkpoint` | POST | `/v1/sprites/cac-drill-src-e43eac83/checkpoint` | 200 | `ID: cac-drill-ckpt-cold`, `checkpoint created` |
| `cold_probe.get_source` | GET | `/v1/sprites/cac-drill-src-e43eac83` | 200 | Sprite cold/suspended |
| `cold_probe.delete_checkpoint` | DELETE | `/v1/sprites/cac-drill-src-e43eac83/checkpoints/cac-drill-ckpt-cold` | **409** | `{"error":{"code":"sprite_not_running","message":"Sprite not running.","details":{},"request_id":"GPb4e4V9hbTlDMUMEy8C"}}` |
| `cold_probe.wake_source` | POST | `/v1/sprites/cac-drill-src-e43eac83/exec` | 200 | Woke sprite (`true`) |
| `cold_probe.delete_after_wake` | DELETE | `/v1/sprites/cac-drill-src-e43eac83/checkpoints/cac-drill-ckpt-cold` | **204** | Checkpoint deleted |
| `source.delete` | DELETE | `/v1/sprites/cac-drill-src-e43eac83` | **204** | Source sprite deleted |
| `checkpoint.list_after_delete` | GET | `/v1/sprites/cac-drill-src-e43eac83/checkpoints` | 200 | Still listed `cac-drill-ckpt-1` |
| `fork.after_delete` | POST | `/v1/sprites/cac-drill-src-e43eac83/fork` | **409** | `{"error":{"code":"sprite_deleted","message":"Sprite deleted.","details":{},"request_id":"GPb4fHoyAjJ5mBu4QpYB"}}` |
| `control.create` | POST | `/v1/sprites` | 201 | Created `cac-drill-ctrl-src-3872278a` |
| `control.seed_repo` | POST | `/v1/sprites/cac-drill-ctrl-src-3872278a/exec` | 200 | Seeded repo |
| `control.checkpoint` | POST | `/v1/sprites/cac-drill-ctrl-src-3872278a/checkpoint` | 200 | `ID: cac-drill-ctrl-1`, `checkpoint created` |
| `control.fork_live` | POST | `/v1/sprites/cac-drill-ctrl-src-3872278a/fork` | 200 | Forked live source sprite |
| `verify.live_source_control` | POST | `/v1/sprites/cac-drill-ctrl-fork-69084504/exec` | 200 | False negative from `/workspace/drill-repo` + `encoding` bug (fixed in this PR) |
| `cleanup.cac-drill-ctrl-src-3872278a` | DELETE | `/v1/sprites/cac-drill-ctrl-src-3872278a` | 204 | Cleaned up |
| `cleanup.cac-drill-ctrl-fork-69084504` | DELETE | `/v1/sprites/cac-drill-ctrl-fork-69084504` | 204 | Cleaned up |

## Architecture Decision (Owner Approved — Option A)

**Decision: Option A — Cold-stop / park source sprites until 30-day checkpoint expiry.**

- On `checkpointStopSession` (`CAC-117` follow-up shipped in `CAC-119`), capture and verify the session checkpoint, run settle-capture, revoke vault credentials, remove from `this.live`, emit terminal `stopped`, and settle metering **without** calling `DELETE /v1/sprites/{name}`. Sprites auto-suspend idle VMs to `cold` (storage-only billing).
- In `SpriteReconciler`, protect source sprites that still hold non-expired session checkpoints from ENC-809 orphan reaping.
- In the 30-day expiry pass (`CAC-119`), delete expired checkpoint records and delete the parked source sprite via `DELETE /v1/sprites/{source_ref}` once no active checkpoints remain on that source sprite (falling back to wake + `DELETE /checkpoints/{id}` only when another non-expired checkpoint still shares the source).

**Gate status:** Unblocks `CAC-119` and `CAC-120` under Option A.
