# PrüfAI local product walkthrough

This explicit development mode supplies original synthetic practice fixtures for
objective, human Writing and separately configured private-audio human Speaking
journeys. The baseline reading assignment exercises real save/resume/submit and
institution result inspection. No candidate Writing/audio responses, fabricated
assessments, authentic transcripts or AI judgments are supplied by the seed.
Control Centre inspection and any permitted workbench actions use actual stored
metadata and permissions; platform access does not grant tenant marking rights.
No official provider material or certification authority is included.

## Start the services

1. Install the repository's existing dependencies using `make install`. Do not
   upgrade dependencies for the walkthrough. Use PostgreSQL 16 with pgvector;
   the CI service image is `pgvector/pgvector:pg16`. Plain PostgreSQL without the
   vector extension cannot apply the existing migrations. Preserve existing
   volumes/databases. An existing native PostgreSQL/pgvector installation is also
   supported; use a dedicated local database rather than resetting developer data.
2. Start the dedicated local Redis service when using the Redis authentication
   backend. MinIO is not required for the objective-only memory-storage path.
   Recorded audio instead requires the separate private S3-compatible storage
   and media-runtime setup in [Recorded audio](recorded-audio.md). Do not point
   this walkthrough at editorial, incident, UAT or production resources.
3. Set `DATABASE_URL` to that PostgreSQL database and run, from `services/api`:

   ```sh
   python3 -m alembic heads
   python3 -m alembic upgrade head
   ```

4. From the repository root, reconcile the demo explicitly:

   ```sh
   # Set PRUFAI_DEMO_PASSWORD privately in this shell before running.
   ENVIRONMENT=development PRUFAI_DEMO_ENABLED=1 \
   PYTHONPATH=services/api python3 -m app.scripts.seed_demo
   ```

   `DATABASE_URL` must be present in this terminal. The command requires both
   development environment and the explicit flag, and refuses production/test.
   It repairs missing demo users, credentials, roles, hierarchy and assignments,
   without resetting submitted attempts or deleting unrelated data. The v2
   organisation leaves any legacy invalid v1 fixture intact and separate.
   The platform operator is a separate deterministic demo identity with the
   existing `PRUFAI_SUPER_ADMIN` platform role and no organisation membership.
   If its email is already owned by a different identity, or the demo platform
   user has been linked to a tenant, the seed stops instead of taking over that
   identity or deleting memberships. Use a dedicated demo database to avoid
   collisions with unrelated developer accounts.

5. In separate terminals, start API and frontend:

   ```sh
   # Repository root; DATABASE_URL must still be configured.
   ENVIRONMENT=development OBJECT_STORAGE_BACKEND=memory \
   python3 -m uvicorn app.main:app --app-dir services/api --port 8002

   # apps/web
   PRUFAI_DEMO_ENABLED=1 PRUFAI_API_BASE_URL=http://127.0.0.1:8002 \
   npm run dev -- --port 3001
   ```

   Memory object storage is explicitly development-only here and is not used as
   evidence of audio persistence. The AI health service/worker is not required for
   this objective demo. No transcription or live AI proposals are advertised.

6. Open `http://localhost:3001/login`. Every browser API request uses the Next.js
   same-origin `/api` rewrite; only the server-side `PRUFAI_API_BASE_URL` selects
   the FastAPI target. Do not use the removed `NEXT_PUBLIC_API_BASE_URL` or
   `NEXT_PUBLIC_ORGANISATION_ID` configuration. Organisation choices come from
   actual active memberships returned by `/auth/me`.

Demo account labels, helpers and banners render only when `NODE_ENV=development`
and `PRUFAI_DEMO_ENABLED=1`. Production builds exclude the demo guide even when
the flag is supplied. Access tokens stay in memory; the HttpOnly refresh cookie,
same-origin CSRF bootstrap and existing refresh/logout endpoints restore and
revoke server sessions. Logging out or switching accounts clears and locks the
account's offline queue. No tokens or response payloads are put in URL parameters.

## Demo access

The baseline and additional fixture accounts use the local-only password
configured with `PRUFAI_DEMO_PASSWORD` during the explicit seed invocation.
Ask the local operator for that value. Do not copy credentials into this guide,
browser storage, URLs or evidence uploads.

### Baseline synthetic accounts

| Account                              | Role / purpose                                             |
| ------------------------------------ | ---------------------------------------------------------- |
| `candidate@demo.prufai.local`        | Candidate with the original reading assignment             |
| `history@demo.prufai.local`          | Existing submitted/scored objective example for inspection |
| `golden.candidate@demo.prufai.local` | Fresh objective B1 journey; requires staff assignment      |
| `reviewer@demo.prufai.local`         | EXAM_MANAGER: institution inspection and authorized review |
| `admin@demo.prufai.local`            | INSTITUTION_ADMIN: assignments and authorized governance   |
| `platform.admin@demo.prufai.local`   | Platform-only Control Centre role, no tenant impersonation |

### Additional seed scenarios

| Account                                        | Fixture / prerequisites                                                               |
| ---------------------------------------------- | ------------------------------------------------------------------------------------- |
| `writing.candidate@demo.prufai.local`          | Human Writing; exact rubric approval/publication, assignment and two-human assessment |
| `audio.candidate@demo.prufai.local`            | Original recorded-audio evidence; private storage and media validation                |
| `speaking.candidate@demo.prufai.local`         | Human Speaking assessment; published rubric and submitted private audio               |
| `speaking.results.candidate@demo.prufai.local` | Human Speaking through scoring, review and release                                    |
| `speaking.results.pending@demo.prufai.local`   | Pending/incomplete Speaking negative scenario                                         |
| `speaking.outsider@demo.prufai.local`          | Separate institution for access-isolation checks                                      |
| `transcription.candidate@demo.prufai.local`    | Transcription execution fixture, not evidence of an available executor                |
| `ai-writing.candidate@demo.prufai.local`       | TEST ONLY Writing proposal fixture, not genuine AI acceptance                         |
| `ai-speaking.candidate@demo.prufai.local`      | TEST ONLY Speaking proposal fixture, not genuine AI acceptance                        |

The seed reconciles these scenario prerequisites, not completed candidate work or
provider execution. It preserves existing assignments, response revisions and
submitted attempts; it does not reset a used journey. Use a fresh dedicated
synthetic database for a fresh walkthrough. Never reuse these identities or
credentials outside development.

### Objective-only memory-storage walkthrough

Use the explicit memory-storage configuration above for the original reading
question and Golden B1 journey. Staff assign the exam, the candidate saves and
submits, and staff score and complete human result review/approval before the
separate release and Statement of Results actions. Submission/scoring alone do
not make a private result visible. Memory objects are not durable audio evidence.

### Governed human Writing workflow

The seed adds an original task and a **DRAFT** rubric. Admin requests exact rubric
review; a different authorized human approves it; publish the approved version
before assigning and assessing the task. The candidate writes, saves confirmed
revisions and submits. One assessor enters all HUMAN criteria; another reviews
and approves. Scoring, human result review/approval, explicit release and practice
Statement of Results issuance remain separate actions. Writing itself requires
neither audio nor an AI proposal. Follow the existing
[integrated Writing walkthrough](integrated-writing.md) and
[human Writing foundation](writing-human-foundation.md).

### Private-audio human Speaking workflow

Configure dedicated private S3-compatible storage and supported media validation
using [Recorded audio](recorded-audio.md); never substitute memory objects for
recorded evidence. The existing storage setup preserves its volumes and refuses
unsafe pre-existing configuration. A flag or endpoint is not a successful live
probe or production containment proof.

After exact rubric review/approval/publication and assignment, the candidate
records, finalizes, replays, attaches the verified asset, saves and submits.
One assessor listens and proposes all HUMAN criteria/spans; a different reviewer
approves the immutable assessment. Use the existing
[human Speaking foundation](speaking-human-foundation.md) and
[Speaking-results walkthrough](integrated-speaking-results.md) for readiness,
scoring, result review, separate release and statement issuance. Physical
microphone, codec, device and human accessibility evidence remains outstanding.

Transcription and AI execution require separately approved/configured workers
and providers. Seeded TEST ONLY profiles do not establish worker liveness,
authentic recognition, AI assessment quality or provider approval. Human-only
workflows do not depend on them. See [transcription execution](transcription-execution.md),
[Writing proposals](ai-writing-proposals.md) and [Speaking proposals](ai-speaking-proposals.md).
This guide does not start any provider or worker.

### Integrated B1 seed fixture

`Golden B1 Practice Candidate` is separate from the legacy `candidate@` runtime
fixture and the `history@` inspection result. Its exam is **Golden B1 German
Practice — SYNTHETIC DEMO DATA — NOT OFFICIAL MATERIAL**, version
`golden-b1-v1`. It uses the existing LANGUAGE/de/B1/PRACTICE models, one active
original SELECT_ONE reading item, and the deterministic one-point answer key.
The visible Tuesday course question offers `Um 9 Uhr.` (one point) and
`Um 10 Uhr.` (zero points). No pass/fail threshold or official qualification is
implied; the current scorer reports raw points and an undetermined outcome when
no outcome rule is configured.

The seed creates the candidate roster entry and deliverable exam, but **does not
assign, start, submit, score, approve or release the golden candidate's journey**.
An authenticated Institution Admin must select that candidate and exam in the
product workflow. Subsequent scoring and human approval/release use the actual
services. Reseeding preserves any existing assignment, saved revisions, submitted
attempt and result history; it cannot reset a completed golden journey. Use a
fresh isolated demo database for a new end-to-end walkthrough.

The new Standard Pack pins a small original internal practice-policy document
version. Its full original content is stored in the development seed and durably
in document notes with its exact SHA-256 checksum. The explicitly invoked seed
records this prerequisite as **seeded human-approved internal policy metadata**.
It is not provider material, an uploaded object or proof of source ingestion:
there is no storage key, uploaded file, extracted page or ingestion job.
`KnowledgeRegistryService.approve` is not claimed to have run for this metadata
fixture. Standard Pack validation and lifecycle transitions, and Exam Studio's
checksum, review, approval, publication and activation, execute their existing
services with the seeded authorized platform operator.

The CLI returns `golden_candidate_user_id`, `golden_exam_version_id`,
`golden_pack_version_id` and `golden_item_version_id` for acceptance tooling.
The product selects actual API roster/exam records; it does not hard-code these
identifiers. A conflicting unrelated identity using the golden email is refused
without changing its credentials or granting membership.

## Click-through order

1. Sign in as Candidate, open **My exams**, then **Prepare exam** and **Start**.
2. Select `Um 10 Uhr.` and wait for **Saved response revision: 1**. Select
   `Um 9 Uhr.` and wait for revision 2. Reload; the actual attempt URL resumes
   with the second response. Submit; the attempt becomes read-only. The seed
   does not silently reset this completed attempt on rerun.
3. Sign out using the server-backed action. Sign in as Reviewer, then open
   **Institution inspection**. Inspect the candidate/exam status and the
   historical candidate's released practice result with raw score and provenance.
4. Sign out, then sign in as Institution Admin. Inspect the same records and
   authorized queues. Candidate cannot open the institution route or its API.
   Reviewers/admins do not get candidate navigation merely from institution roles.
5. Sign out, then sign in as Platform Admin. The normal authenticated session
   opens `/control-center`. Inspect **Overview**, **Organisations**, **Standards**,
   **Source Registry**, **Question Bank**, **Exam Governance**, **Audit**,
   **AI Operations**, **System Health**, and **Certification Oversight**. These
   views show metadata from the real database. Empty source/AI/certification
   tables have explicit empty states; the seed does not fabricate operational
   history, AI execution, provider entitlements or certificate records.
   Question Bank and Exam Governance initially show platform-shared metadata.
   Open the demo academy in **Organisations** and follow its authorized Question
   Bank or Exam metadata link to inspect the seeded private practice material.
   The explicit organisation filter selects metadata; it does not switch to a
   candidate or institution identity.
6. Sign out and return as Institution Admin or Candidate. Opening
   `/control-center` must show access denied. The server independently rejects
   their calls to `/api/v1/platform/control-center/*`; choosing an organisation
   or sending a platform-looking header cannot grant platform permissions.
7. Writing/Speaking queues remain empty until their separate candidates submit
   eligible work. Follow the exact human workflow above rather than expecting
   seeded responses or completed assessments. Exam Studio remains a preview;
   its authoring UI is not advertised as connected.

The shell provides loading/error/retry and explicit access-restricted states.
The `/status` endpoint is a basic liveness surface, not database readiness proof.
Phase 8 Step 2 release/certification is present in the merged baseline, but this
seed creates only its existing human-reviewed practice result. Control Centre
certification oversight is read-only, and official certification remains denied.
The platform role never creates a provider authorization merely from an exam
name, Standard Pack alignment or CEFR level.

## Acceptance evidence

Frontend tests cover refresh retry, CSRF rotation on logout, account-generation
boundaries, role navigation and explicit development gating. Outbox regressions
cover separate account databases, logout deletion and in-flight account changes.
In the development-only `/docs` guide, the offline privacy diagnostic can also
write a synthetic check into the real IndexedDB queue. Queue one as Candidate,
sign out, sign in as Admin and inspect: the count is zero. After signing out and
returning as Candidate it is still zero. The diagnostic never sends an exam
response and is unavailable in production.
`test_demo_seed_postgresql_integration.py` runs the real seed/runtime services
with required PostgreSQL after Alembic and verifies persisted first/second save,
reload, submit and idempotent reseeding. Real browser verification complements
these tests; mocked fetch tests alone are not product acceptance.
`test_control_centre_postgresql_integration.py` exercises normal password/JWT
authentication against Alembic-migrated PostgreSQL, verifies the platform-only
demo identity, and checks server-side Control Centre permission and safe metadata
boundaries. Platform audit views expose event/actor/entity references and safe
correlation fields, never the raw audit metadata, candidate answers, prompts,
passwords, tokens or reviewer-private notes.

## Unchanged release and acceptance boundaries

This guide supplies no official certification, approved Berlin form, provider
processing permission or pilot launch authority. Role/tenant guards, immutable
history and independent human review remain authoritative. Switching demo
accounts does not satisfy actual independent human UAT.

H10, formal findings, P1 acceptance, historical review exceptions (including
PR #94), O03 operational verification and O02 production verification remain
**OPEN**. E03A remains **BLOCKED**. Decoder/E05 historical causes remain
**UNRESOLVED**. Production readiness **NO**; pilot launch **NOT AUTHORIZED**.
