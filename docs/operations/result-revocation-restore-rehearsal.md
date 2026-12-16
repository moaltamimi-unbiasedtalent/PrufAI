# A-03/E04 and O03 · Restoring a withdrawn practice result

A historical release can be internally consistent and still be obsolete. This synthetic rehearsal
checks that the earlier backup alone cannot authorize candidate access. It changes no API,
production recovery policy, retention rule or human decision.

## Trust and isolation

The source of current authority in this test is an independent read of the quiescent synthetic
source database after the authorized revocation commits. It takes place before the second backup.
The reference stays in process memory. The test assumes a trusted source, an exclusive recovery
window, no concurrent writers and a trusted runner. A matching backup digest proves byte integrity
only. A stale database, a failed read and an old receipt cannot establish current authority.

Only the script's startup callback is guarded. It provides no production-wide fencing against
other processes, workers, devices or direct database access. A real recovery needs an independently
authenticated current decision history, responsible operators, quarantine and separately authorized
verification of all access paths before reopening traffic. If that authority is unavailable or
conflicts with a restore, keep the target isolated and escalate to the responsible recovery and
result-release owners. Never reconstruct revocations or overwrite historical decisions automatically.

## Rehearsal

1. Allocate new labelled PostgreSQL, Redis and guarded MinIO resources. Check ownership, mounts,
   loopback bindings, readiness, the private canary, image provenance and a single Alembic head.
   Use only generated test credentials and synthetic Berlin practice content.
2. Submit and score two different attempts. Require review, approval, explicit release and a
   statement for each. Check the owners, a separate same-organisation non-owner and a foreign
   tenant. Stop the loopback API, revoke the fixture sessions and verify none remain active.
   Take authenticated encrypted PostgreSQL backup A with the target still released.
3. Sign in again on the source, revoke just the target release through the existing API and
   verify withholding. Stop the API and close fixture sessions. Capture the current reference
   in a fresh read-only transaction, then seal backup B. Reject wrong keys, truncation and
   modified ciphertext before restoration.
4. Restore A to a new database. Observe the earlier release only through a read-only transaction.
   Neither that earlier state nor the trusted reference applied to this stale restore permits
   startup. Never attach an API to this database.
5. Restore B separately. Refuse missing, conflicting and interrupted evidence with zero startup
   callbacks. Require matching migration, scope, scoring provenance, statement and audit history.
   The immutable result version retains its historical release status. The release record and
   its single revocation event establish withdrawal.
6. Only after a fresh check, open a loopback API with new authentication material. Require
   metadata-only revoked access, no result in the list, no private result, legacy result or
   statement, and continued tenant isolation. Replaying release returns HTTP 409. Replaying
   revocation returns the original response with exactly one revocation event. The other
   candidate can still see their result and statement.
7. Compare answers, revisions, scores, versions, statements, releases and domain audit events
   again. Fresh authentication events are separate. Restore B again into a third database,
   reject the earlier PASS and require fresh verification. Compare the canary bytes and version.
   Remove the invocation's resources on exit and check for labelled leftovers before reporting success.

## Execution and evidence

The required Supply-chain step runs [result_restore.py](../../scripts/storage-readiness/result_restore.py)
after the existing rehearsals. Local execution needs a clean checkout without dotenv files, the API
test dependencies, Docker, the disposable service images and the local decoder image used for the
test configuration. The rehearsal processes no audio. Use a new private output directory outside
the checkout. Never supply an existing database or volume.

```sh
out=$(mktemp -d)
PYTHONPATH="$PWD/services/api" PRUFAI_DISPOSABLE_OPERATIONS_TEST=1 \
  python scripts/storage-readiness/result_restore.py "$out" --profile SYNTHETIC_TEST \
  --local-image "$GUARDED_MINIO_IMAGE"
(cd "$out" && shasum -a 256 -c result-restore-readiness.sha256)
```

Check the exit status, the 20 fixed checks including cleanup and the checksum of
`result-restore-readiness.json`. Verify the commit, tree, workflow run, attempt and migration
against independent evidence. Local runs use `LOCAL` for both workflow fields. An absent,
incomplete or failed receipt grants no authority. The public receipt excludes raw errors,
identities, credentials, answers, scores, statement contents, backup bytes and object keys.

Keep [session recovery](auth-pre-revocation-restore-rehearsal.md),
[privacy holds](privacy-hold-restore-rehearsal.md) and [E06A](../releases/v1-e06a/README.md)
as separate evidence. This exercise cannot confer legal clearance, operational acceptance,
pilot authorization, production readiness or independent human approval.
