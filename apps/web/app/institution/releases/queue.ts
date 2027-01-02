import { validId, validSummary } from "./[releaseId]/detail";
import type { ReleaseDetail, ReleaseQueueItem } from "./release-api";

export const problems = {
  denied:
    "You do not have permission for this release request. Contact your institution administrator.",
  offline: "The connection was interrupted. Check your connection and retry.",
  unavailable:
    "Release data is temporarily unavailable. Retry in a moment. If this continues, contact support.",
  invalid:
    "The release data could not be verified. Retry loading releases. If this continues, contact support.",
  write:
    "The release could not be confirmed. Reload the records before deciding whether to try again.",
};

const statuses = new Set([
  "DRAFT",
  "INCOMPLETE",
  "REVIEW_REQUIRED",
  "APPROVED",
  "RELEASED",
  "REJECTED",
  "SUPERSEDED",
  "VOIDED",
]);

export type Entry = {
  item: ReleaseQueueItem;
  prior?: ReleaseDetail;
  eligible: boolean;
  selectionKey: string;
};

// A blocked effective status prevents artifact issuance, but a recorded RELEASED
// predecessor is still required for a successor. Only the server can authorize it.
export function reconcile(
  releases: ReleaseDetail[],
  items: ReleaseQueueItem[],
  recorded: ReadonlySet<string>,
) {
  if (!Array.isArray(releases)) return null;
  const byId = new Map<string, ReleaseDetail>(),
    byVersion = new Map<string, ReleaseDetail>();
  const byResult = new Map<string, ReleaseDetail>(),
    byAttempt = new Map<string, ReleaseDetail>();
  for (const r of releases) {
    if (
      !validSummary(r) ||
      byId.has(r.id) ||
      byVersion.has(r.result_version_id)
    )
      return null;
    byId.set(r.id, r);
    byVersion.set(r.result_version_id, r);
    if (r.status !== "SUPERSEDED") {
      if (byResult.has(r.assessment_result_id) || byAttempt.has(r.attempt_id))
        return null;
      byResult.set(r.assessment_result_id, r);
      byAttempt.set(r.attempt_id, r);
    }
  }
  // Trace each chain from its current record. Reject missing, shared or detached predecessors.
  const linked = new Set<string>();
  for (const tip of byResult.values()) {
    let next = tip.supersedes_release_id;
    while (next) {
      const old = byId.get(next);
      if (
        !old ||
        linked.has(next) ||
        old.status !== "SUPERSEDED" ||
        old.assessment_result_id !== tip.assessment_result_id ||
        old.attempt_id !== tip.attempt_id ||
        old.candidate_user_id !== tip.candidate_user_id ||
        old.standard_pack_version_id !== tip.standard_pack_version_id
      )
        return null;
      linked.add(next);
      next = old.supersedes_release_id;
    }
  }
  if (linked.size + byResult.size !== releases.length) return null;

  const results = new Set<string>(),
    versions = new Set<string>();
  const entries: Entry[] = [];
  for (const item of items) {
    const {
      assignment_id,
      attempt_id,
      result_id,
      version_id,
      candidate_user_id,
    } = item;
    const prior = byAttempt.get(attempt_id);
    const existing = byVersion.get(version_id);
    if (
      !validId(assignment_id) ||
      !validId(attempt_id) ||
      !validId(result_id) ||
      !validId(version_id) ||
      !statuses.has(item.status) ||
      typeof item.checksum !== "string" ||
      !/^[a-f0-9]{64}$/i.test(item.checksum) ||
      results.has(result_id) ||
      versions.has(version_id) ||
      prior !== byResult.get(result_id) ||
      (candidate_user_id !== undefined &&
        (!validId(candidate_user_id) ||
          (prior && prior.candidate_user_id !== candidate_user_id)))
    )
      return null;
    results.add(result_id);
    versions.add(version_id);
    if (existing) {
      if (
        existing.attempt_id !== attempt_id ||
        existing.assessment_result_id !== result_id ||
        (existing.result_checksum !== undefined &&
          existing.result_checksum !== item.checksum)
      )
        return null;
      continue;
    }
    if (!candidate_user_id || recorded.has(version_id)) return null;
    entries.push({
      item,
      prior,
      eligible:
        ["APPROVED", "RELEASED"].includes(item.status) &&
        (!prior || prior.status === "RELEASED"),
      selectionKey: [
        assignment_id,
        candidate_user_id,
        attempt_id,
        result_id,
        version_id,
        item.checksum,
        prior?.id,
        prior?.result_version_id,
        prior?.checksum,
      ].join(":"),
    });
  }
  return { releases, entries };
}
