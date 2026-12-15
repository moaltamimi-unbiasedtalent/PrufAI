# O06A synthetic privacy hold and backup restore

This exercise checks whether a restored database still reflects a reported hold.
A successful receipt means the synthetic hold survived reconciliation. No real
request, retention period, erasure, legal decision or production startup is authorized.

## Run on a disposable host

Use a clean committed checkout without dotenv files, the API development dependencies
on Python 3.11, Docker, the repository's guarded MinIO image and free loopback port
55438. Use an isolated test host with no production credentials. The command accepts
no existing database, backup, key, storage endpoint or trusted receipt.

```sh
out="$(mktemp -d)"
out="$(cd "$out" && pwd -P)"
PYTHONPATH="$PWD/services/api" PRUFAI_DISPOSABLE_OPERATIONS_TEST=1 \
  python scripts/storage-readiness/privacy_restore.py "$out" \
    --profile SYNTHETIC_TEST --local-image "$GUARDED_MINIO_IMAGE"
(cd "$out" && sha256sum --check privacy-restore-readiness.sha256)
```

Set `GUARDED_MINIO_IMAGE` to the verified local guarded image. On macOS use
`shasum -a 256 -c` for the checksum check. In Supply-chain the required step
uses the built image identity and binary hashes from the same job. Verify the
job checkout, receipt source commit and tree, run and attempt, single migration
head, all checks and checksum together. Local runs say `LOCAL`. A digest checks
bytes. It does not authenticate a reviewer or confer authority.

## What the two restores demonstrate

1. A labelled PostgreSQL server, Redis and private guarded MinIO are newly allocated.
   Only the disposable database and test discovery guard are eligible. Synthetic
   intake and independent test verification use different actors. The subject
   has saved answer history. A policy draft has no retention period.
2. Encrypted PostgreSQL backup A has review version 1 and its preview.
   After the newer `REPORTED_HOLD` and preview commit, a fresh read-only transaction
   captures a private current reference before encrypted backup B. The reference
   comes from the live synthetic source, independently of both backups.
3. Two new isolated databases on that server restore A and B separately.
   A is valid historical data but fails the current-state check. Never fill gaps
   by editing old decisions, recreating holds or treating missing evidence as consent.
4. For B, compare all six privacy tables, the audit trail and assessment history,
   verify case, scope, policy and hold relationships, then replay the authorized
   preview and read the committed state again. Preview grant locks require a
   rollback-only transaction. Wrong tenant, revoked grant and stale pins are refused.
   The guarded object version and bytes must remain unchanged. This database-only
   rehearsal does not restore object backups or prove processor erasure.
5. The callback is an in-process test sentinel. It starts no service. The check
   assumes an isolated single writer and a trusted, current in-memory reference.
   A receipt cannot substitute for either. This supplies no distributed startup
   fence, production quarantine, independent durable register or ongoing proof of freshness.

## Failure and escalation

On a nonzero exit, absent or invalid receipt, stale state, incomplete cleanup
or any uncertainty, keep the target isolated. Preserve the minimized failure phase
and escalate to the recovery operator and privacy authority. Check the exact
ownership labels before any manual cleanup. Never include SQL, identifiers,
raw decisions, object paths, keys, backup bytes or exception text in tickets.
No automatic retry, data repair or release follows.

Retention remains `UNCONFIGURED`, deletion eligibility `NOT_DETERMINED`,
legal review `REQUIRED`, physical erasure authorization false and operational
legal authority unverified. Missing, unresolved and expired reviews never clear a hold.
[Governed privacy cases](../security/data-lifecycle/governed-privacy-cases.md)
and [the O06 register entry](../releases/v1-readiness-register.md) retain their
existing scope. H06, H07, H09, H10 and operational O06 remain open.
