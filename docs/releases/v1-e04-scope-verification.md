# A-03 / E04 synthetic scope and release-confidentiality verification

This verifies the existing policy; it creates no authorization system or pilot approval. The [scope proposal](v1-scope-proposal.md), [readiness register](v1-readiness-register.md) and [completion backlog](v1-completion-backlog.md) retain their authority and OPEN human gates.

## Baseline and change boundary

Inventory baseline: `692c6e33ffdc164d2158d383839d10ecf60386f5` (PR #88 merge). Application [46422378189](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/46422378189) and Supply-chain [46422378243](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/46422378243) recovered on attempt 2. Preserve the November 30 attempt-1 failures separately from December 1 recovery. The original decoder acquisition root cause remains UNRESOLVED. Historical runs do not establish this change's exact-head results.

No application policy, migration, seed content, browser implementation or E06A schema changes. The tests reuse canonical authentication, tenant, writer, practice, scoring and release helpers. Synthetic metadata, practice items and independently named disposable databases are test fixtures, not editorial approvals or actual participant processing.

## Existing protection versus added verification

| Existing source / evidence | Already exercised | Added boundary |
| --- | --- | --- |
| [`pilot.py`](../../services/api/app/pilot.py), application dependency in [`main.py`](../../services/api/app/main.py) | Selected-route method allowlisting; excluded functionality denied by default | Effective route/method census, independently pinned allowlist, denial before private dependencies, unreviewed route and disabled-policy execution control |
| [`test_lid_practice_postgresql_minio_integration.py`](../../services/api/tests/test_lid_practice_postgresql_minio_integration.py) | Locked-profile refusal, Berlin-only options, other state/exam denial, disposable-only synthetic delivery, form pins, positive practice/scoring/review/release and revocation | Authenticated excluded-feature requests under both profiles and three actual roles; private domain-row fingerprints remain unchanged |
| [`result_release/api.py`](../../services/api/app/result_release/api.py), [`scoring/api.py`](../../services/api/app/scoring/api.py), release tests | Owner-only visibility after approval and release; revocation withholds outcomes/statements; ownership/tenant checks | Same-org different candidate and cross-tenant lifecycle denials; release-mutation denial; post-source-withdrawal denial; statement/revocation retries have one audit event and preserve answer revisions |
| [`standards-technical-lid-practice.spec.cjs`](../../tests/browser/standards-technical-lid-practice.spec.cjs) | Authenticated UI restrictions, direct excluded requests, pending result, release, offline/stale response and revocation | Retained unchanged; new API tests complement this journey |

## Route/method/profile decision matrix

The census reuses `registered_api_routes(app)` from the canonical release API tests, including effective prefixed routes with FastAPI lazy router inclusion. Baseline: **331 registered method/path bindings: 57 reviewed allowlist bindings and 274 excluded bindings**. The literal reviewed contract is in [`test_pilot_scope_contract.py`](../../services/api/tests/test_pilot_scope_contract.py); expected permissions must not be generated from the implementation under test. Newly registered routes enter the denial sweep; allowlist changes require explicit review.

| Request class | BERLIN_LID_LOCKED | BERLIN_LID_SYNTHETIC | Evidence boundary |
| --- | --- | --- | --- |
| 274 excluded registered bindings | 403 `PILOT_SCOPE_DENIED`, no-store | Same | 548 route-policy cases exercise actual routing with dependency tripwires; unit evidence, not authenticated real-service proof |
| 57 reviewed bindings | Existing authorization required | Existing authorization required | Allowlist passage grants no session, tenant, writer or release capability |
| Newly registered unreviewed path / method | Denied before handler | Denied before handler | Synthetic router and handler counter; disabled-profile control executes the handler |
| Berlin synthetic practice | Manifest required; denied | Allowed only with recognized disposable PostgreSQL, test/development settings and valid pinned form | Existing migration-backed LiD integrations and browser journey |
| Other region, exam pack or invalid pins | Denied | Denied | Existing LiD integrations |
| Audio, transcription, Writing/Speaking execution, external workflow execution, certification/official issuance, Question Bank and blueprint mutation | Denied | Denied | Twelve direct operations × candidate, institution admin and platform admin × both profiles; real sessions, PostgreSQL and S3. Domain/audit rows unchanged |
| Unreleased or only approved candidate result | No new delivery authorization | Outcome withheld | Canonical release helper asserts pending state before and after approval |
| Released eligible owner result / statement | No new delivery authorization | Owner access permitted | Positive HTTP control in new real-service journey |
| Same-org different candidate / different tenant | Denied | Denied | Direct result, list, release and statement requests; no outcome disclosure |
| Revoked owner release | No outcome or statement | No outcome or statement | Release metadata may remain; outcome/statement routes return 404, no-store |
| Withdrawn synthetic source pin after release | No new delivery authorization | Release, result and statement denied | Release/statement/result return 404; runtime practice-result refuses with 403; safe bodies and no-store |

Unregistered HTTP paths and unsupported methods can return framework 404/405 before the policy dependency. They execute no unreviewed handler. Documentation/schema surfaces are not claims of protected domain API authorization.

## Execution and evidence requirements

Without services:

```sh
cd services/api
python -m pytest tests/test_pilot_scope_contract.py -q
```

With repository integration variables configured for real disposable PostgreSQL and guarded private MinIO:

```sh
python -m pytest tests/test_lid_governance_postgresql_minio_integration.py tests/test_lid_practice_postgresql_minio_integration.py tests/test_pilot_scope_postgresql_minio_integration.py -v --junitxml="$RUNNER_TEMP/standards-s3-required.xml"
python ../../scripts/check-required-evaluation-junit.py "$RUNNER_TEMP/standards-s3-required.xml" test_lid_governance_postgresql_minio_integration test_lid_practice_postgresql_minio_integration test_pilot_scope_postgresql_minio_integration
```

CI extends that existing required group. Current total remains 21 required report signatures. The checker rejects missing modules, failures or skips. The general API sweep's optional skips remain separate. Use actual execution, not this document, as proof.

Failures use safe categories and sanitized route labels, without response bodies or credentials. Domain fingerprints compare rows without emitting them. The diagnostic negative control retains a canary only in private memory. Preserve browser credential-log and redirect negative controls and zero public sensitive uploads.

Independently authenticate final SHA/tree, checkout/run/attempt/job identities, required report count/zero skips, PostgreSQL/guarded MinIO/Redis execution, one dynamic applied Alembic head, original archive SHA-256 values and E06A manifest/rehearsal/restore identities. Missing evidence is NOT VERIFIED. Informational scans and synthetic checks are not risk acceptance.

## Independent handoff and release boundaries

Inspect both new modules and CI invocation; reproduce allowed and denied controls on disposable services and verify exact-head artifacts. Do not equate route-unit results with real integrations or synthetic checks with human UAT, screen-reader, editorial, security-owner or release decisions.

Keep R86-01, R81-01, backend-guard P2, legacy-fence P2 formal closure, P1 acceptance, H10, PR #60 P2, E02A-S1 and historical merge-review exceptions OPEN. Keep the E05 historical startup timeout ROOT CAUSE UNRESOLVED. Reviewer paperwork remains on the pre-production checklist.

**E03A BLOCKED. Production readiness NO. Pilot launch NOT AUTHORIZED.**
