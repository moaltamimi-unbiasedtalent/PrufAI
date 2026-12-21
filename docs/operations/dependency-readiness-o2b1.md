# O2B.1 operational readiness

`GET /health` is process liveness and makes no dependency calls. `GET /ready`
returns only `{"status":"ready"}` with 200 or `{"status":"unavailable"}` with 503,
with caching disabled. PostgreSQL and the configured Redis authentication
limiter are critical. The explicit local/test memory limiter requires no Redis.
Storage and provider execution have separate capability states.

The PostgreSQL probe uses a dedicated nonpooled read-only connection with a
two-second connect limit, a 750 ms statement limit and one authenticated
`SELECT 1`. Redis checks authenticated Lua execution and the login key namespace
without modifying a key. It does not assert permission for every limiter
operation. The normal limiter still enforces its policy and fails closed on
Redis errors. Matching concurrent probes coalesce, with at most one active
probe per dependency per process and a three-second caller wait per dependency.
SQL programming errors are distinct from connectivity failures. Login
connectivity failures return HTTP 503 with `AUTH_DATABASE_UNAVAILABLE`.
The browser retains entered values for an explicit retry.

System status requires platform authority. The detailed read-only view shows
measured dependencies, guarded storage and persisted execution counts.
`LEASE_EXPIRED` is determined from persisted deadlines and the measurement
time. No job or lease establishes current worker-process health. The separate
queue query uses a statement timeout and omits individual rows and payloads.
Observations are process-local and reset on restart. Repeated snapshots can
observe the same lease or terminal failure.

Storage probes are opt-in. Point the existing S3 endpoint at the verified
guarded ingress, then set `OPERATIONS_STORAGE_GUARD_PROBE_ENABLED=true`.
The MinIO readiness response verifies that the configured endpoint serves
readiness. It does not independently verify topology or object integrity.
For a separately provisioned private synthetic object, set
`OPERATIONS_STORAGE_CANARY_ENABLED=true`. The fixed private key and content
are defined by `CANARY_KEY` and `CANARY_BYTES` in the readiness module. The
probe performs one bounded authenticated read through the same endpoint and
checks the exact length and SHA-256. The probe never provisions or lists
objects. Without a canary, object capability remains unverified. Production
provider approval is a separate governance decision.

## Operator signals

Routing and paging thresholds require approval. **ALERT_DELIVERY =
NOT_CONFIGURED.** Logs carry fixed operation and failure categories and counts.
Persisted governance audit remains a separate source of evidence.

| Signal | Evidence and urgency | Proposed responder |
| --- | --- | --- |
| PostgreSQL or Redis unavailable | Readiness 503 and dependency failure category. Authentication and protected operations may be unavailable. | Platform operations |
| Guard failure or unguarded exposure | Guard readiness/canary or a separate authorized containment probe. Treat exposure as a security incident. | Storage operations and security |
| Storage integrity mismatch | Canary digest/length or bounded original-evidence validation. Suspend affected evidence operations pending verification. | Storage operations and assessment owner |
| Stale lease or retry exhaustion | Authorized persisted queue snapshot. Inspect the worker and preserve lease fencing and job history. | AI operations |
| Result-release failure or suspected confidentiality incident | Fixed release failure signal and restricted audit. Verify access with a separately authorized identity. Escalate suspected disclosure immediately under the approved incident process. | Assessment, security and privacy owners |

See [fault recovery runbooks](deployment-reliability-o2a.md) and the
[deferred pre-production review checklist](pre-production-review-checklist.md).

### Sign-in support handoff (D-02A / U13)

Candidate sign-in messages distinguish incorrect credentials (HTTP 401) from
temporary service unavailability (HTTP 503, other 5xx, or a failed network
request). Both `/anmelden` and `/login` advise an explicit later retry and,
for a persistent outage, contact with the candidate's institution. This is a
handoff instruction, not confirmation that a support channel is approved,
staffed or able to respond. No automatic authentication retry is introduced.

Before investigating a report, verify the exact environment and the operator's
assigned authority. A candidate report alone authorizes no infrastructure access
or restart. Keep the report private: retain only necessary time/timezone, route,
fixed failure category and a safely redacted correlation reference, if available.
Do not request passwords, cookies, tokens, response content, candidate records
or unredacted screenshots/logs. Do not infer an account exists from a denial.

| Report or observation                          | Next step for an authorized operator                                                                                                                                             | Boundary / escalation                                                                                                                                                      |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Incorrect-credentials guidance                 | Ask the user to check their own entries; use the existing invitation/recovery flow where appropriate.                                                                            | Never disclose account existence, request credentials, or bypass recovery controls.                                                                                        |
| Temporary-unavailability guidance              | Verify the approved target and compare `/health` process liveness with `/ready` dependency readiness. A liveness 200 alone does not establish recovery.                          | A generic user message does not identify which dependency failed.                                                                                                          |
| Readiness 503 or verified auth/database outage | Follow the existing **Database or auth dependency outage** runbook in [O2A](deployment-reliability-o2a.md#runbooks); inspect only dependencies within the assigned scope.        | Escalate through the proposed platform/identity operations role only after its actual appointment and within approved authority. No candidate-visible production commands. |
| Healthy probes but persistent sign-in failure  | Preserve a minimal redacted report and use the same authorized platform/identity handoff. Confirm recovery through an approved synthetic sign-in, not a candidate's credentials. | Do not retry on the user's behalf, claim a session was created, or treat probes as user acceptance.                                                                        |

Actual paging/routing, responder appointments, production operational acceptance
and H10 human comprehension/accessibility evidence remain **OPEN**. The existing
`ALERT_DELIVERY = NOT_CONFIGURED` baseline is not changed by this copy correction.
E03A remains **BLOCKED**; production readiness **NO**; pilot launch
**NOT AUTHORIZED**. This is a synthetic technical correction awaiting independent
acceptance, not a human support or UAT disposition.

The R86-01 account-switch correction separately distinguishes **unconfirmed
server sign-out** (remain signed in and explicitly retry before changing account)
from **confirmed server sign-out with failed offline cleanup** (close the tab
before sharing the device). Both routes use fixed localized notices, without
transport/CSRF/storage diagnostics. A confirmed successful retry removes stale
failure text; a failed offline cleanup retains the shared-device warning.
Concurrent sign-out activations share the same pending operation. These synthetic
regressions do not establish real-session revocation or human comprehension;
the existing real enrollment/recovery journeys and H10 remain separate evidence.
R86-01 remains OPEN pending fresh independent executable acceptance. No formal
security disposition, E03A authorization or launch permission is granted.

## Disposable acceptance

The hosted browser job supplies pinned pgvector, two disposable Redis services and guarded MinIO.
The PostgreSQL outage journey uses the full ephemeral container ID from GitHub
Actions and checks its image, configured database and published port before
stopping it. Local use of the integrated runner requires the existing disposable
database guard and the full container ID in
`PRUFAI_E2E_POSTGRES_CONTAINER_ID`. Its dedicated PostgreSQL container must be
labelled `org.prufai.browser-disposable=<database name>`. Use the same pinned
image as CI and an isolated Docker environment.

For a local run create two new empty instances of the pinned Redis image in
`scripts/browser_redis.py`. Publish each only on loopback with
`--publish 127.0.0.1::6379` and use disposable storage. Label them
`org.prufai.browser-redis=<database name>-regression` and
`org.prufai.browser-redis=<database name>-practice`. Supply their full Docker IDs
in `PRUFAI_REDIS_REGRESSION_ID` and `PRUFAI_REDIS_PRACTICE_ID` respectively.
Hosted labels use the run ID and attempt in place of the local database name.
The launcher derives the endpoints, verifies both server identities and switches
once before LiD or enrollment. Both projects share the second instance even
after an API restart or worker replacement. The 120-request test allowance and
300-second window still apply. The fixture owner must remove both instances
on success and failure. Never clear a running counter or reuse an old fixture.

The journey restarts the database
in its cleanup path. The supply-chain rehearsal independently tests disposable
PostgreSQL, Redis and guarded MinIO failure and recovery.

### System operator handoff (D-02B)

Authorized users of `/control-center/system` can read concise measurement, next-action and escalation boundaries beside the existing snapshot. Links use the reviewed `abdf5deee05c637100c8500fb32398e963d88726` runbook revision; re-review these fixed references when procedures change. The handoff reuses the System GET and introduces no operational actions. It does not fetch private rehearsal artifacts: obtain the exact-revision report through approved read-only evidence access using the existing incident instructions.

An unavailable snapshot offers an explicit retry and fixed safe guidance; arbitrary exception messages are not displayed. A PostgreSQL outage may also prevent authentication and access to this page. Use the existing authorized outage runbook separately in that case. Healthy liveness, guard health challenges, canary integrity, write containment and provider approval remain distinct. Queue counts do not establish worker liveness; `NOT_RESTRICTED_BY_V1` does not grant execution authority.

Automated synthetic guidance and keyboard tests do not establish human understanding, responder appointment, live paging or deployment readiness. H10 and all formal security/review gates remain OPEN; E03A remains BLOCKED, production readiness NO, and pilot launch NOT AUTHORIZED.
