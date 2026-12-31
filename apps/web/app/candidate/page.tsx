"use client";

import Link from "next/link";
import React, { useEffect, useRef, useState } from "react";
import { candidateApi, type CandidateAssignment } from "./api";

function availabilityLabel(
  assignment: CandidateAssignment,
  now: number,
): string {
  const latest = assignment.attempts.at(-1);
  if (latest?.status === "READY" && assignment.lid_practice) return "Prepared";
  if (latest?.status === "IN_PROGRESS") return "In progress";
  if (latest?.status === "SUBMITTED") return "Submitted";
  if (latest?.status === "EXPIRED") return "Expired";
  if (["CANCELLED", "EXPIRED", "COMPLETED"].includes(assignment.status)) {
    return assignment.status[0] + assignment.status.slice(1).toLowerCase();
  }
  if (
    assignment.available_from &&
    Date.parse(assignment.available_from) > now
  ) {
    return "Not yet available";
  }
  if (
    assignment.available_until &&
    Date.parse(assignment.available_until) <= now
  ) {
    return "Expired";
  }
  return "Available";
}

function actionFor(
  assignment: CandidateAssignment,
): { label: string; href: string } | { label: string; disabled: true } {
  const latest = assignment.attempts.at(-1);
  const route = assignment.lid_practice
    ? "/candidate/exams/de-"
    : "/candidate/exams/";
  if (latest?.status === "READY" && assignment.lid_practice)
    return {
      label: "Continue preparation",
      href: `${route}${latest.id}`,
    };
  if (latest?.status === "IN_PROGRESS")
    return { label: "Resume", href: `${route}${latest.id}` };
  if (latest?.status === "SUBMITTED")
    return {
      label: "View submitted state",
      href: `${route}${latest.id}`,
    };
  if (latest?.status === "EXPIRED") return { label: "Expired", disabled: true };
  if (assignment.status === "CANCELLED")
    return { label: "Cancelled", disabled: true };
  return {
    label: "Prepare exam",
    href: `${route}assignment-${assignment.id}`,
  };
}

export default function CandidatePage() {
  const [list, setList] = useState<"loading" | "error" | CandidateAssignment[]>(
    "loading",
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const retry = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (list !== "loading") return;

    // AppShell remounts this page on account or organisation changes.
    // Ignore late completions even if the response was already being parsed.
    const controller = new AbortController();
    const { signal } = controller;
    void candidateApi
      .assignments(signal)
      .then((rows) => {
        if (!signal.aborted) setList(Array.isArray(rows) ? rows : "error");
      })
      .catch(() => {
        if (!signal.aborted) setList("error");
      });
    return () => controller.abort();
  }, [list]);

  useEffect(() => {
    if (
      list === "error" &&
      document.visibilityState === "visible" &&
      document.activeElement === heading.current
    )
      retry.current?.focus();
  }, [list]);

  const assignments = Array.isArray(list) ? list : [];

  return (
    <main style={{ maxWidth: 960, margin: "0 auto", padding: "3rem 1.5rem" }}>
      <p style={{ letterSpacing: "0.08em", textTransform: "uppercase" }}>
        Candidate
      </p>
      <h1>My exams</h1>
      <p>
        Only assignments belonging to the authenticated candidate are shown.
      </p>
      <p>
        <Link href="/candidate/results">View released results</Link>
      </p>
      <section
        aria-labelledby="assignment-heading"
        style={{ marginTop: "2rem" }}
      >
        <h2 id="assignment-heading" ref={heading} tabIndex={-1}>
          Assignments
        </h2>
        {list === "error" ? (
          <>
            <p role="alert">
              Assignments are unavailable right now. Check your connection and
              try again.
            </p>
            <button
              type="button"
              ref={retry}
              onClick={() => {
                heading.current?.focus();
                setList("loading");
              }}
            >
              Retry loading assignments
            </button>
          </>
        ) : (
          <p role="status">
            {list === "loading"
              ? "Loading assignments…"
              : list.length === 0
                ? "No assignments are currently available."
                : list.length === 1
                  ? "1 assignment loaded."
                  : `${list.length} assignments loaded.`}
          </p>
        )}
        <ul aria-label="Candidate exam assignments">
          {assignments.map((assignment) => {
            const action = actionFor(assignment);
            const status = availabilityLabel(assignment, Date.now());
            const title = assignment.lid_practice?.title ?? "Exam assignment";
            return (
              <li key={assignment.id} style={{ marginTop: "1rem" }}>
                <article aria-labelledby={`assignment-${assignment.id}`}>
                  <h3 id={`assignment-${assignment.id}`}>{title}</h3>
                  <p>Status: {status}</p>
                  <p>
                    Attempts: {assignment.attempts.length} of{" "}
                    {assignment.maximum_attempts} used
                  </p>
                  <p>
                    Availability:{" "}
                    {assignment.available_from
                      ? new Date(assignment.available_from).toLocaleString()
                      : "Now"}
                    {assignment.available_until
                      ? ` — ${new Date(assignment.available_until).toLocaleString()}`
                      : ""}
                  </p>
                  {"href" in action ? (
                    <Link href={action.href}>
                      {action.label} for{" "}
                      {assignment.lid_practice?.title ?? "exam assignment"}
                    </Link>
                  ) : (
                    <button type="button" disabled>
                      {action.label}
                    </button>
                  )}
                </article>
              </li>
            );
          })}
        </ul>
      </section>
    </main>
  );
}
