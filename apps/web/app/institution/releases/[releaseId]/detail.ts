import {
  ReleaseApiError,
  type ReleaseArtifact,
  type ReleaseDetail,
} from "../release-api";

export const messages = {
  denied:
    "You do not have permission to inspect this release. Contact your institution administrator.",
  offline:
    "The connection was interrupted. Check your connection and refresh the release.",
  unavailable:
    "Release details are temporarily unavailable. Refresh in a moment. If this continues, contact support.",
  invalid:
    "The release details could not be verified. Refresh the release. If this continues, contact support.",
  statement:
    "Statement issuance could not be confirmed. Refresh the release before continuing.",
  revoke:
    "Revocation could not be confirmed. Refresh the release before continuing.",
};

export function readProblem(cause: unknown) {
  if (cause instanceof ReleaseApiError)
    return cause.status === 401 || cause.status === 403
      ? "denied"
      : "unavailable";
  return cause instanceof TypeError ? "offline" : "invalid";
}

export function validId(value: unknown) {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
  );
}

function checksum(value: unknown) {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}

function validDate(value: unknown) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validArtifact(
  artifact: ReleaseArtifact,
  release: ReleaseDetail,
  certificate: boolean,
) {
  if (
    !artifact ||
    !validId(artifact.id) ||
    !checksum(artifact.checksum) ||
    !["ISSUED", "REVOKED", "SUPERSEDED"].includes(artifact.status)
  )
    return false;

  // A certificate's scoped authority can expire even on a current release.
  const effective =
    release.effective_status === "RELEASED"
      ? artifact.status
      : release.effective_status;
  if (
    (artifact.effective_status !== effective &&
      !(
        certificate &&
        release.effective_status === "RELEASED" &&
        artifact.effective_status === "REVOKED"
      )) ||
    artifact.currently_valid !== (artifact.effective_status === "ISSUED")
  )
    return false;

  if (certificate)
    return (
      typeof artifact.serial === "string" &&
      /^PRUFAI-[0-9A-F]{32}$/.test(artifact.serial) &&
      artifact.issued_at === undefined
    );

  const p = artifact.payload;
  return (
    artifact.serial === undefined &&
    validDate(artifact.issued_at) &&
    "classification" in artifact &&
    artifact.classification === release.classification &&
    p &&
    p.result_release_id === release.id &&
    p.release_checksum === release.checksum &&
    p.result_version_id === release.result_version_id &&
    checksum(p.result_checksum) &&
    p.result_checksum === release.result_checksum &&
    p.attempt_id === release.attempt_id &&
    p.scoring_run_id === release.scoring_run_id &&
    p.standard_pack_version_id === release.standard_pack_version_id &&
    p.candidate_user_id === release.candidate_user_id &&
    p.classification === release.classification
  );
}

export function validSummary(item: ReleaseDetail): item is ReleaseDetail & {
  assessment_result_id: string;
  attempt_id: string;
} {
  if (
    !item ||
    !validId(item.id) ||
    !validId(item.candidate_user_id) ||
    !validId(item.assessment_result_id) ||
    !validId(item.result_version_id) ||
    !validId(item.attempt_id) ||
    !validId(item.scoring_run_id) ||
    !validId(item.standard_pack_version_id) ||
    !checksum(item.checksum) ||
    !validDate(item.released_at) ||
    ![
      "PRACTICE",
      "MOCK",
      "PLACEMENT_PROGRESS",
      "INSTITUTIONAL",
      "OFFICIAL_CERTIFICATION",
    ].includes(item.classification) ||
    !["RELEASED", "REVOKED", "SUPERSEDED"].includes(item.status) ||
    (item.status !== item.effective_status &&
      !(item.status === "RELEASED" && item.effective_status === "BLOCKED")) ||
    (item.supersedes_release_id != null &&
      (!validId(item.supersedes_release_id) ||
        item.supersedes_release_id === item.id))
  )
    return false;
  if (item.result_checksum !== undefined && !checksum(item.result_checksum))
    return false;
  if (
    item.result !== undefined &&
    (!item.result ||
      item.result.result_version_id !== item.result_version_id ||
      !checksum(item.result.result_checksum) ||
      item.result.result_checksum !== item.result_checksum)
  )
    return false;

  return true;
}

// The shared client types JSON without validating it. Missing collections must
// never be interpreted as permission to issue a new statement.
export function validDetail(
  item: ReleaseDetail,
  releaseId: string,
  organisationId: string,
) {
  return (
    validSummary(item) &&
    item.id === releaseId &&
    Array.isArray(item.statements) &&
    item.statements.length <= 1 &&
    item.statements.every(
      (s) =>
        validArtifact(s, item, false) &&
        s.payload?.organisation_id === organisationId,
    ) &&
    Array.isArray(item.certificates) &&
    item.certificates.length <= 1 &&
    item.certificates.every((c) => validArtifact(c, item, true))
  );
}
