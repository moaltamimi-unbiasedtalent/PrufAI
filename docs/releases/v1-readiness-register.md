# V1 readiness register

**Product signoff PENDING. Pilot launch authorization NO. Production readiness NO.**

This register has 28 gates: 6 engineering, 12 human decisions, 7 operational verifications and 3 assessment validity gates. H08, H11 and A03 are tracked beyond the proposed pilot. E01 records the passing main baseline and the outstanding check of the eventual pilot release candidate. An authorized owner must record the evidence revision and decision at closure. Proposed role owners are assignments to make, and the register names no appointed people.

| Evidence class | Meaning |
| --- | --- |
| TECHNICAL_TESTED | A named test or rehearsal ran on an exact revision and configuration. |
| HUMAN_APPROVED | An authorized human recorded the dated decision and scope. |
| OPERATIONALLY_VERIFIED | Evidence came from the intended environment with accountable operators. |
| LEGALLY_AUTHORIZED | The authorized decision-maker recorded the applicable rights, privacy, processing or official-use determination. |
| ASSESSMENT_VALIDATED | Qualified assessment review established which claims the exact item form and scoring rules support. |

Use **NOT VERIFIED** when proof is unavailable. **OPEN** requires action. **DEFERRED** tracks an item outside the proposed V1 scope. Passing CI supplies technical evidence only.

## Baseline evidence

- **B1 source.** [Main and PR #57 merge `f28189dea1348e72427689588d1d36a302c7b5a9`](https://github.com/moaltamimi-unbiasedtalent/PrufAI/commit/f28189dea1348e72427689588d1d36a302c7b5a9). [PR #57](https://github.com/moaltamimi-unbiasedtalent/PrufAI/pull/57) final head was `10a7e7896042bc7b269ea73377392e769de472b4`. Both Git trees are `bc339c3c214bc05ef82f31f36be555d1332beda5`.
- **B2 application, exact main push.** [Run 43235329410](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/43235329410) on B1. [Web](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/43235329410/job/131241038901) passed 201 tests. [Browser](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/43235329410/job/131241038846) passed all 31 journeys, including actual API and PostgreSQL outage and recovery. [Python](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/43235329410/job/131241038843) passed. Real PostgreSQL, guarded MinIO and Redis tests executed successfully. All 19 required reports recorded zero required skips. The database reported one applied Alembic head, `0043_privacy_case_foundation`. The general suite has separate service-dependent skips.
- **B3 supply chain, exact main push.** [Run 43235329773](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/43235329773) passed on B1. Downloaded language archive `13953295247` matched SHA-256 `1df794ee14b73db5ac0d067316b57d3c6a05863318a829299362d1deba75e057`. Container archive `13952981172` matched `d0363e221e91cee02a50e129cd7f75190619fbb779779a30bda0893a22e8ce07`. The exact-revision container and Go binary evidence and both disposable guarded-storage and operations rehearsals completed. Both rehearsal reports recorded `0043_privacy_case_foundation`.
- **B4 review records.** [PR #56](https://github.com/moaltamimi-unbiasedtalent/PrufAI/pull/56) head `3c103890568f19c5d51f2611925b2fefc9363002`, merge `cdde88020aef060362c3300b057d3dcd9b0967f0`. [PR #57](https://github.com/moaltamimi-unbiasedtalent/PrufAI/pull/57) head and merge in B1. Both histories showed zero submitted reviews, review comments and issue comments when inspected on 12 November 2026. Independent pre-merge review is NOT VERIFIED for both. PR #56 retrospective disposition remains OPEN. No retrospective disposition was observed for PR #57. GitHub recorded PR #57 ready for review at 15:14:22 CET (event `35921277246`) and merged at 15:15:33 CET (event `35921397809`) on 12 November 2026.
- **B5 source limitations.** [Pre-production checklist](../operations/pre-production-review-checklist.md), [LiD practice boundary](../lid-practice-foundation.md), [editorial workflow](../lid-original-editorial.md), [privacy foundation](../security/data-lifecycle/governed-privacy-cases.md) and [target operations design](../operations/deployment-reliability-o2a.md), all inspected at B1. No live S5, candidate or production records were inspected.

Each row names a current evidence reference, risk, proposed owner, prerequisite, exit evidence, decision authority, next action and approval state. B1–B5 resolve to the pinned source, workflow or review records above.

## Engineering gates

| ID / workstream | Status / evidence revision | Risk | Owner / dependencies | Exit criterion | Authority / approval | Next action |
| --- | --- | --- | --- | --- | --- | --- |
| E01 Exact main and release candidate CI | BASELINE PASS. B1–B3, TECHNICAL_TESTED. Pilot release candidate verification OPEN. | Untested integration or migration at the release revision. | CI maintainer. Release candidate selection also needs E02–E06. | Verify complete Python, Web, Browser and supply-chain jobs on B1 and later the selected release commit, real PostgreSQL, guarded MinIO and Redis, zero required skips and one Alembic head. | Engineering lead. Baseline CI passed. Release candidate evidence pending. | Pin the eventual pilot release candidate and attach its exact workflow evidence. |
| E02 Pilot enrollment and support | OPEN for pilot. [E02A technical foundation and evidence](v1-e02a-enrollment-recovery.md) provides the German flows and guarded synthetic delivery. | Users cannot enroll, recover or get help. | Identity engineer. H01. | A disposable institution can invite a candidate, accept once, reject stale or invalid tokens and wrong tenants, recover access and present a clear support route. | Engineering and product. Pending. | Review exact E02A technical evidence, then choose and authorize the pilot delivery and recovery method separately. |
| E03 Approved Berlin form assembly | OPEN. B1 [editorial](../lid-original-editorial.md) and B2 technical fixture. | Wrong or unauthorized items reach an attempt. | Assessment engineer. H04, H05, A01. | Rehearse version-pinned assembly with synthetic data. For a pilot candidate, reconcile the approved item manifest, answer checksum, exact rules and audit, and reject altered or withdrawn pins. | Engineering and authorized editorial owner. Pending. | Specify a manifest verifier and rehearse with the disposable fixture. |
| E04 Release and scope boundary | OPEN. B1 release service and configuration, B2 Browser. | Unreleased results, excluded features or official claims exposed. | Web/API engineers. H01, H05. | Verify review and explicit release, revocation and tenant isolation with direct requests as well as the UI. Validate pilot exposure and deny official issuance, audio and external provider paths. | Engineering and security. Pending. | List pilot routes and flags, then run focused denial cases against an isolated profile. |
| E05 Accessibility, network recovery and help | OPEN. B2 automated browser coverage. | Candidates lose work or cannot finish an attempt. | Web and accessibility engineers. H01, H10 for human acceptance. | Run keyboard, screen-reader, mobile, desktop and interrupted-session tests. Fix blocking issues and retain regression evidence for each fix. | Product and accessibility. Pending. | Dry-run scenarios U03–U05 and U10–U13 and prepare the defect log. |
| E06 Release evidence and repeatability | OPEN. B1 local Compose and operations notes, B3 synthetic rehearsals. | The deployed build or content differs from approved evidence. | Release engineer. H01, E01, O01–O07. | Record exact source, build and content digests, migration, scope flags, release/rollback instructions and a reproducible synthetic rehearsal. | Engineering and operations. Pending. | Draft a release evidence manifest for the disposable environment. |

## Human approval gates

| ID / workstream | Status / evidence revision | Risk | Owner / dependencies | Exit criterion | Authority / approval | Next action |
| --- | --- | --- | --- | --- | --- | --- |
| H01 Product scope | OPEN. [Proposal](v1-scope-proposal.md) based on B1. | Ambiguous pilot claims and cohort. | Product owner. B1 inventory. | Record accepted scope, exact proposal revision, audience and exclusions. | Product owner. HUMAN_APPROVED pending. | Decide the Berlin-only practice proposal and cohort boundary. |
| H02 PR #56 retrospective review | OPEN. B4. | Unresolved merge-control exception. | Repository governance owner. Independent reviewer appointment. | Record authentic dated disposition against exact head and merge, and resolve required actions. | Appointed independent reviewer. HUMAN_APPROVED pending. | Forward H02 packet and preserve appointment and decision references. |
| H03 PR #57 review history | OPEN. B4, zero reviews observed. | Independent review cannot be evidenced. | Repository governance owner. Exact B1 and B4 records. | Record evidence of independent review or an independently authorized disposition, including exact revision and any corrective action. | Authorized independent reviewer for retrospective decision. HUMAN_APPROVED pending. | Share H03 packet and request an attributable decision. |
| H04 S5B-RO.2 | OPEN. B5 [initial review authority](../initial-review-authority.md). | Unauthorized recovery or editorial access. | Editorial governance owner. Independent verified role and custody evidence. | Record authorized recovery and independent review of exact roles, target and rehearsal. | Designated recovery and governance authorities. HUMAN_APPROVED pending. | Prepare the authority evidence packet outside the protected S5 database. |
| H05 Berlin rights and examiner decisions | OPEN. B5 item and source workflow only. | Unauthorized reuse or unsuitable form. | Editorial and assessment owners. H04 and exact item manifest. Record rights first, then use A01 examiner findings for the final H05 disposition. | Record permitted use and separate examiner decision for pinned items, form and rules. | Rights reviewer and independent assessment authority. LEGALLY_AUTHORIZED and HUMAN_APPROVED pending. | Gather item lineage and assign independent review. |
| H06 Privacy and retention | OPEN. B5 [retention readiness](../security/data-lifecycle/retention-readiness.md). | Unapproved participant processing or unmanaged requests. | Privacy/controller owner. Intended environment and participant flow. | Approve scope, notice, processors, request channel, retention, holds and UAT data limits. O06 records execution. | Authorized controller/privacy authority. LEGALLY_AUTHORIZED pending. | Convene review of the actual data flow before recruiting participants. |
| H07 Production storage and IAM authorization | OPEN. B3 synthetic guard proof and B5 architecture. | Misconfigured access or unapproved provider. | Security and platform owners. Provider proposal and H06 processor scope. | Record approval for provider, environment, identities, network and storage policy. | Platform/security and privacy authorities. HUMAN_APPROVED pending. | Compare provider options and prepare least-privilege design. |
| H08 External AI provider processing | DEFERRED. B1 TEST ONLY and default-deny paths. | Candidate data reaches an unapproved processor. | AI governance owner. A later approved scope, processor review and exact provider profile. | Record approval for exact profile, purpose, data, processor, jurisdiction and safeguards. | Privacy/security and product authorities. LEGALLY_AUTHORIZED pending. | Retain disabled provider paths and attach approvals only to a later proposal. |
| H09 Incident and operational ownership | OPEN. B5 proposed runbooks. | No accountable responder or approved recovery objectives. | Operations owner. Target and support window. | Name primary and backup responders, authorize incident and stop actions, approve recovery objectives and escalation. | Service owner and security. HUMAN_APPROVED pending. | Assign actual people and walk through the decision tree. |
| H10 Human UAT and accessibility | OPEN. B2 automated evidence only. | Real usage and assistive technology barriers remain unknown. | Product and accessibility owners. H01, H06, authorized environment and approved study protocol. | Retain authentic candidate, examiner and operator sessions and keyboard/screen-reader evidence with defect disposition. | Product and accessibility authorities. HUMAN_APPROVED pending. | Approve recruitment and run the [UAT plan](v1-uat-and-release-tests.md). |
| H11 Official certification | DEFERRED. B1 issuance defaults off. | Misrepresentation or unauthorized credential issuance. | Credential governance owner. A separate future product and competent authority decision. | Record express official authorization and separately validated controls before any enablement. | Applicable competent authority. LEGALLY_AUTHORIZED pending. | Preserve issuance default-deny. |
| H12 Pilot launch decision | OPEN. B1–B5 and outstanding register. | Participants enter a partially approved service. | Product and environment owners. Applicable E, H, O and A gates closed. | Record explicit cohort-, environment- and revision-bound pilot authorization, support and stop conditions. | Accountable product owner with privacy and environment authorities. HUMAN_APPROVED pending. | Assemble signed decisions and evidence once exit criteria are met. |

## Operational verification gates

| ID / workstream | Status / evidence revision | Risk | Owner / dependencies | Exit criterion | Authority / approval | Next action |
| --- | --- | --- | --- | --- | --- | --- |
| O01 Storage and optional managed S3 smoke | OPEN. B3 MinIO rehearsal, B5 managed S3 contract. AWS smoke NOT RUN. | Public objects, access drift, unsupported provider behavior. | Storage operator. H07. | On approved target, record private access, negative IAM, signed/Range access and recovery. If AWS selected, run separately authorized synthetic smoke on exact region and role. | Platform/security. OPERATIONALLY_VERIFIED pending. | Define the target evidence commands and approval boundary. |
| O02 TLS, network, IAM and secret rotation | OPEN. B5 proposed topology. | Exposed data-plane or stale secrets. | Security engineer. H07 and authorized environment. | Record ingress TLS and private service reachability, cross-role and unauthenticated denials, credential rotation and rollback. | Security and platform. OPERATIONALLY_VERIFIED pending. | Inventory traffic paths and prepare deny probes and rotation proof. |
| O03 Encrypted backup and recovery objectives | OPEN. B3 disposable restore only. | Unrecoverable assessment or key loss. | Recovery operator. H07, H09 and authorized environment. | Prove encrypted copies, key access and timed restore in isolation against approved objectives. Reconcile row and object hashes and release confidentiality. | Service and security owners. OPERATIONALLY_VERIFIED pending. | Approve recovery targets and plan a timed restore. |
| O04 Monitoring, alert delivery and on-call | OPEN. B1 `ALERT_DELIVERY=NOT_CONFIGURED`, B3 synthetic fault proof. | An outage goes undetected or unowned. | Operations. H09, authorized environment. | Produce target dashboards and routed test alerts with acknowledgement and escalation timestamps. | Service owner. OPERATIONALLY_VERIFIED pending. | Map readiness and failure events to owned responses. |
| O05 Worker process coverage | OPEN. B1 process health NOT VERIFIED. B2 and B3 disposable execution. | Stuck or unauthorized jobs. | Worker operator. H09, H08 if later in scope. | For V1 prove excluded workers and providers cannot be invoked. For any approved workers verify actual process coverage, lease recovery and least-privilege runtime separately. | Platform and security. OPERATIONALLY_VERIFIED pending. | Document the required process matrix and planned deny probes. |
| O06 Retention, deletion and request execution | OPEN. B5 governed cases and design. | Data outlives purpose or requests are mishandled. | Privacy operations. H06, H07, H09 and an approved target. | Rehearse a synthetic request through intake, hold checks, deletions across applicable stores and backup expiry, with receipts and safe rollback boundaries. | Controller and operations. OPERATIONALLY_VERIFIED pending. | Map each required action to its store and accountable role. |
| O07 Independent security assessment | OPEN. B3 CI scans and isolated guard tests. | Deployment-specific vulnerabilities or bypasses remain unassessed. | Security owner. O01–O06 target design and approved test scope. | Authorized independent assessment of exact target, documented findings, remediation/retest or authorized risk disposition. | Security and accountable service owner. OPERATIONALLY_VERIFIED pending. | Prepare reviewer scope and attach supply-chain evidence. |

MinIO CVE-2026-40344 and CVE-2026-41145 are **PRESENT_CONTAINED** only for the proven guarded topology. Production containment requires its own evidence. [Guarded rehearsal boundary](../security/storage-readiness-o1b2/README.md)

## Assessment validity gates

| ID / workstream | Status / evidence revision | Risk | Owner / dependencies | Exit criterion | Authority / approval | Next action |
| --- | --- | --- | --- | --- | --- | --- |
| A01 Berlin content and scoring | OPEN. B2 synthetic scoring and B5 practice design. | Wrong keys, ambiguity or unsupported practice interpretation. | Assessment lead. H04, item manifest and the rights portion of H05. A01 findings feed final H05 disposition. | Independent item and form review checks provenance, Berlin mapping, wording, keys, rule outputs and version pins. Record findings and approve practice-use limits. | Qualified examiner/assessment authority. ASSESSMENT_VALIDATED pending. | Produce a blinded review packet and exact synthetic answer vectors. |
| A02 Real participant interpretation and usability | OPEN. B2 automated journeys only. | Candidates misunderstand timers, status or released practice results. | UAT and assessment leads. H06, approved H10 study protocol and authorized environment. Record A02 findings before closing H10. | Observed users complete core tasks and explain result meaning and limits. Review blockers and collect evidence on the corrected revision. | Product, accessibility and assessment authorities. ASSESSMENT_VALIDATED pending for intended practice use. | Prepare scenario scripts and neutral comprehension prompts. |
| A03 Expanded assessment and AI claims | DEFERRED. B1 synthetic CEFR B1/DTZ, Writing, Speaking and AI paths. | Technical execution mistaken for subject or model validity. | Assessment governance. Future scope, lawful rights and H08 where applicable. | Record independent construct, task, rubric, modality, population and model evidence for each proposed claim. | Qualified assessment and product authorities. ASSESSMENT_VALIDATED pending. | Maintain the exclusion until a dedicated validation plan is authorized. |

## B6 — A-08/E01 technical baseline annex (6 December 2026)

**Classification: TECHNICAL_TESTED. Final pilot release-candidate selection,
verification and approval remain OPEN.** B6 records an authenticated technical
snapshot of PR #91's merged revision. B1–B5 remain historical pinned references;
their counts, conclusions and limitations are unchanged. B6 supplements those
references without changing the E01 row, closing a gate, selecting a release
candidate or recording a human decision.

| Source identity | Verified reference |
| --- | --- |
| Repository / merged source | [PrüfAI merge `76b2e4a7d745114845b9f665ea70984041662b66`](https://github.com/moaltamimi-unbiasedtalent/PrufAI/commit/76b2e4a7d745114845b9f665ea70984041662b66) |
| Accepted PR #91 head | `ebf3ebea40f48efc95bd09e923970047e2009df7`, second merge parent; first parent `76651df6666f4dc4f75b34ab1ca3f4ef8c1b06c9` |
| Accepted-head and merge tree | Both `a7349435fb87f3920f02ba563112f824cc3b3262`; one-file test correction, with no runtime, helper, migration, scanner or workflow changes |
| Application | [47687676998](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/47687676998), `push` on `main`, attempt **1**, completed SUCCESS |
| Supply-chain | [47687677022](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/47687677022), `push` on `main`, attempt **1**, completed SUCCESS |

All five original job logs identify checkout
`76b2e4a7d745114845b9f665ea70984041662b66`; these are exact-merge executions,
not substituted PR-head results, reruns or carried-forward checks.

| Original job | Completed execution evidence |
| --- | --- |
| [Python 146202817731](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/47687676998/job/146202817731) | SUCCESS. All **21 required integration reports** executed with **0 required skips**, matched to signatures derived from the [pinned workflow](https://github.com/moaltamimi-unbiasedtalent/PrufAI/blob/76b2e4a7d745114845b9f665ea70984041662b66/.github/workflows/ci.yml). Real PostgreSQL, guarded MinIO and Redis executed; writer **12**, statement-concurrency **9**, enrollment **8**. General API sweep: **1843 passed / 604 optional skips**, separate from required integrations. |
| [Web 146202817974](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/47687676998/job/146202817974) | SUCCESS. **283 tests**; formatting, lint, type checking and production build passed. |
| [Browser 146202818149](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/47687676998/job/146202818149) | SUCCESS. **60 journeys / 0 skips**. `LID_EXPIRY_ORDER_CHECK = PASS`: both expiry observation orders, two exact authenticated expiry rejections, saved revision preserved, read-only reload and zero unexpected browser mutations. Credential-log control: **6 expected failures**, **1 unsafe control detected**, **0 upload files**. Redirect control: **5 status codes**, **10 redirect denials**, **10 same-origin checks**, **0 second-origin requests**. Application artifacts: **0**. |
| [Language 146202817585](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/47687677022/job/146202817585) | SUCCESS. Original language SBOM/audit archive captured and its digest recomputed; findings remain informational. |
| [Container/MinIO 146202817911](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/47687677022/job/146202817911) | SUCCESS. Scanner acquisition/checksums, all **9 targets**, both MinIO binary-mode Go scans and disposable storage/operations/E06A rehearsals completed. Scan completion is not authorized risk acceptance. |

The repository migration graph was resolved dynamically at the pinned merge.
`alembic upgrade head` succeeded, and the database reported the same single
applied head: **`0045_lid_writer_fencing`**. This is historical revision-bound
evidence, not a permanent expected head for later migrations.

| Original artifact / embedded receipt | Independently recomputed SHA-256 |
| --- | --- |
| [Container archive 16003993464](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/47687677022/artifacts/16003993464) | `a5ec5a7aae980639cfa7fd4701193c2cb9049b6be173b2c59f505a2b2d64dd9f` |
| [Language archive 16004235907](https://github.com/moaltamimi-unbiasedtalent/PrufAI/actions/runs/47687677022/artifacts/16004235907) | `651410e3e7654f9e2d39b7fcfed359e93e915b7d995754c02c16a38b45e06411` |
| Container member `v1-e06a-release-manifest.json` and its `.sha256` receipt | `b83ffdb0175c46025538ccd33723ecff0a206bbd48faab46d7668f16dfbe0377` |
| Container member `v1-e06a-rehearsal.json` | `4191fc75d2412179e5d9b4915fc2d75eff997503c5769f8fb110b89674bd9c71` |

Archive hashes matched authenticated GitHub metadata. The existing
[D-01 verifier](v1-evidence-index/README.md) reconciled the unchanged E06A schema,
source commit/tree, run/attempt, configuration, migration, manifest and rehearsal
checksums. Hosted synthetic restore evidence reported zero missing/orphaned
objects and zero checksum/metadata mismatches. Acquisition/custody records remain
private outside Git. GitHub artifacts had 30-day retention, expiring on
5 January 2027; missing or expired evidence must subsequently be reported
UNAVAILABLE or NOT VERIFIED, not assumed current. D-01 local consistency checks
do not independently authenticate GitHub records or establish human approval.

The prior independent executable PR #91 technical recommendation was PASS;
the exact-merge reconciliation is separate evidence. Neither supplies an
authorized human disposition. PR #91 had **zero submitted GitHub reviews** at
capture; its merge-review exception remains OPEN. Preserve PR #89's original
queued Supply-chain history and PR #90's original failed Browser observation
and answer-bearing synthetic artifact. Later success does not resolve the
decoder APT acquisition cause: **UNRESOLVED**. E05 historical startup remains
**ROOT CAUSE UNRESOLVED**.

R86-01, R81-01, backend-guard P2, legacy-fence P2, P1 acceptance, H10, PR #60 P2,
E02A-S1 and historical review exceptions remain **OPEN** pending their authorized
decisions. **E03A BLOCKED. Production readiness NO. Pilot launch NOT AUTHORIZED.**
