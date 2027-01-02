import { AssessmentApiError } from "../assessment-api";
import {
  appealStatuses,
  validChecksum,
  validId,
  type AppealDetail,
  type AppealEvidence,
  type AppealEvidenceItem,
} from "./appeal-api";

export const invalid =
  "The requested information could not be verified. Refresh the appeal. If this continues, contact support.";

export function readProblem(error: unknown) {
  if (error instanceof AssessmentApiError) {
    switch (error.status) {
      case 401:
      case 403:
        return "You do not have permission to view this information. Contact your institution administrator.";
      case 404:
        return "This information is not available. Return to the appeals queue to check the current record.";
      case 409:
        return "The record may have changed. Refresh the appeal before continuing.";
      default:
        return "This information is temporarily unavailable. Retry in a moment. If this continues, contact support.";
    }
  }
  return error instanceof TypeError
    ? "The connection was interrupted. Check your connection and retry."
    : invalid;
}

// A status transition can leave the version unchanged. The challenged result
// is immutable even when a new appeal version records a decision.
export function pins(a: AppealDetail) {
  return {
    result: a.result_id,
    version: a.challenged_result_version_id,
    checksum: a.challenged_result_checksum,
    number: a.current_version_number,
    current: a.current_checksum,
    bundle: a.evidence_bundle_checksum,
  };
}

export function validDetail(
  a: AppealDetail,
  id: string,
  previous: ReturnType<typeof pins> | null,
) {
  if (
    !a ||
    a.id !== id ||
    !validId(a.result_id) ||
    !validId(a.challenged_result_version_id) ||
    !validChecksum(a.challenged_result_checksum) ||
    !validChecksum(a.current_checksum) ||
    !Number.isSafeInteger(a.current_version_number) ||
    a.current_version_number < 1 ||
    !appealStatuses.has(a.status) ||
    typeof a.category !== "string" ||
    (a.grounds !== undefined && typeof a.grounds !== "string") ||
    (a.evidence_bundle_checksum !== undefined &&
      !validChecksum(a.evidence_bundle_checksum)) ||
    (a.decision != null &&
      !["UPHOLD", "PARTIALLY_UPHOLD", "REJECT", "REQUEST_INFORMATION"].includes(
        a.decision,
      )) ||
    (a.decision_reason != null && typeof a.decision_reason !== "string")
  )
    return false;
  const c = a.correction;
  if (
    c != null &&
    (!validId(c.id) ||
      ![
        "OBJECTIVE_RESCORING",
        "WRITING_REASSESSMENT",
        "SPEAKING_REASSESSMENT",
        "TRANSCRIPTION_REASSESSMENT",
      ].includes(c.type) ||
      ![
        "REQUESTED",
        "IN_PROGRESS",
        "AWAITING_COMPONENT_REVIEW",
        "READY_FOR_RESCORING",
        "RESCORED",
        "FAILED",
        "CLOSED",
      ].includes(c.status) ||
      (c.new_result_version_id !== null && !validId(c.new_result_version_id)) ||
      (c.new_scoring_run_id !== null && !validId(c.new_scoring_run_id)))
  )
    return false;
  return (
    !previous ||
    (previous.result === a.result_id &&
      previous.version === a.challenged_result_version_id &&
      previous.checksum === a.challenged_result_checksum &&
      (previous.number < a.current_version_number ||
        (previous.number === a.current_version_number &&
          previous.current === a.current_checksum &&
          previous.bundle === a.evidence_bundle_checksum)))
  );
}

function validItem(item: AppealEvidenceItem) {
  if (
    !item ||
    !validId(item.binding_id) ||
    !validId(item.item_version_id) ||
    !validChecksum(item.item_checksum) ||
    typeof item.prompt !== "string" ||
    !Array.isArray(item.options) ||
    !Array.isArray(item.correct_option_ids) ||
    typeof item.content_truncated !== "boolean" ||
    item.scoring_policy !== "OBJECTIVE_KEYED" ||
    ![
      "SCORED",
      "UNANSWERED",
      "PENDING_ASSESSMENT",
      "NOT_SCORABLE",
      "ERROR",
    ].includes(item.status) ||
    typeof item.maximum_points !== "string" ||
    (item.awarded_points !== null && typeof item.awarded_points !== "string")
  )
    return false;
  const ids = new Set<string>();
  for (const option of item.options) {
    if (
      !option ||
      typeof option.option_id !== "string" ||
      typeof option.display_text !== "string" ||
      ids.has(option.option_id)
    )
      return false;
    ids.add(option.option_id);
  }
  // The service can truncate the original list of options for display.
  const validOption = (value: unknown) =>
    typeof value === "string" && (item.content_truncated || ids.has(value));
  if (!item.correct_option_ids.every(validOption)) return false;
  const response = item.response;
  if (item.response_id === null)
    return (
      item.response_revision_id === null &&
      item.response_revision_number === null &&
      item.response_checksum === null &&
      (response === null ||
        (typeof response === "object" &&
          !Array.isArray(response) &&
          Object.keys(response).length === 0))
    );
  if (
    !validId(item.response_id) ||
    !validId(item.response_revision_id) ||
    !validChecksum(item.response_checksum) ||
    !Number.isSafeInteger(item.response_revision_number) ||
    (item.response_revision_number ?? 0) < 1 ||
    !response
  )
    return false;
  return response.option_ids === undefined
    ? validOption(response.option_id)
    : response.option_id === undefined &&
        Array.isArray(response.option_ids) &&
        response.option_ids.every(validOption);
}

// A correctly bound, limited projection is still useful to read. The existing
// appealEvidenceComplete check independently requires completeness to decide.
export function validEvidence(a: AppealDetail, e: AppealEvidence) {
  if (
    !e ||
    e.appeal_id !== a.id ||
    e.result_id !== a.result_id ||
    e.result_version_id !== a.challenged_result_version_id ||
    e.result_checksum !== a.challenged_result_checksum ||
    !validChecksum(e.evidence_bundle_checksum) ||
    e.pinned_evidence_bundle_checksum !== a.evidence_bundle_checksum ||
    e.evidence_bundle_checksum !== e.pinned_evidence_bundle_checksum ||
    e.matches_pinned_bundle !== true ||
    !validId(e.scoring_run_id) ||
    !validChecksum(e.scoring_run_checksum) ||
    !validId(e.exam_version_id) ||
    !validId(e.standard_pack_version_id) ||
    !Array.isArray(e.items) ||
    !Number.isSafeInteger(e.total_items) ||
    !Number.isSafeInteger(e.unsupported_items) ||
    e.unsupported_items < 0 ||
    !Number.isSafeInteger(e.limit) ||
    e.limit < 1
  )
    return false;
  const supported = e.total_items - e.unsupported_items;
  return (
    supported === e.supported_items &&
    e.truncated === supported > e.limit &&
    e.items.length === Math.min(supported, e.limit) &&
    e.items.every(validItem) &&
    new Set(e.items.map((item) => item.binding_id)).size === e.items.length
  );
}
