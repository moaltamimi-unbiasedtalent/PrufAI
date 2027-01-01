"use client";

import Link from "next/link";
import React, { useEffect, useRef, useState } from "react";
import { candidateApi, type CandidateAssignment } from "./api";
import { useAssignmentViews } from "./use-assignment-views";

function LocalTime({ ms }: { ms: number }) {
  const date = new Date(ms);
  return (
    <time dateTime={date.toISOString()}>
      {date.toLocaleString(undefined, { timeZoneName: "short" })}
    </time>
  );
}

// If the focused preparation link expires, keep the next Tab on this list.
function retainPosition(link: HTMLAnchorElement | null) {
  if (!link) return;
  return () => {
    if (document.activeElement === link) link.closest("article")?.focus();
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
        if (signal.aborted) return;
        setList(Array.isArray(rows) ? rows : "error");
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

  function reloadAssignments() {
    // The trigger disappears while loading. Keep Tab at the start of the
    // updated list and retire the previous actions before the read begins.
    heading.current?.focus();
    setList("loading");
  }

  const assignments = Array.isArray(list) ? list : [];
  const views = useAssignmentViews(assignments);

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
            <button type="button" ref={retry} onClick={reloadAssignments}>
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
          {assignments.map((assignment, index) => {
            const view = views[index];
            const description = "availability-" + assignment.id;
            const title = assignment.lid_practice?.title ?? "Exam assignment";
            return (
              <li key={assignment.id} style={{ marginTop: "1rem" }}>
                <article
                  aria-labelledby={`assignment-${assignment.id}`}
                  aria-describedby={description}
                  tabIndex={-1}
                >
                  <h3 id={`assignment-${assignment.id}`}>{title}</h3>
                  <div id={description}>
                    <div aria-live="polite" aria-atomic="true">
                      <p>Status: {view.status}</p>
                      {view.hint && <p>{view.hint}</p>}
                    </div>
                    <p>
                      Preparation window:{" "}
                      {!view.window ? (
                        "Unknown"
                      ) : (
                        <>
                          {view.window.from === null ? (
                            "No start limit"
                          ) : (
                            <>
                              From <LocalTime ms={view.window.from} />
                            </>
                          )}
                          {" — "}
                          {view.window.until === null ? (
                            "no end limit"
                          ) : (
                            <>
                              until <LocalTime ms={view.window.until} />
                            </>
                          )}
                        </>
                      )}
                    </p>
                  </div>
                  <p>
                    Attempts: {assignment.attempts.length} of{" "}
                    {assignment.maximum_attempts} used
                  </p>
                  {view.href ? (
                    <Link
                      href={view.href}
                      ref={
                        view.nextChange !== undefined
                          ? retainPosition
                          : undefined
                      }
                      aria-describedby={description}
                    >
                      {view.label} for{" "}
                      {assignment.lid_practice?.title ?? "exam assignment"}
                    </Link>
                  ) : (
                    <button type="button" disabled>
                      {view.status}
                    </button>
                  )}
                </article>
              </li>
            );
          })}
        </ul>
        {Array.isArray(list) && (
          <button type="button" onClick={reloadAssignments}>
            Refresh assignments
          </button>
        )}
      </section>
    </main>
  );
}
