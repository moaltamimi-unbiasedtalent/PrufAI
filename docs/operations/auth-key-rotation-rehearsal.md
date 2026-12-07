# A-06/O02 synthetic signing-key cutover rehearsal

This is a technical test on newly created disposable resources, not a production rotation command or policy. It neither approves a release candidate nor closes a security finding. Production readiness is NO; pilot launch is NOT AUTHORIZED. E03A is BLOCKED. Formal findings, P1 acceptance, H10 and historical review exceptions remain OPEN. Decoder acquisition and the historical E05 startup timeout remain ROOT CAUSE UNRESOLVED.

## Contract and scope

The required Supply-chain step runs `scripts/storage-readiness/auth_rotation.py` after the existing E06A rehearsal. It uses the existing Rig, Database, guarded Storage, Redis and API-process helpers. It creates fresh owner-labelled containers, networks and volumes and a fresh PostgreSQL database; it never accepts a database URL, existing resource name, external endpoint, user ID or key as input. Each mutation/cutover rechecks ownership, exact database identity, volume mounts and loopback port bindings. A clean checkout without local `.env` files and enabled Python assertions are required. Helpers remove only resources carrying this invocation's owner label.

Two synthetic users and two independent random signing keys exist only in process memory and disposable service configuration. The target user has two persisted sessions; the second user is an unaffected positive control. No exam, candidate evidence, provider calls or protected data is involved. No authentication runtime/API behavior, production policy, D-01/E06A schema or same-key restore scenario is changed.

The required checks are:

1. Apply the repository's dynamically resolved single Alembic head. Verify real PostgreSQL and Redis readiness, private MinIO canary integrity and the independent ingress health challenge. The health challenge does not prove write containment; the established containment regressions remain separate and required.
2. On Key A, log in, access the authenticated profile, refresh, and access again. Establish two target sessions and one unrelated control session.
3. Stop the A API and start B against exactly the same disposable database, Redis and storage. A access JWTs must return 401.
4. **Before revocation**, refresh an existing target session under B. It must return 200 and a usable B access JWT without creating another persisted session. Key replacement alone does not revoke opaque refresh sessions.
5. Invoke `AuthenticationService.revoke_all` only for the fixture's target user, verify two revoked sessions and exactly two revocation audit events, repeat with zero new revocations, and deny target access and refresh. The unrelated user's refresh/access must still succeed.
6. Fresh B login must work. Revoke that new target session explicitly, preserving the unrelated session and the three-event audit total.
7. Stop B and revert the API to A against the **same database**, without restoring or rewinding session state. Original A JWTs now have a valid signing key but must still return 401 because their sessions are revoked. All captured target refresh sessions remain denied. The unrelated refresh session still works.
8. Fresh A login/access/logout must work and logout must deny subsequent access. Clean up all owned processes, containers, networks and volumes before marking PASS.

The HTTPS cookie, CSRF, tenant/result confidentiality, redirect and credential-log suites remain independent acceptance evidence. This loopback HTTP rehearsal does not qualify HTTPS termination, secret-manager custody, distributed rolling rotation, mixed-key deployments, production key entropy or live topology safety.

## Running and receipts

Hosted invocation (the existing scanner outputs must already exist in the evidence directory):

```sh
PYTHONPATH=services/api python scripts/storage-readiness/auth_rotation.py "$RUNNER_TEMP/o1a-containers" --profile SYNTHETIC_TEST
cd "$RUNNER_TEMP/o1a-containers"
sha256sum --check auth-rotation-readiness.sha256
```

For an explicitly disposable local run, set `PRUFAI_DISPOSABLE_OPERATIONS_TEST=1` and provide `--local-image` and `--local-decoder` referring to already verified repository images. PostgreSQL and Redis use the existing helper pins. The evidence directory must already exist, be owned by the operator, have no group/other write permission, be outside the source checkout, and contain neither output receipt. Symlinked paths and existing receipts are refused. Do not point the command at protected workspaces or storage.

Only `auth-rotation-readiness.json` and `auth-rotation-readiness.sha256` are retained. The minimized, allowlisted receipt contains exact Git SHA/tree, workflow run/attempt (or LOCAL), applied migration head, fixed check outcomes, the last phase and unchanged release restrictions. It contains no emails, user/session IDs, keys, passwords, bearer/refresh/CSRF tokens, cookies, object keys, database URLs, request/response bodies or raw exceptions. Private resource identities are intentionally not uploaded. A checksum proves byte consistency, not authenticated provenance or human approval. Reconcile it separately with the actual job checkout/run/attempt and original GitHub archive digest.

On failure, the command emits only `AUTH_ROTATION_REHEARSAL = FAIL`, exits nonzero and preserves completed checks and the failing phase, where safe output initialization succeeded. A phase with NOT_RUN is not a successful check. Helper and cleanup diagnostics are discarded; do not enable raw debugging, exception-local dumps, shell tracing or environment dumps. Failure to create a safe receipt is still a failure. Never overwrite an earlier receipt; preserve each CI attempt/archive separately. Offline tests exercise ownership refusal, forced-failure redaction and a deliberately unsafe private in-memory diagnostic control.

## Separate backup and operator decisions

**Restoration of a pre-revocation backup is NOT RUN and remains a separate O03/pre-launch decision.** Such a restore could restore ACTIVE sessions and must not be equated with reverting the key against the unchanged, revoked database. The existing same-key restore positive control remains unchanged. This rehearsal creates no backup, production revocation procedure or production authority.

An authorized operator and independent reviewer must separately approve actual key custody, affected-session scope, maintenance/write-stop boundaries, rollback and historical backup/session invalidation before production. Reviewer paperwork remains on the pre-production checklist. Technical CI, local evidence and a Draft PR do not grant that approval or close H10, PR #60 P2, E02A-S1, E03A or any other formal gate.

The separate [O03 older-backup session recovery rehearsal](auth-pre-revocation-restore-rehearsal.md) tests pre-revocation database-state rollback and a synthetic quarantine/invalidation barrier. Its receipt is separate; it does not change A-06/O02's original 13 controls or the existing E06A same-key restore proof, and does not close operational verification.
