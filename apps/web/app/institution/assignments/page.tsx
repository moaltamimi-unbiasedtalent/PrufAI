"use client";

import Link from "next/link";
import React, { FormEvent, useEffect, useRef, useState } from "react";
import { useAuth } from "../../../lib/auth";
import {
  assessmentApi,
  AssessmentApiError,
  type AssignmentOptions,
} from "../assessment-api";
import css from "../assessment.module.css";

type Outcome =
  | "editing"
  | "optionsUnavailable"
  | "saving"
  | "unconfirmed"
  | "denied"
  | "invalid"
  | { id: string };

export default function AssignAssessmentPage() {
  const { organisationId, permissions } = useAuth();
  const [options, setOptions] = useState<AssignmentOptions | null>(null);
  const [candidateId, setCandidateId] = useState("");
  const [examId, setExamId] = useState("");
  const [outcome, setOutcome] = useState<Outcome>("editing");
  const submitted = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const canInspect = permissions.includes("exam_assignment.read");
  const locked = outcome !== "editing";
  const created = typeof outcome === "object" ? outcome.id : null;
  const [reload, setReload] = useState(0);
  const allowed = [
    "exam_assignment.manage",
    "exam.read",
    "membership.read",
  ].every((key) => permissions.includes(key));
  useEffect(() => {
    let cancelled = false;
    setOptions(null);
    setOutcome("editing");
    submitted.current = false;
    setCandidateId("");
    setExamId("");
    if (!organisationId || !allowed) return;
    void assessmentApi
      .options(organisationId)
      .then((value) => {
        if (!cancelled) setOptions(value);
      })
      .catch(() => {
        if (!cancelled) setOutcome("optionsUnavailable");
      });
    return () => {
      cancelled = true;
    };
  }, [allowed, organisationId, reload]);
  const exams =
    options?.exam_versions.filter(
      (exam) => exam.classification === "PRACTICE",
    ) ?? [];
  const selected = exams.find((exam) => exam.id === examId);
  useEffect(() => {
    // Let staff keep focus if they moved elsewhere while the write was pending.
    if (
      document.activeElement === document.body ||
      document.activeElement === heading.current
    )
      feedback.current?.focus();
  }, [outcome]);

  function chooseAgain() {
    heading.current?.focus();
    setOptions(null);
    setOutcome("editing");
    setReload((value) => value + 1);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (
      !organisationId ||
      !allowed ||
      !candidateId ||
      !selected ||
      locked ||
      submitted.current
    )
      return;
    // A second submit can arrive before React disables the controls.
    // Only loading fresh choices can unlock this form again.
    submitted.current = true;
    setOutcome("saving");
    try {
      const result = await assessmentApi.assign(
        organisationId,
        candidateId,
        selected.id,
      );
      if (
        result?.status === "ASSIGNED" &&
        typeof result.id === "string" &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(result.id)
      ) {
        setOutcome({ id: result.id });
      } else {
        setOutcome("unconfirmed");
      }
    } catch (cause) {
      const status = cause instanceof AssessmentApiError ? cause.status : null;
      if (status === 401 || status === 403) setOutcome("denied");
      else if (status === 422 || status === 409) setOutcome("invalid");
      else setOutcome("unconfirmed");
    }
  }
  return (
    <section style={{ overflowWrap: "anywhere" }}>
      {canInspect && (
        <p>
          <Link href="/institution/overview">← Institution inspection</Link>
        </p>
      )}
      <h1 tabIndex={-1} ref={heading}>
        Assign a practice assessment
      </h1>
      <p>
        Select an active candidate and an existing deliverable practice exam.
        The assignment pins the exact published exam version; it does not create
        questions, answers or a result.
      </p>
      {!allowed || !organisationId ? (
        <p className={css.error} role="alert">
          Assignment management, exam read and membership read permissions in an
          active institution are required.
        </p>
      ) : (
        <>
          {!options && outcome === "editing" && (
            <p role="status">
              Loading active candidates and deliverable exams…
            </p>
          )}
          {options && (!options.candidates.length || !exams.length) && (
            <p className={css.notice}>
              No active candidate or deliverable PRACTICE exam is available in
              this institution. No synthetic success is substituted.
            </p>
          )}
          {options && options.candidates.length > 0 && exams.length > 0 && (
            <form
              className={`${css.form} ${css.card}`}
              style={{ gridTemplateColumns: "minmax(0, 1fr)" }}
              onSubmit={(event) => void submit(event)}
            >
              <label>
                Candidate
                <select
                  required
                  value={candidateId}
                  disabled={locked}
                  style={{ minWidth: 0 }}
                  onChange={(event) => setCandidateId(event.target.value)}
                >
                  <option value="">Select an active candidate</option>
                  {options.candidates.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.display_name ?? candidate.id}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Practice exam version
                <select
                  required
                  value={examId}
                  disabled={locked}
                  style={{ minWidth: 0 }}
                  onChange={(event) => setExamId(event.target.value)}
                >
                  <option value="">Select a deliverable practice exam</option>
                  {exams.map((exam) => (
                    <option key={exam.id} value={exam.id}>
                      {exam.exam_name} · {exam.version_label} · {exam.status}
                    </option>
                  ))}
                </select>
              </label>
              {selected && (
                <div className={css.notice}>
                  <p>Classification: {selected.classification}</p>
                  <p>Exact exam version: {selected.id}</p>
                  <p>
                    Standard Pack version: {selected.standard_pack_version_id}
                  </p>
                  <p>This assignment permits one attempt.</p>
                  {selected.lid_practice && (
                    <p>
                      {selected.lid_practice.title} uses original synthetic
                      questions. The candidate selects the practice Bundesland.
                      Official recognition and certification are unavailable.
                    </p>
                  )}
                </div>
              )}
              <button disabled={locked || !candidateId || !selected}>
                {created
                  ? "Assessment assigned"
                  : outcome === "saving"
                    ? "Assigning assessment…"
                    : "Assign assessment"}
              </button>
            </form>
          )}
          {outcome === "saving" && <p role="status">Saving the assignment…</p>}
          {locked && outcome !== "saving" && (
            <div
              ref={feedback}
              tabIndex={-1}
              className={created ? css.notice : css.error}
              role={created ? "status" : "alert"}
            >
              {created && (
                <>
                  <p>
                    Assessment assigned. The candidate can now open it in My
                    exams.
                  </p>
                  <p>Assignment reference: {created}</p>
                </>
              )}
              {outcome === "optionsUnavailable" && (
                <p>
                  Assignment options are unavailable. Check your connection and
                  reload the options.
                </p>
              )}
              {outcome === "invalid" && (
                <p>
                  The selection was refused. Reload the options and check the
                  candidate and exam version.
                </p>
              )}
              {outcome === "denied" && (
                <p>
                  You do not have permission to make this assignment. Contact
                  your institution administrator.
                </p>
              )}
              {outcome === "unconfirmed" && (
                <>
                  <p>
                    <strong>Assignment not confirmed.</strong> It may already
                    exist.
                  </p>
                  <p>
                    {canInspect
                      ? "Check existing assignments for this candidate and exam version before assigning again. If unsure, ask your institution administrator."
                      : "Ask an authorised member of staff at your institution to check the candidate and exam version before assigning again."}
                  </p>
                </>
              )}
              {outcome !== "denied" && (
                <div className={css.actions}>
                  {canInspect && (created || outcome === "unconfirmed") && (
                    <Link href="/institution/overview">
                      Inspect existing assignments
                    </Link>
                  )}
                  <button type="button" onClick={chooseAgain}>
                    {created
                      ? "Assign another assessment"
                      : outcome === "unconfirmed"
                        ? "Choose again after checking"
                        : "Reload assignment options"}
                  </button>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
