"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { useAuth } from "../../../lib/auth";
import { AssessmentApiError } from "../assessment-api";
import { appealApi, type AppealQueueRow } from "./appeal-api";
import styles from "./queue.module.css";

const invalid =
  "The appeals queue could not be verified. Retry loading it. If this continues, contact support.";

function problem(cause: unknown) {
  if (cause instanceof AssessmentApiError) {
    return cause.status === 401 || cause.status === 403
      ? "You do not have permission to view these appeals. Contact your institution administrator."
      : "The appeals queue is temporarily unavailable. Retry in a moment. If this continues, contact support.";
  }
  return cause instanceof TypeError
    ? "The connection was interrupted. Check your connection and retry."
    : invalid;
}

type Queue = { rows: AppealQueueRow[] } | { error: string } | null;

export default function AppealsQueuePage() {
  const { organisationId } = useAuth();
  const heading = useRef<HTMLHeadingElement>(null);
  const bindings = useRef(new Map<string, string>());
  const [queue, setQueue] = useState<Queue>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!organisationId) return;
    const controller = new AbortController();
    const { signal } = controller;
    appealApi
      .list(organisationId, signal, bindings.current)
      .then((result) => {
        if (signal.aborted) return;
        if (!result) {
          setQueue({ error: invalid });
          return;
        }
        bindings.current = result.bindings;
        setQueue({ rows: result.rows });
      })
      .catch((cause: unknown) => {
        if (!signal.aborted) setQueue({ error: problem(cause) });
      });
    return () => controller.abort();
  }, [organisationId, reload]);

  function refresh(event: MouseEvent<HTMLButtonElement>) {
    if (document.activeElement === event.currentTarget)
      heading.current?.focus();
    setQueue(null);
    setReload((value) => value + 1);
  }

  return (
    <main className={styles.queue}>
      <p>Institution</p>
      <h1 tabIndex={-1} ref={heading}>
        Appeals queue
      </h1>
      <p>Open an appeal to review the exact result version it challenges.</p>
      {!organisationId ? (
        <p role="alert">Organisation context is required.</p>
      ) : !queue ? (
        <p role="status">Loading appeals…</p>
      ) : "error" in queue ? (
        <div role="alert">
          <p>{queue.error}</p>
          <button type="button" onClick={refresh}>
            Retry appeals queue
          </button>
        </div>
      ) : (
        <>
          <button type="button" onClick={refresh}>
            Refresh appeals
          </button>
          <p role="status">
            {queue.rows.length === 0
              ? "No appeals are available for review in this organisation."
              : "Appeals queue loaded."}
          </p>
          {queue.rows.length > 0 && (
            <table role="table">
              <caption className="sr-only">Candidate result appeals</caption>
              <thead role="rowgroup">
                <tr role="row">
                  <th role="columnheader" scope="col">
                    Appeal
                  </th>
                  <th role="columnheader" scope="col">
                    Status
                  </th>
                  <th role="columnheader" scope="col">
                    Result version
                  </th>
                </tr>
              </thead>
              <tbody role="rowgroup">
                {queue.rows.map(
                  ({ id, status, challenged_result_version_id }) => (
                    <tr role="row" key={id}>
                      <th role="rowheader" scope="row">
                        <span className={styles.label} aria-hidden="true">
                          Appeal
                        </span>
                        <Link
                          href={`/institution/appeals/${id}`}
                          prefetch={false}
                        >
                          {id}
                        </Link>
                      </th>
                      <td role="cell">
                        <span className={styles.label} aria-hidden="true">
                          Status
                        </span>
                        {status[0] +
                          status.slice(1).toLowerCase().replaceAll("_", " ")}
                      </td>
                      <td role="cell">
                        <span className={styles.label} aria-hidden="true">
                          Result version
                        </span>
                        <span>{challenged_result_version_id}</span>
                      </td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          )}
        </>
      )}
    </main>
  );
}
