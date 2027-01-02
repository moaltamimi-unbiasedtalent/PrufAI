"use client";

import Link from "next/link";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { useAuth } from "../../../lib/auth";
import { releaseApi, releaseStateMessage } from "./release-api";
import { readProblem, validId } from "./[releaseId]/detail";
import { problems, reconcile, type Entry } from "./queue";

export default function InstitutionReleasesPage() {
  const { organisationId, permissions } = useAuth();
  const canRead = permissions.includes("result.read");
  const canInspect = permissions.includes("exam_assignment.read");
  const canRelease = permissions.includes("result.release");
  const heading = useRef<HTMLHeadingElement>(null);
  const [data, setData] = useState<ReturnType<typeof reconcile>>(null);
  const [error, setError] = useState<keyof typeof problems | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // The authenticated workspace remounts this page on account or institution change.
  const recorded = useRef(new Set<string>());
  const operations = useRef<Record<string, string>>({});

  useEffect(() => {
    setData(null);
    setError(null);
    if (!organisationId || !canRead) return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([
      releaseApi.list(organisationId, signal),
      canInspect
        ? releaseApi.queue(organisationId, signal)
        : Promise.resolve([]),
    ])
      .then(([history, results]) => {
        if (signal.aborted) return;
        const snapshot = reconcile(history, results, recorded.current);
        if (!snapshot) {
          setError("invalid");
          return;
        }
        for (const r of history) recorded.current.add(r.result_version_id);
        setSelected(
          (old) =>
            new Set(
              snapshot.entries
                .filter(
                  (e) =>
                    canRelease &&
                    e.eligible &&
                    e.prior &&
                    old.has(e.selectionKey),
                )
                .map((e) => e.selectionKey),
            ),
        );
        setData(snapshot);
      })
      .catch((cause: unknown) => {
        if (!signal.aborted) setError(readProblem(cause));
      });
    return () => controller.abort();
  }, [canInspect, canRead, canRelease, organisationId, reload]);

  function refresh(event?: MouseEvent<HTMLButtonElement>) {
    // Move focus before removing the button, never on a late response.
    if (event && document.activeElement === event.currentTarget)
      heading.current?.focus();
    setData(null);
    setError(null);
    setReload((value) => value + 1);
  }

  async function releaseResult(entry: Entry) {
    const { item, prior, selectionKey, eligible } = entry;
    if (
      !organisationId ||
      !canRead ||
      !canInspect ||
      !canRelease ||
      busy ||
      !data?.entries.includes(entry) ||
      !eligible ||
      (prior && !selected.has(selectionKey))
    )
      return;
    setBusy(item.version_id);
    const operation = (operations.current[
      item.version_id + ":" + (prior?.id ?? "")
    ] ??= crypto.randomUUID());
    try {
      const reply = await releaseApi.release(
        organisationId,
        item.version_id,
        operation,
        prior?.id,
      );
      if (
        !reply ||
        reply.id !== item.version_id ||
        !validId(reply.release_id) ||
        reply.status !== "RELEASED"
      )
        throw new Error("Unconfirmed release");
      recorded.current.add(item.version_id);
      refresh();
    } catch (cause) {
      setData(null);
      setError(readProblem(cause) === "denied" ? "denied" : "write");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section style={{ overflowWrap: "anywhere" }}>
      <p style={{ letterSpacing: "0.08em", textTransform: "uppercase" }}>
        Institution
      </p>
      <h1 ref={heading} tabIndex={-1}>
        Governed result releases
      </h1>
      <p>
        Release history is immutable. Corrected results appear as successor
        releases and never rewrite prior evidence.
      </p>
      {!organisationId || !canRead ? (
        <p role="alert">
          An active institution with result inspection permission is required.
        </p>
      ) : error ? (
        <div role="alert">
          <p>{problems[error]}</p>
          <button onClick={refresh}>Retry loading releases</button>
        </div>
      ) : !data ? (
        <p role="status">Loading release history…</p>
      ) : (
        <>
          <p role="status">
            {canInspect
              ? "Release history and queue loaded."
              : "Release history loaded."}
          </p>
          <button disabled={busy !== null} onClick={refresh}>
            Refresh releases
          </button>
          <h2>Result release queue</h2>
          {!canInspect ? (
            <p>
              Your role can read release history. Assignment inspection is
              required to load the result queue.
            </p>
          ) : data.entries.length === 0 ? (
            <p>No inspected result is waiting for a release record.</p>
          ) : (
            <ul aria-label="Result release queue">
              {data.entries.map((entry) => {
                const { item, eligible, prior, selectionKey } = entry;
                return (
                  <li key={item.version_id} style={{ marginBottom: "1.5rem" }}>
                    <article>
                      <h3>{item.exam_name ?? "Assessment result"}</h3>
                      <p>Candidate: {item.candidate_name ?? "Candidate"}</p>
                      <p>Result status: {item.status}</p>
                      <p>
                        Version: <code>{item.version_id}</code>
                      </p>
                      {!eligible ? (
                        <p>
                          {prior && prior.status !== "RELEASED"
                            ? "Blocked: no eligible predecessor release."
                            : "Blocked: this result must complete human review and approval before release."}
                        </p>
                      ) : !canRelease ? (
                        <p>Your role cannot release results.</p>
                      ) : (
                        <>
                          {prior && (
                            <label>
                              Predecessor release for a governed correction{" "}
                              <select
                                style={{ maxWidth: "100%" }}
                                disabled={busy !== null}
                                value={
                                  selected.has(selectionKey) ? prior.id : ""
                                }
                                onChange={(event) => {
                                  const choose =
                                    event.currentTarget.value === prior.id;
                                  setSelected((old) => {
                                    const next = new Set(old);
                                    if (choose) next.add(selectionKey);
                                    else next.delete(selectionKey);
                                    return next;
                                  });
                                }}
                              >
                                <option value="">
                                  Select the authoritative predecessor
                                </option>
                                <option value={prior.id}>{prior.id}</option>
                              </select>
                            </label>
                          )}
                          <button
                            disabled={
                              busy !== null ||
                              (!!prior && !selected.has(selectionKey))
                            }
                            onClick={() => void releaseResult(entry)}
                          >
                            {busy === item.version_id
                              ? "Recording release…"
                              : item.status === "RELEASED"
                                ? "Record governed release"
                                : "Release approved result"}
                          </button>
                        </>
                      )}
                    </article>
                  </li>
                );
              })}
            </ul>
          )}
          <h2>Release history</h2>
          {!data.releases.length && <p>No release records are available.</p>}
          <ul aria-label="Result release history">
            {data.releases.map((release) => (
              <li key={release.id} style={{ marginTop: "1rem" }}>
                <article>
                  <h2>{release.classification} result</h2>
                  <p>Status: {release.status}</p>
                  <p>Candidate: {release.candidate_user_id}</p>
                  <p>
                    Released: {new Date(release.released_at).toLocaleString()}
                  </p>
                  <p>
                    Effective status:{" "}
                    {release.effective_status ?? release.status}
                  </p>
                  <p>
                    {releaseStateMessage(
                      release.effective_status ?? release.status,
                    )}
                  </p>
                  <Link href={`/institution/releases/${release.id}`}>
                    Inspect release detail and artifacts
                  </Link>
                </article>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
