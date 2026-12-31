"use client";

import Link from "next/link";
import { pilotActive } from "../../../lib/access";
import { useAuth } from "../../../lib/auth";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  releaseApi,
  releaseStateMessage,
  type ResultRelease,
} from "../../institution/releases/release-api";

export default function CandidateResultsPage() {
  const { user, organisationId } = useAuth();
  const ownerId = user?.id;
  const restricted = pilotActive(user);
  const [list, setList] = useState<
    ResultRelease[] | "loading" | "offline" | "error"
  >("loading");
  const [reload, setReload] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const entries = useRef<HTMLUListElement>(null);
  const actions = useRef(new Map<string, HTMLAnchorElement>());
  const intent = useRef<string | null>(null);

  // Only live, eligible links participate. Never keep a row or DOM node
  // across a refresh or infer identity from its position in the list.
  function actionRef(result: ResultRelease, action: "view" | "appeal") {
    if (
      !user ||
      !organisationId ||
      (result.candidate_user_id && result.candidate_user_id !== user.id) ||
      (result.effective_status ?? result.status) !== "RELEASED"
    )
      return;
    const key = JSON.stringify([
      user.id,
      organisationId,
      result.id,
      result.result_version_id,
      action,
    ]);
    return (link: HTMLAnchorElement | null) => {
      if (link) actions.current.set(key, link);
      else actions.current.delete(key);
    };
  }

  useLayoutEffect(() => {
    const key = intent.current;
    if (key === null || document.visibilityState !== "visible") return;
    if (
      document.activeElement !== document.body &&
      document.activeElement !== heading.current
    ) {
      intent.current = null;
      return;
    }
    if (list === "loading" || list === "offline") {
      heading.current?.focus();
      return;
    }
    intent.current = null;
    const target = list === "error" ? retry.current : actions.current.get(key);
    (target ?? heading.current)?.focus();
  }, [list]);

  useEffect(() => {
    let pending: AbortController | undefined;

    // Chromium can blur the action before pagehide. Record focus when it
    // arrives and cancel on a different control or a pointer press.
    function trackFocus(event: Event) {
      const target = event.target;
      if (event.type === "focusin" && target === heading.current) return;
      intent.current = null;
      if (
        event.type === "focusin" &&
        target instanceof HTMLAnchorElement &&
        entries.current?.contains(target)
      ) {
        intent.current =
          Array.from(actions.current).find(
            ([, link]) => link === target,
          )?.[0] ?? "heading";
      }
    }

    function refresh(event?: Event) {
      pending?.abort();
      if (retry.current && document.activeElement === retry.current)
        intent.current = "heading";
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
      void releaseApi.candidateList(ownerId, signal).then(
        (items) => {
          if (!signal.aborted) setList(items);
        },
        () => {
          if (!signal.aborted) setList("error");
        },
      );
    }

    refresh();
    document.addEventListener("focusin", trackFocus);
    document.addEventListener("pointerdown", trackFocus);
    window.addEventListener("pagehide", refresh);
    window.addEventListener("pageshow", refresh);
    window.addEventListener("offline", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      pending?.abort();
      intent.current = null;
      document.removeEventListener("focusin", trackFocus);
      document.removeEventListener("pointerdown", trackFocus);
      window.removeEventListener("pagehide", refresh);
      window.removeEventListener("pageshow", refresh);
      window.removeEventListener("offline", refresh);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [reload, ownerId]);

  const results = Array.isArray(list) ? list : null;
  return (
    <main style={{ maxWidth: 960, margin: "0 auto", padding: "3rem 1.5rem" }}>
      <p style={{ letterSpacing: "0.08em", textTransform: "uppercase" }}>
        Candidate
      </p>
      <h1 ref={heading} tabIndex={-1}>
        Released results
      </h1>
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
          <button ref={retry} onClick={() => setReload((value) => value + 1)}>
            Retry released results
          </button>
        </div>
      )}
      {results?.length === 0 && <p>No released result is available.</p>}
      <ul ref={entries} aria-label="Released assessment results">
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
                  <Link
                    ref={actionRef(result, "view")}
                    href={`/candidate/results/releases/${result.id}`}
                  >
                    {effective === "RELEASED"
                      ? "View result and Statement of Results"
                      : "View release history"}
                  </Link>
                </p>
                {!restricted && effective === "RELEASED" && (
                  <Link
                    ref={actionRef(result, "appeal")}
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
