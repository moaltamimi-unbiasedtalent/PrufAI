import type { PlatformSystem } from "../control-api";

// These references are reviewed source, never API-supplied destinations.
const revision = "abdf5deee05c637100c8500fb32398e963d88726";
const docs = `https://github.com/moaltamimi-unbiasedtalent/PrufAI/blob/${revision}/docs/operations/`;
export const operatorRunbooks = {
  recovery: `${docs}deployment-reliability-o2a.md#runbooks`,
  signals: `${docs}dependency-readiness-o2b1.md#operator-signals`,
  rehearsal: `${docs}v1-incident-rehearsal.md`,
} as const;

export const SYSTEM_SNAPSHOT_UNAVAILABLE =
  "System status could not be verified. Retry to request a new snapshot. No dependency recovery or operational authority is confirmed.";

export function systemSnapshotFailure(cause: unknown): string {
  // Deliberately opaque: do not read properties, stringify or retain the cause.
  void cause;
  return SYSTEM_SNAPSHOT_UNAVAILABLE;
}

// Accept only an explicit ISO timestamp with a real calendar date. Never
// coerce missing/numeric/object values into an invented readiness measurement.
export function readinessMeasurementTime(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 64) return null;
  const parts =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.exec(
      value,
    );
  if (!parts) return null;
  const [year, month, day, hour, minute, second] = parts
    .slice(1, 7)
    .map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > days[month - 1] ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export type OperatorHandoff = {
  id: string;
  title: string;
  measurement: string;
  nextAction: string;
  escalation: string;
  runbook: string;
  runbookLabel: string;
};

const unknown = "not verified (missing or unsupported state)";
function state(value: unknown, allowed: readonly string[]) {
  return typeof value === "string" && allowed.includes(value) ? value : unknown;
}

export function systemHandoffs(
  system: PlatformSystem | null | undefined,
): OperatorHandoff[] {
  if (!system)
    return [
      {
        id: "snapshot",
        title: "System snapshot unavailable",
        measurement:
          "No verified snapshot is available in this view. A database outage can also prevent authentication and access to Control Centre.",
        nextAction:
          "Use Retry when available. An already authorized operator may verify the exact approved target through the existing outage runbook. Preserve only time/timezone, route and a fixed failure category in a private report.",
        escalation:
          "A failed page does not identify the dependency or authorize a restart. Escalate only through an actually appointed platform/identity operator. Never share credentials, participant data or raw diagnostics.",
        runbook: operatorRunbooks.recovery,
        runbookLabel: "Open the dependency recovery runbook",
      },
    ];

  const database = state(system.database?.status, ["HEALTHY", "UNAVAILABLE"]);
  const redis = state(system.redis?.health, [
    "HEALTHY",
    "UNAVAILABLE",
    "NOT_CONFIGURED",
  ]);
  const readiness = state(system.readiness?.status, ["HEALTHY", "UNAVAILABLE"]);
  const unavailableSignals = [
    ...(database === "UNAVAILABLE" ? ["PostgreSQL"] : []),
    ...(redis === "UNAVAILABLE" ? ["Redis"] : []),
    ...(readiness === "UNAVAILABLE" ? ["dependency readiness"] : []),
  ];
  const storage = system.object_storage;
  const integrityFailure = storage?.canary === "INTEGRITY_MISMATCH";
  const scopes = ["transcription", "writing", "speaking", "external_providers"]
    .map(
      (key) =>
        `${key}: ${state(system.workers?.execution_scope?.[key], ["EXCLUDED", "NOT_RESTRICTED_BY_V1"])}`,
    )
    .join("; ");

  return [
    {
      id: "dependencies",
      title: "Dependency recovery",
      measurement: `Snapshot PostgreSQL: ${database}; Redis: ${redis}; readiness: ${readiness}. /health measures process liveness; /ready measures required dependencies. A liveness 200 alone does not prove recovery.`,
      nextAction:
        unavailableSignals.length > 0
          ? `Observed unavailable signals: ${unavailableSignals.join(", ")}. Verify the exact approved target and follow the existing database/auth dependency outage runbook. Keep authentication fail-closed; resume only after authorized dependency and protected-request checks succeed. Other missing or unsupported measurements remain unverified and do not clear this outage.`
          : [database, redis, readiness].includes(unknown)
            ? "Dependency evidence is incomplete. Verify the approved target and obtain a current authorized snapshot; do not infer availability or recovery from missing data."
            : "Check the snapshot measurement time. Healthy dependency probes do not prove a successful user session; for a persistent report use an approved synthetic sign-in and the existing support handoff.",
      escalation:
        "Only an actually appointed platform/identity operator may investigate within assigned scope. User reports and this guidance do not authorize infrastructure access or restart. Preserve minimal private evidence; never request a user's credentials.",
      runbook: operatorRunbooks.recovery,
      runbookLabel: "Open the dependency recovery runbook",
    },
    {
      id: "storage",
      title: "Private storage boundaries",
      measurement: `Endpoint: ${state(storage?.endpoint, ["REACHABLE", "RESPONDED", "UNAVAILABLE", "NOT_VERIFIED"])}; health-route challenge: ${state(storage?.guard_health_challenge, ["PASSED", "NOT_VERIFIED"])}; private canary: ${state(storage?.canary, ["VERIFIED", "UNAVAILABLE", "INTEGRITY_MISMATCH", "STORAGE_CANARY_NOT_CONFIGURED", "NOT_VERIFIED"])}; object-write containment: ${state(storage?.object_write_containment, ["NOT_VERIFIED"])}; provider approval: ${state(storage?.provider_approval, ["NOT_VERIFIED"])}. Reachability, a health marker and matching canary bytes do not establish guarded writes or provider approval.`,
      nextAction: integrityFailure
        ? "Suspend affected evidence actions under existing authority. Preserve original versions and restricted audit; follow the existing object-integrity runbook."
        : "An authorized storage operator must use the approved guarded route and existing storage runbook. A separate authorized containment probe is needed to verify the actual write path and direct-backend denial.",
      escalation:
        "Escalate integrity mismatch or verified guard bypass to assigned storage/security owners, and to the assessment owner for affected evidence. Do not bypass the guard, expose private objects or accept production storage from these probes.",
      runbook: operatorRunbooks.recovery,
      runbookLabel: "Open storage failure and integrity runbooks",
    },
    {
      id: "alerts",
      title: "Alerting and accountable response",
      measurement: `Alert delivery: ${state(system.alert_delivery, ["NOT_CONFIGURED"])}; responder ownership: ${state(system.operator_ownership, ["NOT_APPROVED"])}. ${system.synthetic_alert_delivery === "NOT_MEASURED_IN_THIS_PROCESS" ? "Synthetic delivery is not measured by this API process." : "Synthetic delivery is not verified in this view."} Isolated rehearsal receipts are TEST_ONLY, not live paging or a human acknowledgement.`,
      nextAction:
        "Consult the private, exact-revision rehearsal evidence through approved read-only access. The linked instructions explain where the report is produced; the report is not embedded or fetched by this page.",
      escalation:
        "Responder roles and routing require actual appointment and approval. Do not assume someone has been notified, invent a contact or treat a synthetic receipt as an incident decision.",
      runbook: operatorRunbooks.rehearsal,
      runbookLabel: "Open synthetic incident evidence instructions",
    },
    {
      id: "workers",
      title: "Worker evidence and V1 exclusions",
      measurement: `Worker process health: ${state(system.workers?.process_health, ["NOT_VERIFIED"])}. Persisted queue counts do not prove a running worker. Execution scope — ${scopes}. NOT_RESTRICTED_BY_V1 is not execution authorization.`,
      nextAction:
        "Preserve job/lease history and keep V1-excluded workers and providers disabled. An authorized operator may inspect persisted state and use the existing worker runbook only for an explicitly approved scope.",
      escalation:
        "Unexpected activation is a scope incident for appointed platform/security owners. This page cannot authorize workers, providers, lease edits or forced completion; process liveness needs separate evidence.",
      runbook: operatorRunbooks.signals,
      runbookLabel: "Open worker signal and escalation guidance",
    },
  ];
}
