# V1-E05A synthetic dry run and human UAT worksheet

This packet covers the non-official Berlin LiD practice profile using original synthetic items, synthetic accounts, an isolated PostgreSQL database with Alembic applied, Redis, guarded MinIO, and the application. Record evidence by task and commit. H01, H06, H10 and the target-environment approval govern real participant sessions. Product signoff is pending and pilot launch is not authorized. PR #60's independent P2 security disposition and the E03A gate remain separate and open.

## Before and after

The existing workflow already kept preparation separate from start, used an authoritative server deadline, prevented stale revisions from overwriting newer responses, made duplicate submissions idempotent, and withheld unpublished or revoked scores. Enrollment and recovery already had German error and institution-support messages, and sign-out cleared the account's local response outbox.

The Berlin screen could lose the original save ID after a connection error, even if the API had already committed the answer. The screen now writes the exact operation ID and revision to the existing account-specific outbox before sending. A retry uses that ID and revision. An unresolved save pauses navigation and submission. A stale revision needs an explicit choice to load the server's answer and discard the rejected local change. A lost submission acknowledgement triggers an authoritative status check before permitting a retry. The browser shows a distinct status for each outcome and keeps keyboard focus on the current task. The separate server result gate still controls score disclosure.

Pending responses survive a same-account reload only when browser storage is available and the outbox write succeeded. Storage is bounded and shared-device sign-out clears it. A disconnected page cannot load an exam from scratch, and the server can reject a queued write after expiry. If the browser cannot save locally, the UI says so. The reconnect test uses an expiring synthetic attempt and the real server's rejection or acknowledgement.

## Berlin question overview follow-up

| Scenario | Previous behavior | Correction and automated retest |
| --- | --- | --- |
| U10 keyboard traversal | An expanded overview placed the question buttons before submission, with no shortcut past the list. | The link **Fragenliste überspringen und zur Abgabe** moves focus to **Abgabe**. The next Tab reaches **Übung abgeben** when available. Tab from the link still enters the grid. Playwright checks both paths, visible focus, the current-question marker, and return focus after Escape, cancellation, and jumping to an unanswered question. |
| U11 and U13 runtime localization | German overview rows sat beside English navigation, timer and submission controls. | The Berlin practice page declares German for its controls and live messages. The original English disclosure and result copy retain their own language annotations. Playwright checks the navigation, dialog name and description, save status, and timer milestone. |
| U05 interrupted saves | A failed replacement can remain queued while a second tab changes the current question. | The two-tab replay test checks **Nicht bestätigt**, **Offen**, and **Gespeichert**, the saved count, the submission guard, and the original operation ID and expected revision. |

The automated checks cover a 320 CSS-pixel viewport and 200% CSS zoom in Chromium. Browser-toolbar zoom, a physical phone, keyboard-only participants, screen readers, and German-language comprehension require observed sessions.

## Cross-tab integrity and initial language correction

The PR #72 acceptance review reproduced submission from a tab opened before another tab's replacement answer failed. The stale tab submitted the previous server revision. It also reproduced English loading and outage messages on the Berlin route, including an English alert marked as German.

Berlin attempts now use an exclusive Web Lock named by the authenticated account, organisation and attempt. Staging and replay hold that lock until their shared outbox work and bounded API request finish. Navigation and submission acquire the same lock, read IndexedDB, and refuse the request while any unresolved binding exists. A competing action fails immediately. Failed shared reads or unavailable Web Locks keep the controls blocked. This coordination applies to cooperating tabs on the same origin and browser storage partition.

BroadcastChannel sends opaque refresh notifications. It carries no answers, credentials or operation IDs. Focus and periodic reads refresh the same shared state. Before confirming that the pending set is empty, an observing tab refreshes server revisions. An ambiguous submission leaves a persistent attempt fence in IndexedDB. A retry checks the server and may repeat the idempotent submission while answer edits remain blocked. Unresolved Berlin operations keep their original identity, revision and payload even after the ordinary outbox retention interval. Explicit server rejection and conflict reconciliation still determine their disposition.

Candidate dashboard links and preparation redirects use a `de-` route prefix for Berlin practice so initial loading and outage text can be German before the runtime GET returns. The prefix only chooses display language. Authentication, assignment access and attempt identity continue to come from the existing API. Generic exam links keep their existing route and language behavior. English disclosures and result sections retain their language annotations.

The corrective no-reload regression holds a replacement request, attempts navigation and final submission from a stale tab, and requires zero transition requests. It repeats the checks after failure, verifies the question-specific row labels and saved count, and retries once with the original operation ID and expected revision. A separate test injects failed IndexedDB reads and missing Web Locks. The existing account-switch, offline, revision-conflict, expired-attempt and generic exam journeys remain required.

PR #72 merged with zero submitted GitHub reviews. Independent pre-merge review remains unverified. Keep that historical review exception separate from this corrective PR. H10, PR #60 P2 and E02A-S1 remain OPEN. E03A is BLOCKED, production readiness is NO and pilot launch is NOT AUTHORIZED.

## H10 handoff for authorized human sessions

### Definite submission rejection recovery

The router's HTTP 405 response with `detail="Method Not Allowed"`, `Allow: POST` and no redirect is the only current response classified as definitely non-mutating. The endpoint is registered only for POST in `services/api/app/runtime/api.py`. The browser regression deliberately forwards a PATCH to that route and verifies the actual router response and unchanged IN_PROGRESS runtime. Other HTTP statuses, transport errors and unverified responses retain the fence.

Each new fence records a submission identity and whether it replaced an earlier uncertain fence. After a qualifying rejection, the existing exclusive attempt lock remains held while the authenticated runtime is checked. A guarded IndexedDB read/write transaction removes only the matching recoverable fence and refuses removal if an answer is unresolved. A delayed older response cannot clear a newer fence. A legacy boolean or an earlier uncertain fence keeps subsequent rejected retries fenced.

The browser database advances to schema version 3 while preserving existing stores and queued operations. Old version-2 readers fail closed after the upgrade, so they cannot overlook identity records. A verified recovery refreshes the server responses and other tabs, announces in German that the attempt remains open, and restores editing and navigation. Closing the dialog alone retains an uncertain fence.

The separate [P1 cross-partition submission milestone](../operations/pre-production-review-checklist.md#p1-cross-partition-submission-integrity-milestone) remains release-blocking. H10, PR #60 P2 and E02A-S1 remain OPEN. E03A remains BLOCKED, production readiness is NO and pilot launch is NOT AUTHORIZED.

Use one synthetic candidate account and a separate synthetic attempt per participant. Record the tested commit, browser and OS versions, device or keyboard, zoom setting, assistive technology and version, outcomes, any assistance, and a private evidence reference. Keep participant identity and consent records in the approved study channel.

- **U10 keyboard only.** Ask the participant to open the overview, go to a question using the grid, bypass the grid, cancel the dialog, and use the first-unanswered action. Observe focus visibility and where focus returns. Ask the participant to demonstrate how they reach any of the 33 questions.
- **U11 screen reader.** On an actual supported VoiceOver or NVDA setup, listen for the question position, current marker, three answer states, timer milestone and submission warning. Check how the pending-save guard and an unsuccessful retry are conveyed.
- **U12 physical devices and zoom.** Repeat overview, answering, bypass and cancellation on a physical phone in both orientations. Use browser-toolbar zoom on desktop and check for clipping, horizontal scrolling and any controls obscured by the dialog.
- **U13 German comprehension.** Ask German-speaking participants to explain when an answer is saved, what happens after final submission, and how to resume following a connection failure. Record their interpretation and any help needed.

Human keyboard testing, screen-reader testing, physical-device testing and German comprehension are **NOT RUN** for this revision. H10 remains **OPEN**.

## Walkthroughs

| Scenario | Task and role | Expected observation | Device and input to record |
| --- | --- | --- | --- |
| U03–U04 | Candidate prepares the Berlin form, starts explicitly, changes answers, reloads, closes and reopens the browser | Preparation has no timer or question content. The server starts the time window, and the same attempt and confirmed answers resume. | Desktop browser, pointer or keyboard |
| U05 | Candidate loses the connection while saving, after commit and before acknowledgement, or near the deadline. Reconnect, retry, and try changing the same answer in two tabs. | The interface distinguishes pending, confirmed, and stale work. A retry preserves the operation identity. Expired writes are denied and the server's latest answer is never silently overwritten. | Desktop browser, record connection intervention and timing |
| U10 | Keyboard-only candidate signs in, accepts an invitation, reaches an answer, changes it, reviews unanswered items, opens and cancels the confirmation, submits, returns to the dashboard and signs out | Visible focus, logical order, reachable controls, focus restoration after cancel and an intelligible submission state | Browser/version, keyboard only |
| U11 | Screen-reader candidate follows the same core flow and exercises a retry | Labels, current question, answer state, timer thresholds, save state and withheld results are understandable without sighted help | Record actual screen reader, version, browser, OS and input |
| U12 | Candidate completes the flow on a physical phone and checks a zoomed desktop viewport | Questions, timer, controls, confirmation and account help fit the viewport and remain usable | Record physical model, OS, browser, zoom and orientation |
| U13 | Candidate tries wrong credentials, expired invitation or recovery, an unavailable auth service and a withheld result | German messages distinguish retry, wait, sign in again, expired attempt and contacting the institution. No unapproved contact address is displayed. | Browser/device and input method |
| Release and revocation | Institution operator reviews, releases and revokes the synthetic result. Candidate revisits the result after each change. | Review precedes release. Candidate cannot see the score before release or after revocation. Practice wording and the certificate boundary remain clear. | Separate institution and candidate sessions |

Copy one row per observed task:

| Task | Role | Expected behavior | Browser and device | Input and assistive technology | Observed result | Severity | Safe evidence reference | Retest commit | Observer status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| | | | | | | | | | |

Record confusion, assistance and unsuccessful steps as observed. Use synthetic data in screenshots or notes and keep credentials and answer-bearing captures private. Record human findings only after the authorized session.

## E05B automated accessibility preflight

This development follow-up adds axe-core **4.11.0**, pinned in the isolated
`infra/browser-tool` manifest and lockfile alongside the unchanged Playwright
1.56.1. It is not a production dependency. The Browser suite audits the full
rendered document against the WCAG 2 A/AA, 2.1 A/AA and 2.2 AA rule tags, without
excluding nodes or disabling individual rules. Additional checks reject duplicate
DOM IDs and missing or ambiguous `aria-labelledby` / `aria-describedby` references.
An intentionally unnamed synthetic button proves that the audit detects the
`button-name` rule; the control is removed before continuing the real journey.

Only fixed state names, rule identifiers, severity and counts leave the audit.
Axe HTML, selectors, accessible names, answers, account/attempt identifiers and
request details are not emitted. The existing private LiD Playwright project
continues with tracing, screenshots and video disabled. Existing credential-log
and redirect negative controls remain required.

| State                        | New automated evidence; existing contracts retained                                                                                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| German login and preparation | Audit named inputs, state selection, preparation and ready-to-start pages on an authenticated synthetic assignment.                                                                                                                                                      |
| Started answers              | Audit the answer group and its description references; require focus on the current question and a named countdown timer.                                                                                                                                                |
| Overview                     | Audit all 33 question buttons and current-question semantics at desktop, 320 CSS pixels and 200% CSS zoom in a 640-pixel viewport; require no horizontal document overflow.                                                                                              |
| Pending and failed save      | Hold the real answer request, audit pending feedback, return a synthetic 503 and audit the failure/retry control. No false confirmed status is accepted.                                                                                                                 |
| Retry and interruption       | Require the explicit retry's HTTP 200 and confirmed feedback; separately audit German offline feedback and recovery. Reconnect may legitimately replay pending work automatically.                                                                                       |
| Timer milestone              | Extend the existing controlled display-clock journey with an audit after the five-minute announcement; the authoritative server timer remains untouched.                                                                                                                 |
| Submission dialog            | Audit its name/description, initial cancellation focus, Escape dismissal and restored trigger focus. Existing complete grid traversal, bypass and cancellation tests remain intact.                                                                                      |
| Results and outage           | Extend the existing real review/release journey with withheld/available result audits, a held-result 503 and successful retry; audit initial loading and runtime outage in the existing fault-injection journey. English result/disclosure semantics remain intentional. |

### E05B-01 countdown semantics: red before green

The existing `<time aria-label="…">` did not expose a countdown `timer` role.
Axe reported an incomplete `aria-prohibited-attr` check: the label was not well
supported on `time` without a valid explicit role. A separate synthetic HTML
probe reproduced that exact warning without participant data. The newly added
real-service Browser assertion for a named German `timer` failed before the UI
change because no such role was exposed.

The correction adds only `role="timer"` and `aria-live="off"` to the existing
countdown in `runtime-ux.tsx`. This component owns the rendered timer, so that
small presentation change is outside the suggested page file but within the
accessibility scope. No timer calculation, deadline, callback, scoring, writer,
outbox, session, submission or release logic changes. The separate polite,
atomic milestone region remains unchanged. This follows the
[WAI-ARIA timer semantics](https://www.w3.org/TR/wai-aria-1.2/#timer).

The same focused journey then passed twice. It requires the named timer and its
`off` live setting, and refuses unresolved `aria-prohibited-attr` checks. The
unsupported-name warning disappeared. Other incomplete checks are recorded for
manual review; an automated subset PASS does not make those checks pass.

### Execution boundaries and preserved observations

The private local execution uses freshly owned, labelled PostgreSQL, Redis and
guarded MinIO resources, synthetic users and generated credentials. The native
ARM64 cache profile is recorded separately from hosted amd64 acquisition and
security evidence. A private host adapter checks the exact cached PostgreSQL
image while retaining the existing full-container-ID, database, label, port and
mount guards. It is not a repository or CI change. Local resource receipts record
cleanup and remaining owned resources. Protected editorial, incident, demo/UAT,
production databases and live volumes are not targets.

Preserved initial observations include private harness setup failures, a new-test
reconnect/retry ordering error, and a new-test assumption that an offline submit
trigger must be disabled. Existing behavior permits opening the confirmation
dialog offline; this audit does not invent a new submission contract. Those
fixture corrections are distinct from the reproduced countdown-semantics issue.
No existing security assertion was removed and no arbitrary sleep, longer
assertion timeout, automatic takeover or application guard relaxation was added.

Local implementation verification passed 310 Web tests, ESLint, Prettier,
TypeScript and the production build. The complete Browser suite passed **61
journeys with zero skips**, including the new audit and existing security,
role-boundary, writer, recovery and expiry cases. The focused corrected audit
passed twice. The credential-log harness detected its unsafe control and retained
zero public upload files. A read-only query of the newly owned PostgreSQL database
confirmed one applied `0045_lid_writer_fencing` head and pgvector. Owned-resource
cleanup receipts reported zero remaining resources.

Fresh exact-head hosted results and artifact hashes are recorded separately in the
accompanying implementation/custody report. PR-head results do not prove a future merge.
Required integration skips remain distinct from optional general-suite skips.

### Remaining human evidence and authority

The modal-dialog audit can return an incomplete `color-contrast` check. Its rule
identifier remains visible for human investigation; it is not suppressed or
reported as verified. CSS zoom is a reflow simulation, not browser-toolbar zoom.
Actual keyboard-only participant sessions, NVDA/VoiceOver, physical devices,
contrast/comprehension review and browser-toolbar zoom are **NOT RUN**. H10 stays
**OPEN**, and this automated preflight does not certify WCAG conformance.

R96-01 formal disposition, PR #96/#97 review exceptions, other formal security
findings, P1 acceptance, H10, historical review exceptions, O02 production
verification, O03 operational verification, PR #60 P2 and E02A-S1 remain **OPEN**.
E03A remains **BLOCKED**. Historical causes remain **UNRESOLVED**. Production
readiness is **NO**; pilot launch is **NOT AUTHORIZED**. No reviewer appointment,
human approval, formal closure or retrospective pre-merge review is recorded.
