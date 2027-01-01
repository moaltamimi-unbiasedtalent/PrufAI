"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { useAuth } from "../../../lib/auth";
import {
  assessmentApi,
  canScoreAttempt,
  type AssignmentInspection,
} from "../assessment-api";
import { assignmentReference, readInspection } from "./inspection-read";

const messages = {
  denied:
    "Your account is not permitted to inspect these assignments. Contact your institution administrator.",
  offline:
    "The connection was interrupted. Check your connection and retry assignments.",
  unavailable:
    "Assignments are temporarily unavailable. Retry in a moment. If this continues, contact support.",
  invalid:
    "The assignment list could not be verified. Retry assignments. If this continues, contact support.",
  score: "Scoring could not be confirmed. Reload before retrying.",
};

export default function InstitutionOverviewPage() {
  const listId = useId();
  const { organisationId, permissions, user } = useAuth();
  const [assignments, setAssignments] = useState<AssignmentInspection[]>([]);
  const [message, setMessage] = useState("Loading institution assignments…");
  const [error, setError] = useState<keyof typeof messages | null>(null);
  const refresh = useRef<HTMLButtonElement>(null);
  const [reload, setReload] = useState(0);
  const [scoring, setScoring] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [loadedProjection, setLoadedProjection] = useState<string | null>(null);
  const allowed = permissions.includes("exam_assignment.read");
  const projectionKey =
    allowed && organisationId && user
      ? JSON.stringify([organisationId, user.id, [...permissions].sort()])
      : null;
  const currentProjection = useRef(projectionKey);
  currentProjection.current = projectionKey;

  useEffect(() => {
    setScoring(null);
    setActionMessage(null);
  }, [projectionKey]);

  useEffect(() => {
    let cancelled = false;
    setAssignments([]);
    setLoadedProjection(null);
    setError(null);
    if (!organisationId || !projectionKey) {
      setMessage(
        "Select an active institution with assignment inspection permission.",
      );
      return;
    }
    setMessage("Loading institution assignments…");
    void readInspection(organisationId).then((rows) => {
      if (cancelled || currentProjection.current !== projectionKey) return;
      if (typeof rows === "string") {
        setMessage("");
        setActionMessage(null);
        setError(rows);
        return;
      }
      setAssignments(rows);
      setLoadedProjection(projectionKey);
      setMessage(
        rows.length
          ? reload
            ? "Assignments refreshed."
            : ""
          : "No assignments are available in this institution.",
      );
    });
    return () => {
      cancelled = true;
    };
  }, [projectionKey, organisationId, reload]);

  useEffect(() => {
    if (
      !projectionKey ||
      loadedProjection !== projectionKey ||
      document.activeElement !== document.body ||
      !assignments.length
    )
      return;
    const target = window.location.hash.slice(1);
    if (!target.startsWith("attempt-")) return;
    const section = document.getElementById(target);
    section?.scrollIntoView({ block: "start" });
    section?.focus({ preventScroll: true });
  }, [assignments, loadedProjection, projectionKey]);

  async function score(attemptId: string) {
    const attempt = assignments
      .flatMap((row) => row.attempts)
      .find((row) => row.id === attemptId);
    if (
      !organisationId ||
      !projectionKey ||
      loadedProjection !== projectionKey ||
      !attempt ||
      !canScoreAttempt(attempt, permissions) ||
      scoring
    )
      return;
    setScoring(attemptId);
    setError(null);
    setActionMessage(null);
    try {
      const run = await assessmentApi.score(organisationId, attemptId);
      if (currentProjection.current !== projectionKey) return;
      setActionMessage(
        `Scoring run ${run.id} completed with state ${run.status}. Inspect the persisted result below before requesting human review.`,
      );
      setReload((value) => value + 1);
    } catch {
      if (currentProjection.current === projectionKey) setError("score");
    } finally {
      if (currentProjection.current === projectionKey) setScoring(null);
    }
  }

  function refreshAssignments() {
    setActionMessage(null);
    setReload((value) => value + 1);
  }

  return (
    <section>
      {permissions.includes("membership.manage") && (
        <p>
          <Link href="/institution/enrollment">Person zur Übung einladen</Link>
        </p>
      )}
      <h1>Institution inspection</h1>
      {permissions.includes("exam_assignment.manage") &&
        permissions.includes("exam.read") &&
        permissions.includes("membership.read") && (
          <p>
            <Link href="/institution/assignments">
              Assign a practice assessment →
            </Link>
          </p>
        )}
      <p>
        Inspect assigned exams, candidate attempt status, and persisted result
        versions.
      </p>
      <p>
        Result status and outcome below come directly from the governed API.
      </p>
      {message && <p role="status">{message}</p>}
      {actionMessage && loadedProjection === projectionKey && (
        <p role="status">{actionMessage}</p>
      )}
      <p>
        <button ref={refresh} type="button" onClick={refreshAssignments}>
          Refresh assignments
        </button>
      </p>
      {error && (
        <div role="alert">
          <p>{messages[error]}</p>
          {error !== "denied" && (
            <button
              type="button"
              onClick={(event) => {
                // Move focus before Retry disappears. Never reclaim it when the read finishes.
                if (document.activeElement === event.currentTarget)
                  refresh.current?.focus();
                refreshAssignments();
              }}
            >
              Retry assignments
            </button>
          )}
        </div>
      )}
      <ul
        aria-label="Institution exam assignments"
        style={{ padding: 0, listStyle: "none" }}
      >
        {(projectionKey && loadedProjection === projectionKey
          ? assignments
          : []
        ).map((assignment, index) => (
          <li
            key={assignmentReference(assignment.id) ?? index}
            style={{ marginTop: "1rem" }}
          >
            <article
              aria-labelledby={`${listId}-exam-${index} ${listId}-reference-${index}`}
              style={{
                background: "white",
                border: "1px solid #dce2ee",
                borderRadius: "0.5rem",
                padding: "1.25rem",
              }}
            >
              <h2 id={`${listId}-exam-${index}`}>
                {assignment.exam_name ?? "Exam assignment"}
              </h2>
              <p
                id={`${listId}-reference-${index}`}
                style={{ overflowWrap: "anywhere" }}
              >
                <strong>Assignment reference:</strong>{" "}
                {assignmentReference(assignment.id) ?? "Unavailable"}
              </p>
              <p>
                <strong>Candidate:</strong>{" "}
                {assignment.candidate_name ?? assignment.candidate_user_id}
              </p>
              <p>
                <strong>Exam version:</strong>{" "}
                {assignment.exam_version_label ?? "Unavailable"}
              </p>
              <p>
                <strong>Assignment:</strong> {assignment.status} ·{" "}
                {assignment.attempts.length} of {assignment.maximum_attempts}{" "}
                attempts used
              </p>
              {!assignment.attempts.length && (
                <p>The candidate has not prepared an attempt yet.</p>
              )}
              {assignment.attempts.map((attempt) => (
                <section
                  key={attempt.id}
                  id={`attempt-${attempt.id}`}
                  tabIndex={-1}
                  aria-label={`Attempt ${attempt.attempt_number}`}
                  style={{
                    borderTop: "1px solid #dce2ee",
                    paddingTop: "0.8rem",
                  }}
                >
                  <h3>
                    Attempt {attempt.attempt_number}: {attempt.status}
                  </h3>
                  {attempt.scoring_readiness?.has_speaking && (
                    <section aria-label="Speaking scoring readiness">
                      <h4>
                        Speaking scoring readiness:{" "}
                        {attempt.scoring_readiness.state}
                      </h4>
                      {attempt.scoring_readiness.components.map((component) => (
                        <p key={component.binding_id}>
                          {component.skill}: {component.status}
                          {component.assessment_version_id && (
                            <>
                              {" "}
                              · assessment version{" "}
                              {component.assessment_version_id}
                            </>
                          )}
                        </p>
                      ))}
                      {attempt.scoring_readiness.reasons.length > 0 && (
                        <ul>
                          {attempt.scoring_readiness.reasons.map(
                            (reason, index) => (
                              <li
                                key={`${reason.binding_id ?? "attempt"}:${reason.code}:${index}`}
                              >
                                {reason.message}
                              </li>
                            ),
                          )}
                        </ul>
                      )}
                      {!attempt.scoring_readiness.can_score && (
                        <p>
                          Complete the required human assessment decisions
                          before creating a current Speaking result. Historical
                          results remain available according to their release
                          status.
                        </p>
                      )}
                    </section>
                  )}
                  {attempt.result ? (
                    <div>
                      <p>
                        <strong>
                          Result version {attempt.result.version_number}:
                        </strong>{" "}
                        {attempt.result.status}
                      </p>
                      <p>
                        <strong>Raw score:</strong>{" "}
                        {attempt.result.raw_awarded_points ?? "Pending"} /{" "}
                        {attempt.result.raw_maximum_points}
                      </p>
                      <p>
                        <strong>Outcome:</strong>{" "}
                        {attempt.result.outcome ?? "Not determined"}
                      </p>
                      <details>
                        <summary>Version provenance</summary>
                        <dl>
                          <dt>Result ID</dt>
                          <dd>{attempt.result.id}</dd>
                          <dt>Version ID</dt>
                          <dd>{attempt.result.version_id}</dd>
                          <dt>Checksum</dt>
                          <dd style={{ overflowWrap: "anywhere" }}>
                            {attempt.result.checksum}
                          </dd>
                        </dl>
                      </details>
                      {permissions.includes("result.read") && (
                        <p>
                          <Link
                            href={`/institution/results/${attempt.result.id}`}
                          >
                            Inspect score, review and release →
                          </Link>
                        </p>
                      )}
                    </div>
                  ) : (
                    <p>
                      No result is available to this account for this attempt.
                    </p>
                  )}
                  {canScoreAttempt(attempt, permissions) && (
                    <p>
                      {attempt.result?.status === "INCOMPLETE" && (
                        <span>
                          This result is incomplete. Complete the required
                          assessment approval, then run scoring again; earlier
                          evidence is retained.{" "}
                        </span>
                      )}
                      <button
                        disabled={scoring !== null}
                        onClick={() => void score(attempt.id)}
                      >
                        {scoring === attempt.id
                          ? "Scoring submitted attempt…"
                          : attempt.result?.status === "INCOMPLETE"
                            ? "Rescore incomplete attempt"
                            : "Score submitted attempt"}
                      </button>
                    </p>
                  )}
                </section>
              ))}
            </article>
          </li>
        ))}
      </ul>
    </section>
  );
}
