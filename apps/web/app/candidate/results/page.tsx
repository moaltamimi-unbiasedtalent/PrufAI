"use client";

import Link from "next/link";
import { pilotActive } from "../../../lib/access";
import { useAuth } from "../../../lib/auth";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import {
  releaseApi,
  releaseStateMessage,
  type ResultRelease,
} from "../../institution/releases/release-api";

export default function CandidateResultsPage() {
  const restricted = pilotActive(useAuth().user);
  const [list, setList] = useState<
    ResultRelease[] | "loading" | "offline" | "error"
  >("loading");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let pending: AbortController | undefined;

    function refresh(event?: Event) {
      pending?.abort();
      const online = navigator.onLine;
      const clear = () => setList(online ? "loading" : "offline");
      // Remove old release and appeal links before the browser can cache the page.
      if (event) flushSync(clear);
      else clear();
      if (
        !online ||
        event?.type === "pagehide" ||
        document.visibilityState !== "visible"
      )
        return;

      pending = new AbortController();
      const { signal } = pending;
      void releaseApi.candidateList(signal).then(
        (items) => {
          if (!signal.aborted) setList(items);
        },
        () => {
          if (!signal.aborted) setList("error");
        },
      );
    }

    refresh();
    window.addEventListener("pagehide", refresh);
    window.addEventListener("pageshow", refresh);
    window.addEventListener("offline", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      pending?.abort();
      window.removeEventListener("pagehide", refresh);
      window.removeEventListener("pageshow", refresh);
      window.removeEventListener("offline", refresh);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [reload]);

  const results = Array.isArray(list) ? list : null;
  return (
    <main style={{ maxWidth: 960, margin: "0 auto", padding: "3rem 1.5rem" }}>
      <p style={{ letterSpacing: "0.08em", textTransform: "uppercase" }}>
        Candidate
      </p>
      <h1>Released results</h1>
      {!restricted && (
        <p>
          <Link href="/candidate/results/appeals">My appeal history →</Link>
        </p>
      )}
      {list === "loading" && <p role="status">Loading released results…</p>}
      {list === "offline" && (
        <p role="status">
          You’re offline. Released results will refresh when you reconnect.
        </p>
      )}
      {list === "error" && (
        <div role="alert">
          <p>Released results are unavailable right now.</p>
          <button onClick={() => setReload((value) => value + 1)}>
            Retry released results
          </button>
        </div>
      )}
      {results?.length === 0 && <p>No released result is available.</p>}
      <ul aria-label="Released assessment results">
        {results?.map((result) => {
          const effective = result.effective_status ?? result.status;
          return (
            <li key={result.id}>
              <article>
                <h2>Assessment result</h2>
                <p>Recorded status: {result.status}</p>
                <p>Effective status: {effective}</p>
                <p>{releaseStateMessage(effective)}</p>
                <p>Classification: {result.classification}</p>
                <p>Released: {new Date(result.released_at).toLocaleString()}</p>
                <p>
                  <Link href={`/candidate/results/releases/${result.id}`}>
                    {effective === "RELEASED"
                      ? "View result and Statement of Results"
                      : "View release history"}
                  </Link>
                </p>
                {!restricted && effective === "RELEASED" && (
                  <Link
                    href={`/candidate/results/appeal?resultVersionId=${encodeURIComponent(result.result_version_id)}`}
                  >
                    Appeal this released result
                  </Link>
                )}
              </article>
            </li>
          );
        })}
      </ul>
    </main>
  );
}
