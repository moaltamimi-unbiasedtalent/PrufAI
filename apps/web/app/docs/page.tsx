import Link from "next/link";
import { notFound } from "next/navigation";
import { developmentDemoEnabled } from "../../lib/demo";
import { OfflinePrivacyCheck } from "./offline-check";

// Existing runbooks at the verified baseline; these links grant no authority.
const runbook = (name: string) =>
  `https://github.com/moaltamimi-unbiasedtalent/PrufAI/blob/5f0c51ebc4df5f50e5b96a0a79e939766ff43e3d/docs/${name}`;

export default function DemoDocsPage() {
  if (
    !developmentDemoEnabled(
      process.env.NODE_ENV,
      process.env.PRUFAI_DEMO_ENABLED,
    )
  )
    notFound();
  return (
    <main
      style={{
        maxWidth: 800,
        margin: "3rem auto",
        padding: "1.5rem",
        fontFamily: "Arial, sans-serif",
      }}
    >
      <p>Development operator guide</p>
      <h1>Local walkthrough guide</h1>
      <p style={{ maxWidth: "720px", lineHeight: 1.6 }}>
        Use only an explicitly prepared synthetic development workspace. The
        seed provides original practice fixtures, not completed Writing or
        Speaking assessments, approved providers or official exam content. Setup
        and account details are in <code>docs/local-demo.md</code> in this
        checkout.
      </p>
      <section aria-labelledby="demo-accounts">
        <h2 id="demo-accounts">Demo accounts</h2>
        <ul>
          <li>
            <code>candidate@demo.prufai.local</code> — assigned original reading
            practice.
          </li>
          <li>
            <code>golden.candidate@demo.prufai.local</code> — fresh objective
            journey; staff assign the Golden B1 exam first.
          </li>
          <li>
            <code>history@demo.prufai.local</code> — existing submitted
            objective example for inspection.
          </li>
          <li>
            <code>admin@demo.prufai.local</code> — institution assignments and
            authorized governance.
          </li>
          <li>
            <code>reviewer@demo.prufai.local</code> — institution exam manager
            and assessment/result review.
          </li>
          <li>
            <code>platform.admin@demo.prufai.local</code> — Control Centre; no
            tenant membership or impersonation.
          </li>
          <li>
            <code>writing.candidate@demo.prufai.local</code> — human Writing
            journey.
          </li>
          <li>
            <code>audio.candidate@demo.prufai.local</code> — recorded-audio
            evidence fixture.
          </li>
          <li>
            <code>speaking.candidate@demo.prufai.local</code> — human Speaking
            assessment fixture.
          </li>
          <li>
            <code>speaking.results.candidate@demo.prufai.local</code> — human
            Speaking through result release.
          </li>
        </ul>
        <p>
          Ask the local operator for the password configured when preparing the
          synthetic accounts. Sign out before changing accounts; browser tabs
          share a session. A seed rerun preserves existing work and does not
          reset a submitted attempt.
        </p>
        <p>
          Additional pending, cross-tenant, transcription and AI execution
          fixtures are documented in the setup runbook. Their presence does not
          prove execution availability or grant permissions.
        </p>
        <p>
          <strong>Synthetic data only:</strong> never reuse development
          credentials elsewhere.
        </p>
      </section>
      <section aria-labelledby="objective-practice">
        <h2 id="objective-practice">Original objective practice</h2>
        <p>
          This objective-only walkthrough can use explicit development memory
          storage. That configuration is not durable recorded-audio evidence.
        </p>
        <ol>
          <li>
            Institution staff assign Golden B1 practice to the fresh golden
            candidate, or use the basic candidate’s existing assignment.
          </li>
          <li>
            Candidate: prepare and start the exam, answer, wait for server
            confirmation, reload/resume, then submit.
          </li>
          <li>
            Institution staff score the submitted attempt and inspect its exact
            result version.
          </li>
          <li>
            Complete human result review and approval, then explicitly release
            the result. Issue its practice Statement of Results separately.
          </li>
          <li>
            Candidate: inspect released results. Submission and scoring alone do
            not disclose the private outcome.
          </li>
        </ol>
      </section>
      <section aria-labelledby="human-writing">
        <h2 id="human-writing">Governed human Writing</h2>
        <ol>
          <li>
            Admin: inspect the exact Writing rubric and request review. A
            different authorized human approves it; publish the approved rubric.
          </li>
          <li>
            Admin: create the practice assignment for the human Writing
            candidate.
          </li>
          <li>
            Candidate: prepare/start, write, save confirmed response revisions,
            reload/resume and submit.
          </li>
          <li>
            Assessor: inspect the submitted response and published rubric, enter
            every HUMAN criterion and submit the assessment for review.
          </li>
          <li>
            A different authorized reviewer approves the exact assessment.
            Continue through scoring and independent human result review,
            approval and explicit release; statement issuance is separate.
          </li>
        </ol>
        <p>
          Writing does not require an AI proposal or audio. Follow the{" "}
          <a href={runbook("integrated-writing.md")}>
            integrated human Writing runbook
          </a>
          .
        </p>
      </section>
      <section aria-labelledby="human-speaking">
        <h2 id="human-speaking">Private-audio human Speaking</h2>
        <p>
          Recorded audio requires separately configured private S3-compatible
          storage and supported media validation. A flag, configured endpoint or
          seeded fixture is not a successful storage or microphone check.
        </p>
        <ol>
          <li>
            Complete the exact Speaking rubric’s request, separate human
            approval and publication; assign the appropriate Speaking practice
            exam.
          </li>
          <li>
            Candidate: prepare/start, record supported audio, finalize it,
            replay, attach the verified asset to the response, save and submit.
          </li>
          <li>
            Assessor: listen to the original audio and submit HUMAN criteria and
            bounded evidence spans. A different reviewer approves the
            assessment.
          </li>
          <li>
            For the Speaking-results fixture, check scoring readiness, score,
            complete independent result review/approval and explicitly release.
            The candidate then inspects the practice result and separately
            issued statement.
          </li>
        </ol>
        <p>
          Use the{" "}
          <a href={runbook("recorded-audio.md")}>
            private recorded-audio setup
          </a>
          ,{" "}
          <a href={runbook("speaking-human-foundation.md")}>
            human Speaking assessment runbook
          </a>{" "}
          and{" "}
          <a href={runbook("integrated-speaking-results.md")}>
            Speaking-results runbook
          </a>
          . Physical microphone, device and accessibility acceptance remain
          separate.
        </p>
      </section>
      <section aria-labelledby="execution-boundaries">
        <h2 id="execution-boundaries">Execution and approval boundaries</h2>
        <p>
          Transcription and AI proposals require separately approved/configured
          workers and providers. Neither a technical fixture nor an implemented
          worker establishes a running executor, genuine recognition or
          assessment quality. Follow the{" "}
          <a href={runbook("transcription-execution.md")}>
            governed transcription runbook
          </a>
          ; no provider or worker is started by this guide.
        </p>
        <p>
          Role permissions and two-human workflow controls remain authoritative.
          Switching synthetic accounts is not independent human acceptance. No
          official certification authority is granted. H10 remains OPEN; E03A
          remains BLOCKED. Production readiness is NO. Pilot launch is NOT
          AUTHORIZED.
        </p>
      </section>
      <OfflinePrivacyCheck />
      <p>
        <Link href="/">← Back to workspace</Link>
      </p>
    </main>
  );
}
