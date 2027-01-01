import { authenticatedFetch } from "../../../lib/api";
import type { AssignmentInspection } from "../assessment-api";

// Match the creation confirmation without coercing untrusted response values.
export function assignmentReference(value: unknown) {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
    ? value
    : null;
}

function nullableText(value: unknown) {
  return value === null || typeof value === "string";
}

function positive(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

type Attempt = AssignmentInspection["attempts"][number];

function usableAttempt(attempt: Attempt) {
  if (
    !attempt ||
    !assignmentReference(attempt.id) ||
    !positive(attempt.attempt_number) ||
    typeof attempt.status !== "string"
  )
    return false;
  const { result, scoring_readiness: readiness } = attempt;
  // A missing result field must not turn a malformed row into a scoring action.
  if (
    result !== null &&
    (!result ||
      !assignmentReference(result.id) ||
      !assignmentReference(result.version_id) ||
      !positive(result.version_number) ||
      typeof result.status !== "string" ||
      typeof result.checksum !== "string" ||
      !nullableText(result.outcome) ||
      !nullableText(result.raw_awarded_points) ||
      typeof result.raw_maximum_points !== "string")
  )
    return false;
  return (
    readiness == null ||
    (typeof readiness.has_speaking === "boolean" &&
      typeof readiness.can_score === "boolean" &&
      ["READY", "INCOMPLETE", "CONFLICT"].includes(readiness.state) &&
      Array.isArray(readiness.components) &&
      readiness.components.every(
        (component) =>
          component &&
          typeof component.binding_id === "string" &&
          typeof component.skill === "string" &&
          typeof component.status === "string" &&
          (component.assessment_version_id == null ||
            assignmentReference(component.assessment_version_id)),
      ) &&
      Array.isArray(readiness.reasons) &&
      readiness.reasons.every(
        (reason) =>
          reason &&
          typeof reason.code === "string" &&
          typeof reason.message === "string" &&
          (reason.binding_id == null || typeof reason.binding_id === "string"),
      ))
  );
}

// Check the whole displayed projection before exposing any card or action.
// An unavailable assignment reference still has its own safe display fallback.
function usableList(rows: unknown): rows is AssignmentInspection[] {
  return (
    Array.isArray(rows) &&
    rows.every(
      (row: AssignmentInspection) =>
        row &&
        assignmentReference(row.candidate_user_id) &&
        assignmentReference(row.exam_version_id) &&
        nullableText(row.candidate_name) &&
        nullableText(row.exam_name) &&
        nullableText(row.exam_version_label) &&
        typeof row.status === "string" &&
        positive(row.maximum_attempts) &&
        Array.isArray(row.attempts) &&
        row.attempts.every(usableAttempt),
    )
  );
}

export async function readInspection(
  organisationId: string,
): Promise<
  AssignmentInspection[] | "offline" | "denied" | "unavailable" | "invalid"
> {
  const response = await authenticatedFetch(
    `/api/v1/organisations/${organisationId}/exam-assignments`,
  ).catch(() => null);
  if (!response) return "offline";
  if (response.status === 401 || response.status === 403) return "denied";
  if (!response.ok) return "unavailable";
  if (
    response.status !== 200 ||
    response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
      "application/json"
  )
    return "invalid";
  const rows: unknown = await response.json().catch(() => null);
  return usableList(rows) ? rows : "invalid";
}
