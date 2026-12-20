# Entitlement fail-closed audit (ENC-813)

Launch-gate proof that every Cloud Agent Compute path that spends provider
compute either reserves against the shared pool or is owner break-glass
only. Date of this pass: 2026-12-20. Code under audit: `main` after
ENC-811 (`e395367`) and ENC-1044.

## Spend paths

| Path | Provider spend | Gate | Verdict |
|---|---|---|---|
| `session.create` | `provider.createSession` | Entitlement, then ledger reserve in `withLedgerReservation` | Reserve, or owner break-glass |
| `env.setup_start` | `provider.createSession` | Same as create | Reserve, or owner break-glass |
| `env.publish` verify VM | `provider.createSession` with `purpose: "verify"` | Entitlement (added in this pass), then ledger reserve | Reserve, or owner break-glass |
| `session.exec` and other live-session tools | Exec on an already reserved VM | MCP dispatch calls `withLiveAgent`: entitlement re-check, live hold, heartbeat extend | Continues only while the hold stays live |
| Sprite orphan reconciler | Destroy only | None | No new spend |
| Boot sweep of verify VMs | Destroy only | None | No new spend |
| `cac-doctor` / `cac-setup` | List or operator provisioning | Operator CLI | Owner-only |
| Local provider | Host processes, rate card 0 | Same create gates | Same reserve-or-break-glass rule |
| Fly Machines provider | `createMachine` through `createSession` | Same create gates | Same reserve-or-break-glass rule |

Dashboard operator principals (Firebase admin claim) spend as their own
tenant. They do not take the break-glass bypass.

## Fail-closed matrix

| Condition | Create / setup / publish | Live exec |
|---|---|---|
| Ledger unconfigured | Tenant and operator deny. Break-glass proceeds. | Tenant tools deny and the session stops. |
| Ledger down, 401, 500, timeout, malformed | Deny. No VM is created. | An unexpired hold stays live if release fails. An expired hold with a failed release stops the VM and denies the tool. Heartbeat re-reserve failure drops the hold, stops the VM, and denies the tool. |
| Pool empty (402) | Deny with the plain pool-empty reason. | Same as re-reserve failure: stop the VM. |
| Entitlement down or not entitled | Deny before provider work. | Deny the tool. The VM stays up against the existing hold until stop, lifetime cap, or token-driven idle. |
| MCP token revoked mid-session | Next `/mcp` call answers 401. | Exec never reaches the agent. The VM stays up against the existing hold until stop or the lifetime cap. |
| Lifetime cap (default 4h) | n/a | Sweeper stops the session (or aborts publish verification) even when settle fails, then retries accounting. |

Proof: `test/fail-closed-audit.test.ts`, plus the ENC-811 wire matrix in
`test/usage-ledger.test.ts` and the ENC-800 entitlement suite.

## Fixes landed in this pass

1. An absent ledger gate now denies tenant and operator spend. The
   previous skip was fail-open.
2. `publishEnvironment` re-checks entitlement before the verify VM.
3. Live-session tools go through `withLiveAgent` and await heartbeat
   extension. A lost hold stops the VM. Complete, fail, waiting, and
   setup tools use the same check. Diff capture on complete and fail
   re-checks spend before it execs git on the VM.
4. `SpendLedger` owns break-glass bypass and absent-gate policy for
   reserve, live tools, settle, release, and sweep.
5. The lifetime-cap sweeper stops the VM even when settle fails, then
   retries accounting.
6. The ledger sweeper has its own timer, independent of sprite reaping.
7. Create, setup, and publish verification share one reservation
   cleanup path after a successful provider create.
8. Heartbeat extension is serialized per hold. An expired hold whose
   release fails is treated as lost.
9. Provisioning heartbeats the hold while tool calls stay refused.

## Abuse review

### Sign-up farming

CAC has no public sign-up of its own. Tenant identity comes from
Firebase, a per-user MCP token, or a gateway assertion. Farming is an
Enclave identity and entitlement problem: each new uid is a new tenant
with its own live-session cap (default 3) and the shared monthly pool.
Override uids skip the entitlement client. Keep that list small.

Launch posture: entitlement URL must be set, or tenants already deny.
Ledger wiring (ENC-1040) must be live before public tenant spend.

### Token sharing across people

A per-user MCP token is a bearer for one tenant. Anyone holding it
acts as that tenant and spends that tenant's pool. Revocation takes
effect on the next `/mcp` request. Sharing is an account-hygiene
issue, bounded by the tenant pool and the live-session cap. It is not
a cross-tenant spend hole.

### Environment script exfil channels

Setup scripts run on the session VM. `script-safety.ts` rejects
literal secrets. Scripts can still read the VM environment, the vault
bootstrap file, and any token the session can mint, then send bytes
off-box. Tenant vault pull is scoped (ENC-807). A malicious tenant
script can still exfiltrate that tenant's own secrets and any data
the VM can reach. Curated environments replay operator scripts only.

This is a tenant-isolation and egress finding, not an ungated money
path. Follow-up: egress policy on Sprites / Fly Machines if launch
requires it.

### Sprite squatting

Session sprites use tenant-safe names (ENC-809). The reconciler
destroys session-scheme sprites whose sessions are dead, after grace.
A tenant can hold up to the live-session cap. The lifetime cap now
stops the VM, so a parked session cannot sit on a sprite for a day
after the pool hold ends. Names that do not parse as session sprites
are left alone.

### ENC-1044 break-glass bearer and assertion replay cache

Sean recorded the decision on 2026-12-18: retire the shared-bearer
break-glass path after dashboard admin sign-in and gateway MCP are
both verified. `CAC_BREAKGLASS_BEARER_MODE` still defaults to
`allow`. ENC-1044 comments say the flag stays `allow` until Sean's
MCP access through the gateway assertion path is verified. While the
flag is `allow`, the shared bearer with no assertion is owner
break-glass: full access, all tenants, spend-gate bypass.

The assertion jti cache is still process-local. A daemon restart or a
second replica inside the 5-minute TTL can replay a captured
assertion plus the shared bearer. Production runs one replica today.

## Launch blockers

Money-path blockers that still sit outside this repo's code fix:

1. **ENC-1040 ledger caller wiring.** Production ledger secrets and
   the Enclave `usageLedgerApi` caller config must be live. Until
   then tenant spend now denies (fail closed) instead of running
   ungated.
2. **Break-glass bearer still `allow`.** Public launch waits on
   flipping `CAC_BREAKGLASS_BEARER_MODE=retire` after the remaining
   ENC-1044 MCP cutover check.
3. **Entitlement endpoint.** `CAC_ENTITLEMENT_URL` must be set in
   production. Unset already denies tenants.

Non-blocking follow-ups:

- Durable assertion replay store if CAC ever runs more than one
  replica (ENC-1044 F7).
- Egress controls for tenant setup scripts.
- Per-user MCP token sharing as an account-hygiene note.

## Gate result

Code spend paths now reserve or deny. The launch gate stays open
until the three production wiring items above are verified live.
