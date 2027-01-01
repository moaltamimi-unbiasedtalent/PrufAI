import {
  AssessmentApiError,
  type ResultVersion,
  type ScoringRun,
} from "../../assessment-api";
import {
  ReleaseApiError,
  type ResultRelease,
} from "../../releases/release-api";
import type { AssessmentComponent } from "../../assessment-evidence";

export const messages = {
  denied:
    "You do not have permission to inspect this result. Contact your institution administrator.",
  offline:
    "The connection was interrupted. Check your connection and refresh the result.",
  unavailable:
    "Result history is temporarily unavailable. Refresh in a moment. If this continues, contact support.",
  invalid:
    "The result history could not be verified. Refresh the result. If this continues, contact support.",
  action:
    "The result action could not be confirmed. Refresh before continuing.",
};

export function readProblem(cause: unknown): keyof typeof messages {
  if (cause instanceof AssessmentApiError || cause instanceof ReleaseApiError)
    return cause.status === 401 || cause.status === 403
      ? "denied"
      : "unavailable";
  return cause instanceof TypeError ? "offline" : "invalid";
}

function id(value: unknown) {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
  );
}
function checksum(value: unknown) {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}
function nullable(value: unknown) {
  return value === null || typeof value === "string";
}
function component(c: AssessmentComponent) {
  return (
    c &&
    id(c.subjective_assessment_version_id) &&
    id(c.rubric_version_id) &&
    checksum(c.subjective_assessment_checksum) &&
    checksum(c.response_checksum) &&
    checksum(c.rubric_checksum) &&
    nullable(c.task_spec_id) &&
    nullable(c.candidate_response_revision_id) &&
    typeof c.skill === "string" &&
    typeof c.assessment_origin === "string" &&
    typeof c.approved_score === "string" &&
    typeof c.maximum_points === "string" &&
    (c.assessment_mode == null || typeof c.assessment_mode === "string") &&
    (c.evidence_mode == null || typeof c.evidence_mode === "string")
  );
}

function usableVersion(v: ResultVersion) {
  return (
    v &&
    id(v.result_version_id) &&
    id(v.attempt_id) &&
    id(v.scoring_run_id) &&
    Number.isSafeInteger(v.version_number) &&
    v.version_number > 0 &&
    [
      "DRAFT",
      "INCOMPLETE",
      "REVIEW_REQUIRED",
      "APPROVED",
      "RELEASED",
      "REJECTED",
      "SUPERSEDED",
      "VOIDED",
    ].includes(v.status) &&
    checksum(v.checksum) &&
    checksum(v.scoring_run_checksum) &&
    checksum(v.response_set_checksum) &&
    nullable(v.raw_awarded_points) &&
    nullable(v.raw_maximum_points) &&
    nullable(v.outcome) &&
    nullable(v.incomplete_reason) &&
    (v.review === null ||
      (v.review &&
        id(v.review.id) &&
        v.review.reviewed_checksum === v.checksum &&
        [
          "PENDING",
          "IN_REVIEW",
          "APPROVED",
          "REJECTED",
          "CHANGES_REQUESTED",
          "CANCELLED",
        ].includes(v.review.status))) &&
    v.rule_provenance &&
    typeof v.rule_provenance === "object" &&
    !Array.isArray(v.rule_provenance) &&
    (v.assessment_components === undefined ||
      (Array.isArray(v.assessment_components) &&
        v.assessment_components.every(component)))
  );
}

// The shared clients type the JSON but don't validate it. Never interpret a broken
// release record as evidence that the result has not yet been released.
export function validHistory(
  resultId: string,
  versions: ResultVersion[],
  releases: ResultRelease[],
) {
  if (!Array.isArray(versions) || !Array.isArray(releases)) return false;
  const numbers = new Set<number>();
  const ids = new Set<string>();
  for (const v of versions) {
    if (
      !usableVersion(v) ||
      v.result_id !== resultId ||
      v.attempt_id !== versions[0].attempt_id ||
      numbers.has(v.version_number) ||
      ids.has(v.result_version_id)
    )
      return false;
    ids.add(v.result_version_id);
    numbers.add(v.version_number);
  }
  return releases.every(
    (r) =>
      r &&
      id(r.id) &&
      id(r.assessment_result_id) &&
      id(r.result_version_id) &&
      (r.assessment_result_id === resultId
        ? ids.has(r.result_version_id) &&
          r.attempt_id === versions[0].attempt_id
        : !ids.has(r.result_version_id)),
  );
}

export function matchesRun(run: ScoringRun, v: ResultVersion) {
  return (
    run &&
    run.id === v.scoring_run_id &&
    run.attempt_id === v.attempt_id &&
    run.checksum === v.scoring_run_checksum &&
    run.response_set_checksum === v.response_set_checksum &&
    run.status === "COMPLETED" &&
    typeof run.scoring_engine === "string" &&
    run.scoring_engine.trim() !== ""
  );
}
