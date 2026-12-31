"use client";

import Link from "next/link";
import React, {
  FormEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { useAuth } from "../../../../lib/auth";
import {
  watchCandidateHistory,
  type CandidateHistory,
} from "../../../institution/releases/release-api";
import { appealApi } from "../../../institution/appeals/appeal-api";
import css from "../../../institution/assessment.module.css";

export default function CandidateAppealPage() {
  const { user } = useAuth();
  const [history, setHistory] = useState<CandidateHistory>("loading");
  const heading = useRef<HTMLHeadingElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const selector = useRef<HTMLSelectElement>(null);
  const recovering = useRef(false);
  const [resultVersionId, setResultVersionId] = useState("");
  const [category, setCategory] = useState("");
  const [grounds, setGrounds] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const operations = useRef<Record<string, string>>({});

  useEffect(() => {
    // A link may select its exact version on entry. Never replay that query
    // against a later list or attach a retained draft to a replacement.
    let requested =
      reload === 0
        ? new URLSearchParams(window.location.search).get("resultVersionId")
        : null;
    return watchCandidateHistory(user?.id, (next, boundary) => {
      if (boundary) {
        requested = null;
        flushSync(() => {
          setResultVersionId("");
          setHistory(next);
        });
        return;
      }
      const eligible = Array.isArray(next)
        ? next.filter(
            (item) => (item.effective_status ?? item.status) === "RELEASED",
          )
        : next;
      setHistory(eligible);
      setResultVersionId(
        requested &&
          Array.isArray(eligible) &&
          eligible.some((item) => item.result_version_id === requested)
          ? requested
          : "",
      );
      if (Array.isArray(eligible)) requested = null;
    });
  }, [reload, user?.id]);

  useLayoutEffect(() => {
    if (!recovering.current || history === "loading") return;
    recovering.current = false;
    if (
      document.visibilityState !== "visible" ||
      document.activeElement !== heading.current
    )
      return;
    const target = history === "error" ? retry.current : selector.current;
    (target && !target.disabled ? target : heading.current)?.focus();
  }, [history]);

  const releases = Array.isArray(history) ? history : null;
  const eligibleSelection = releases?.some(
    (release) => release.result_version_id === resultVersionId,
  );

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (
      !eligibleSelection ||
      !navigator.onLine ||
      document.visibilityState !== "visible" ||
      !category.trim() ||
      !grounds.trim() ||
      busy ||
      submitted
    )
      return;
    setBusy(true);
    setError(null);
    const key = JSON.stringify([
      resultVersionId,
      category.trim(),
      grounds.trim(),
    ]);
    const operation = (operations.current[key] ??= crypto.randomUUID());
    try {
      const appeal = await appealApi.submit(
        resultVersionId,
        category.trim(),
        grounds.trim(),
        operation,
      );
      setSubmitted(appeal.id);
    } catch {
      setError(
        "The appeal could not be confirmed. Retry with the same details.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <p>
        <Link href="/candidate/results">← My released results</Link>
      </p>
      <h1 ref={heading} tabIndex={-1}>
        Appeal a released result
      </h1>
      <p>
        The appeal pins the exact released result version and checksum. A human
        reviews the request; submitting an appeal does not change your score.
      </p>
      {(history === "error" || error) && (
        <div className={css.error} role="alert">
          <p>
            {history === "error"
              ? "Released results could not be loaded."
              : error}
          </p>
          <button
            ref={retry}
            onClick={() => {
              // Keep a stable keyboard anchor while the button disappears.
              // If the user moves away, the response must leave focus alone.
              heading.current?.focus();
              recovering.current = true;
              // Remove Retry in this interaction, before Tab can land on it.
              setHistory("loading");
              setResultVersionId("");
              setError(null);
              setReload((value) => value + 1);
            }}
          >
            Reload released results
          </button>
        </div>
      )}
      {history === "offline" && (
        <p role="status">
          You’re offline. Eligible results will refresh when you reconnect.
        </p>
      )}
      {history === "loading" && (
        <p role="status">Loading your eligible released results…</p>
      )}
      {releases && !releases.length && (
        <p>No current released result is available to appeal.</p>
      )}
      {releases && releases.length > 0 && (
        <form
          className={`${css.card} ${css.form}`}
          onSubmit={(event) => void submit(event)}
        >
          {!eligibleSelection &&
            !busy &&
            !submitted &&
            (category || grounds) && (
              <p role="status">
                Your draft is here. Select a current result version before
                submitting.
              </p>
            )}
          <label>
            Released result version
            <select
              ref={selector}
              required
              value={resultVersionId}
              disabled={busy || Boolean(submitted)}
              onChange={(event) => setResultVersionId(event.target.value)}
            >
              <option value="">Select your released result</option>
              {releases.map((release) => (
                <option key={release.id} value={release.result_version_id}>
                  {release.classification} · {release.result_version_id}
                </option>
              ))}
            </select>
          </label>
          <label>
            Category
            <input
              required
              maxLength={80}
              value={category}
              disabled={busy || Boolean(submitted)}
              onChange={(event) => setCategory(event.target.value)}
            />
          </label>
          <label>
            Grounds
            <textarea
              required
              maxLength={10000}
              rows={6}
              value={grounds}
              disabled={busy || Boolean(submitted)}
              onChange={(event) => setGrounds(event.target.value)}
            />
          </label>
          <button disabled={busy || Boolean(submitted) || !eligibleSelection}>
            {submitted
              ? "Appeal submitted"
              : busy
                ? "Submitting appeal…"
                : "Submit appeal"}
          </button>
        </form>
      )}
      {submitted && (
        <p className={css.notice} role="status">
          Appeal submitted.{" "}
          <Link href={`/candidate/results/appeals/${submitted}`}>
            Inspect your appeal and decision →
          </Link>
        </p>
      )}
      <p>
        <Link href="/candidate/results/appeals">My appeal history →</Link>
      </p>
    </section>
  );
}
