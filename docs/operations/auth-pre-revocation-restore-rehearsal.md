# O03 synthetic older-backup session recovery

This rehearsal is technical evidence only. It is not a production restoration command, recovery policy or approval. O03 operational verification, O02 production verification, formal findings, P1 acceptance, H10 and review exceptions remain OPEN. E03A remains BLOCKED. Decoder/E05 historical causes remain UNRESOLVED. Production readiness NO; pilot launch NOT AUTHORIZED.

## Distinct evidence boundaries

[A-06/O02](auth-key-rotation-rehearsal.md) reverts a signing key against a database whose revocations remain committed. E06A's existing same-key restore scenario remains unchanged. Neither proves safety after restoring an older database backup that predates revocation.

O03 deliberately snapshots two ACTIVE target sessions and one unrelated ACTIVE session, then revokes only the target sessions in the source. Restoring that older snapshot restores target ACTIVE state and the original refresh hashes. Keeping Key A valid makes the database rollback risk visible; key rejection or token expiry must not manufacture a successful denial test.

The [result-revocation restore rehearsal](result-revocation-restore-rehearsal.md) separately tests whether a historical release can authorize candidate access after withdrawal.

## Execution and quarantine

`scripts/storage-readiness/auth_restore.py` creates only new owner-labelled PostgreSQL containers/volumes, private guarded MinIO and Redis using the existing helpers. It accepts no database URL, existing resource name, external backup, fixture ID or signing key. Resource labels, mount types, loopback bindings, exact database names and current database identity are checked. Python assertions, an explicit synthetic profile and a clean checkout without local `.env` files are required.

The sequence is:

1. Apply the dynamically resolved single Alembic head; verify PostgreSQL/Redis readiness and private storage canary/guard challenge. Create exactly two synthetic users, with two target sessions and one unrelated session. Verify login, profile and refresh without tenant or platform grants.
2. Stop the source API. Capture the fixture/session inventory and fingerprints of original audit rows. Dump PostgreSQL in custom format. Seal it with `encrypted_backup.seal`, an independently generated 32-byte encryption key and no object inventory. Authenticate with `verify` before any restore. Dump, ciphertext, keys, credentials and identities remain in private process memory, never the artifact directory.
3. Revoke the source target sessions through `AuthenticationService.revoke_all`, commit, and verify target access/refresh denial. The unrelated session remains usable.
4. Restore the authenticated older backup into a new owned target. Verify migration, exact users/session ownership, refresh hashes/generations, no organisation memberships and preserved original audit fingerprints. Observe two target sessions ACTIVE again.
5. Keep the target API stopped. In a separate bounded observation child with private pipe input and read-only, rollback-only SQLAlchemy transactions, use the existing authentication service and valid Key A to validate the restored target session identities and refresh hashes. No refresh operation is called and no positive-control mutation is committed; compare state before and after the probe.
6. Attempt guarded startup before recovery and require refusal with zero launch callbacks. Revoke only the known target user's exact inventoried sessions. Existing service methods commit; a separate engine/session reopens the database and verifies two target revocations, reasons/timestamps, exactly two append-only revocation events and one unrelated ACTIVE session. Repeating invalidation must add no event.
7. Every guarded startup rechecks ownership, inventory, migration and current committed state. A private earlier-target PASS observation is never consumed as authority. Only after verification succeeds does the harness start the loopback API with unchanged Key A. Original target JWTs still decode but return 401; original refresh credentials return 401. Unrelated access/refresh and fresh login/access/refresh/logout work, retaining empty tenant/platform permissions.
8. Restore the same old backup into a second new target. Present the earlier successful target observation as a negative input. Startup must be refused again until this target is freshly invalidated and verified. Do not reset or overwrite either existing target.
9. Stop all API processes and remove only this invocation's labelled resources before recording PASS.

The process-local recovery lock serializes the harness's recovery/start calls. All controlled APIs are quiesced during restore/invalidation. This does not enforce production maintenance mode, distributed writer exclusion, external restore fencing, secret-manager custody, HTTPS or recovery objectives. It cannot certify safety if an external process rewinds a live database after verification. Those remain separate operational requirements.

## Running and receipts

The mandatory Supply-chain step follows the unchanged E06A and A-06/O02 steps:

```sh
PYTHONPATH=services/api python scripts/storage-readiness/auth_restore.py "$RUNNER_TEMP/o1a-containers" --profile SYNTHETIC_TEST
cd "$RUNNER_TEMP/o1a-containers"
sha256sum --check auth-restore-readiness.sha256
```

For explicit disposable local execution, set `PRUFAI_DISPOSABLE_OPERATIONS_TEST=1` and provide `--local-image` and `--local-decoder` for verified repository images. PostgreSQL/Redis retain the existing helper pins. Any separately recorded native-image test profile is local evidence and must not substitute for hosted pinned-image execution.

The pre-existing evidence directory must be operator-owned, have no group/other write permission, be outside the checkout and have no symlinked path components. Other rehearsal receipts are preserved; an existing O03 receipt is never overwritten. Only `auth-restore-readiness.json` and its SHA-256 sidecar are written. They contain source SHA/tree, run/attempt, migration, fixed control outcomes/failure phase and unchanged governance boundaries. They exclude keys, passwords, JWTs, cookies, CSRF/refresh values, identities, URLs, dump/ciphertext, request bodies and exception diagnostics.

Failures produce only `AUTH_RESTORE_REHEARSAL = FAIL`, a nonzero exit and a safe failure receipt where initialization succeeded. Completed controls remain recorded; NOT_RUN never means PASS. Helper diagnostics are discarded and the exit stack stops owned processes/resources on failure. Process memory is not a qualified secure-erasure or key-custody mechanism; do not enable tracing, local-variable dumps or raw debugging.

Offline tests cover ownership/target mismatch, encrypted-backup rejection, migration/inventory uncertainty, ACTIVE/indeterminate target state, missing commit, failed independent verification, stale PASS, interruption, premature startup and injected diagnostic redaction. These unit controls are separate from the mandatory real PostgreSQL/Redis/guarded-MinIO execution. A private unsafe diagnostic control must be detected without printing its value.

A receipt checksum proves byte consistency, not GitHub provenance, independent acceptance or authority. Reconcile source, actual job checkout, run/attempt, original archive digest and this receipt independently. Preserve failed attempts. Do not rerun hosted CI without separate authorization.
