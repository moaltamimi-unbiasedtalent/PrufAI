import type { CandidateAssignment } from "./api";

// The API sends timezone-aware timestamps or explicit null for an open end.
// Date.parse alone also accepts local dates and rolls impossible days forward.
function boundary(value: string | null): number | null {
  if (value === null) return null;
  const match =
    typeof value === "string" &&
    /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d{1,6}))?(?:Z|[+-]\d\d:\d\d)$/.exec(
      value,
    );
  if (!match) return NaN;
  const ms = Date.parse(value);
  if (
    !Number.isFinite(ms) ||
    !new Date(match[1]).toISOString().startsWith(match[1])
  )
    return NaN;
  // Compare at the first whole browser millisecond on or after the instant.
  return ms + (Number(match[2]?.slice(3)) > 0 ? 1 : 0);
}

type Presentation = {
  kind:
    | "prepare"
    | "ready"
    | "resume"
    | "submitted"
    | "cancelled"
    | "completed"
    | "expired"
    | "unknown"
    | "limit"
    | "future";
  status: string;
  hint?: string;
  href?: string;
  label?: string;
  nextChange?: number;
};

function decision(
  assignment: CandidateAssignment,
  now: number,
  window: { from: number | null; until: number | null } | null,
): Presentation {
  const { attempts, maximum_attempts: limit, status } = assignment;
  const latest = attempts.at(-1);
  const route = assignment.lid_practice
    ? "/candidate/exams/de-"
    : "/candidate/exams/";
  // The assignment window gates creation. Existing attempts use their own
  // server-side lifecycle, including the deadline for a running attempt.
  if (latest?.status === "READY")
    return {
      kind: "ready",
      status: "Prepared",
      label: "Continue preparation",
      href: route + latest.id,
    };
  if (latest?.status === "IN_PROGRESS")
    return {
      kind: "resume",
      status: "In progress",
      label: "Resume",
      href: route + latest.id,
    };
  if (latest?.status === "SUBMITTED")
    return {
      kind: "submitted",
      status: "Submitted",
      label: "View submitted state",
      href: route + latest.id,
    };

  const closed = "Contact your institution if you need help.";
  if (status === "CANCELLED")
    return { kind: "cancelled", status: "Cancelled", hint: closed };
  if (status === "COMPLETED")
    return {
      kind: "completed",
      status: "Completed",
      hint: "Check released results for updates.",
    };
  if (status === "EXPIRED")
    return { kind: "expired", status: "Expired", hint: closed };
  if (
    !window ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    (status !== "AVAILABLE" && status !== "ASSIGNED") ||
    attempts.some(
      (attempt) =>
        !["EXPIRED", "CANCELLED", "INVALIDATED"].includes(attempt.status),
    )
  )
    return { kind: "unknown", status: "Availability unknown", hint: closed };
  if (attempts.length >= limit)
    return {
      kind: "limit",
      status:
        latest?.status === "EXPIRED" ? "Expired" : "Attempt limit reached",
      hint: "No attempts remaining. " + closed,
    };
  const { from, until } = window;
  if (from !== null && now < from)
    return {
      kind: "future",
      status: "Not yet available",
      hint: "Wait until the window opens.",
      nextChange: from,
    };
  if (until !== null && now >= until)
    return { kind: "expired", status: "Expired", hint: closed };
  return {
    kind: "prepare",
    status: "Available",
    label: "Prepare exam",
    href: route + "assignment-" + assignment.id,
    nextChange: until ?? undefined,
  };
}

export function assignmentView(assignment: CandidateAssignment, now: number) {
  const from = boundary(assignment.available_from);
  const until = boundary(assignment.available_until);
  const window =
    Number.isNaN(from) ||
    Number.isNaN(until) ||
    (from !== null && until !== null && from >= until)
      ? null
      : { from, until };
  return { window, ...decision(assignment, now, window) };
}
