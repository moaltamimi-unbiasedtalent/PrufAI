import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import * as os from "node:os";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import type { PlatformSystem } from "../control-api";
import {
  operatorRunbooks,
  readinessMeasurementTime,
  SYSTEM_SNAPSHOT_UNAVAILABLE,
  systemHandoffs,
  systemSnapshotFailure,
} from "./system-handoff";

const fixture = (): PlatformSystem => ({
  environment: "development",
  api: { status: "responding" },
  database: { status: "HEALTHY" },
  redis: { health: "HEALTHY" },
  readiness: { status: "HEALTHY", measured_at: "2026-11-29T00:00:00Z" },
  object_storage: {
    backend: "s3",
    health: "HEALTHY",
    endpoint: "REACHABLE",
    guard_health_challenge: "PASSED",
    canary: "VERIFIED",
    object_write_containment: "NOT_VERIFIED",
    provider_approval: "NOT_VERIFIED",
  },
  alert_delivery: "NOT_CONFIGURED",
  operator_ownership: "NOT_APPROVED",
  synthetic_alert_delivery: "NOT_MEASURED_IN_THIS_PROCESS",
  workers: {
    process_health: "NOT_VERIFIED",
    queues: { transcription: { completed: 99 } },
    execution_scope: {
      transcription: "EXCLUDED",
      writing: "EXCLUDED",
      speaking: "EXCLUDED",
      external_providers: "EXCLUDED",
    },
  },
  ai_executor: { status: "UNCONFIGURED", description: "Test" },
  certification: {
    official_issuance: "DISABLED",
    synthetic_issuance_enabled: false,
  },
});

describe("read-only System operator handoff", () => {
  it.each([
    { name: "absent", value: undefined },
    { name: "null", value: null },
    { name: "numeric", value: 0 },
    { name: "empty", value: "" },
    { name: "malformed", value: "not-an-iso-time" },
    { name: "date only", value: "2026-11-30" },
    { name: "unqualified local time", value: "2026-11-30T12:00:00" },
    { name: "invalid month", value: "2026-13-01T00:00:00Z" },
    { name: "zero day", value: "2026-11-00T00:00:00Z" },
    { name: "impossible calendar day", value: "2026-02-30T00:00:00Z" },
    { name: "non-leap February", value: "2026-02-29T00:00:00Z" },
    { name: "invalid hour", value: "2026-11-30T24:00:00Z" },
    { name: "invalid minute", value: "2026-11-30T00:60:00Z" },
    { name: "invalid second", value: "2026-11-30T00:00:60Z" },
    { name: "invalid offset", value: "2026-11-30T00:00:00+99:00" },
  ])("does not invent a timestamp for $name", ({ value }) => {
    expect(readinessMeasurementTime(value)).toBeNull();
  });
  it.each([
    ["2026-11-30T12:34:56Z", "2026-11-30T12:34:56.000Z"],
    ["2026-11-30T12:34:56.123456+01:00", "2026-11-30T11:34:56.123Z"],
    ["2026-01-01T00:30:00+01:00", "2025-12-31T23:30:00.000Z"],
    ["2024-02-29T00:00:00Z", "2024-02-29T00:00:00.000Z"],
  ])("normalizes valid ISO measurement %s", (input, expected) => {
    expect(readinessMeasurementTime(input)).toBe(expected);
  });
  it("does not coerce opaque timestamp values or access their getters", () => {
    let reads = 0;
    const value = {
      toString() {
        reads += 1;
        return "SYNTHETIC-PRIVATE-TIME";
      },
    };
    expect(readinessMeasurementTime(value)).toBeNull();
    expect(
      readinessMeasurementTime(
        new Proxy(
          {},
          {
            get() {
              throw new Error("Do not inspect");
            },
          },
        ),
      ),
    ).toBeNull();
    expect(reads).toBe(0);
  });
  it.each(["PostgreSQL", "Redis", "dependency readiness"])(
    "prioritizes a known %s outage while preserving other unknown signals",
    (known) => {
      const system = fixture();
      if (known === "PostgreSQL") {
        system.database.status = "UNAVAILABLE";
        system.redis.health = "UNSUPPORTED";
        system.readiness = undefined;
      }
      if (known === "Redis") {
        system.redis.health = "UNAVAILABLE";
        system.database.status = "UNSUPPORTED";
        system.readiness = undefined;
      }
      if (known === "dependency readiness") {
        system.readiness!.status = "UNAVAILABLE";
        system.database.status = "UNSUPPORTED";
        system.redis.health = "UNSUPPORTED";
      }
      const guidance = systemHandoffs(system)[0];
      expect(guidance.nextAction).toContain(
        `Observed unavailable signals: ${known}.`,
      );
      expect(guidance.nextAction).toContain("Keep authentication fail-closed");
      expect(guidance.nextAction).toContain(
        "Other missing or unsupported measurements remain unverified",
      );
      expect(guidance.measurement).toContain(
        "not verified (missing or unsupported state)",
      );
      expect(guidance.escalation).toContain(
        "do not authorize infrastructure access or restart",
      );
    },
  );
  it("retains every known failed dependency instead of clearing it with missing readiness", () => {
    const system = fixture();
    system.database.status = "UNAVAILABLE";
    system.redis.health = "UNAVAILABLE";
    system.readiness = undefined;
    const guidance = systemHandoffs(system)[0];
    expect(guidance.nextAction).toContain(
      "Observed unavailable signals: PostgreSQL, Redis.",
    );
    expect(guidance.measurement).toContain("readiness: not verified");
  });

  it("keeps healthy dependency probes separate from process liveness and successful sign-in", () => {
    const handoff = systemHandoffs(fixture())[0];
    expect(handoff.measurement).toContain(
      "PostgreSQL: HEALTHY; Redis: HEALTHY; readiness: HEALTHY",
    );
    expect(handoff.measurement).toContain(
      "liveness 200 alone does not prove recovery",
    );
    expect(handoff.nextAction).toContain("approved synthetic sign-in");
  });
  it.each(["database", "redis", "readiness"] as const)(
    "handles unavailable %s without authorizing repairs",
    (key) => {
      const value = fixture();
      if (key === "redis") value.redis.health = "UNAVAILABLE";
      else value[key]!.status = "UNAVAILABLE";
      const handoff = systemHandoffs(value)[0];
      expect(handoff.nextAction).toContain("Keep authentication fail-closed");
      expect(handoff.escalation).toContain(
        "do not authorize infrastructure access or restart",
      );
    },
  );
  it.each([undefined, "unexpected-status"])(
    "does not invent missing/unsupported readiness (%s)",
    (value) => {
      const system = fixture();
      system.readiness = value ? { status: value, measured_at: "" } : undefined;
      const handoff = systemHandoffs(system)[0];
      expect(handoff.measurement).toContain(
        "not verified (missing or unsupported state)",
      );
      expect(handoff.nextAction).toContain("evidence is incomplete");
    },
  );
  it("does not convert a challenge or canary into write containment or provider approval", () => {
    const handoff = systemHandoffs(fixture()).find(
      (item) => item.id === "storage",
    )!;
    expect(handoff.measurement).toContain("health-route challenge: PASSED");
    expect(handoff.measurement).toContain("private canary: VERIFIED");
    expect(handoff.measurement).toContain(
      "object-write containment: NOT_VERIFIED",
    );
    expect(handoff.measurement).toContain("provider approval: NOT_VERIFIED");
    expect(handoff.nextAction).toContain(
      "separate authorized containment probe",
    );
    expect(handoff.escalation).toContain("Do not bypass the guard");
  });
  it("escalates integrity mismatch while keeping original evidence private", () => {
    const system = fixture();
    system.object_storage.canary = "INTEGRITY_MISMATCH";
    const handoff = systemHandoffs(system).find(
      (item) => item.id === "storage",
    )!;
    expect(handoff.nextAction).toContain("Preserve original versions");
    expect(handoff.escalation).toContain("assigned storage/security owners");
  });
  it("preserves missing storage, alert and worker states without reading counts as health", () => {
    const system = fixture();
    delete system.object_storage.canary;
    delete system.workers;
    delete system.alert_delivery;
    expect(JSON.stringify(systemHandoffs(system))).toContain(
      "not verified (missing or unsupported state)",
    );
    expect(
      systemHandoffs(system).find((item) => item.id === "workers")!.measurement,
    ).toContain("Persisted queue counts do not prove a running worker");
  });
  it("distinguishes TEST_ONLY receipts, unapproved responders and excluded workers", () => {
    const result = systemHandoffs(fixture());
    const alerts = result.find((item) => item.id === "alerts")!;
    expect(alerts.measurement).toContain("NOT_CONFIGURED");
    expect(alerts.measurement).toContain("NOT_APPROVED");
    expect(alerts.measurement).toContain("TEST_ONLY, not live paging");
    expect(alerts.escalation).toContain(
      "Do not assume someone has been notified",
    );
    const workers = result.find((item) => item.id === "workers")!;
    expect(workers.measurement).toContain("transcription: EXCLUDED");
    expect(workers.nextAction).toContain(
      "keep V1-excluded workers and providers disabled",
    );
  });
  it("never turns unrestricted scope into permission or an unsupported heartbeat into health", () => {
    const system = fixture();
    system.workers!.execution_scope!.writing = "NOT_RESTRICTED_BY_V1";
    system.workers!.process_health = "HEALTHY";
    const handoff = systemHandoffs(system).find(
      (item) => item.id === "workers",
    )!;
    expect(handoff.measurement).toContain(
      "Worker process health: not verified",
    );
    expect(handoff.measurement).toContain(
      "NOT_RESTRICTED_BY_V1 is not execution authorization",
    );
  });
  it("shows only fixed safe retry guidance for an unavailable snapshot", () => {
    const result = systemHandoffs(null);
    expect(result).toHaveLength(1);
    expect(result[0].measurement).toContain("No verified snapshot");
    expect(result[0].nextAction).toContain("Use Retry");
    expect(result[0].escalation).toContain("Never share credentials");
  });
  it("excludes synthetic secret and arbitrary API fields from guidance and destinations", () => {
    const canary = "SYNTHETIC-PRIVATE-CANARY";
    const system = JSON.parse(
      JSON.stringify(fixture()).replaceAll(
        /HEALTHY|VERIFIED|NOT_APPROVED|NOT_CONFIGURED|EXCLUDED/g,
        canary,
      ),
    );
    system.database.failure_category = canary;
    system.runbook = `https://example.invalid/${canary}`;
    system.workers.queues = { [canary]: { [canary]: 1 } };
    system.workers.execution_scope[canary] = canary;
    const output = JSON.stringify(systemHandoffs(system));
    expect(output.includes(canary)).toBe(false);
    expect(output.includes("example.invalid")).toBe(false);
  });
  it("never examines opaque thrown values or exposes synthetic signing material", () => {
    let reads = 0;
    const canary = "SYNTHETIC-EXCEPTION-CANARY";
    const error = new Error(canary);
    Object.defineProperty(error, "message", {
      get() {
        reads += 1;
        return canary;
      },
    });
    for (const cause of [
      error,
      canary,
      null,
      new Proxy(
        {},
        {
          get() {
            throw new Error("Do not inspect");
          },
        },
      ),
    ]) {
      expect(systemSnapshotFailure(cause)).toBe(SYSTEM_SNAPSHOT_UNAVAILABLE);
    }
    expect(reads).toBe(0);
    expect(SYSTEM_SNAPSHOT_UNAVAILABLE.includes(canary)).toBe(false);
    // Unsafe control remains in memory: prove that the getter detector works.
    void error.message;
    expect(reads).toBe(1);
  });
  it("pins every trusted link to an existing repository document and heading", () => {
    for (const href of Object.values(operatorRunbooks)) {
      const url = new URL(href);
      expect(url.origin).toBe("https://github.com");
      const prefix =
        "/moaltamimi-unbiasedtalent/PrufAI/blob/abdf5deee05c637100c8500fb32398e963d88726/";
      expect(url.pathname.startsWith(prefix)).toBe(true);
      const path = fileURLToPath(
        new URL(
          `../../../../../${url.pathname.slice(prefix.length)}`,
          import.meta.url,
        ),
      );
      expect(existsSync(path)).toBe(true);
      if (url.hash)
        expect(readFileSync(path, "utf8").toLowerCase()).toContain(
          `## ${url.hash.slice(1).replaceAll("-", " ")}`,
        );
    }
  });
  it("keeps System authentication failures in the private enrollment project", () => {
    const browserDir = fileURLToPath(
      new URL("../../../../../tests/browser/", import.meta.url),
    );
    const sandboxModule = {
      exports: {} as {
        projects: {
          name: string;
          testMatch?: string | string[];
          testIgnore?: string[];
          outputDir?: string;
        }[];
      },
    };
    runInNewContext(
      readFileSync(path.join(browserDir, "playwright.config.cjs"), "utf8"),
      {
        module: sandboxModule,
        __dirname: browserDir,
        URL,
        process: {
          env: {
            PRUFAI_E2E_BASE_URL: "http://127.0.0.1:1",
            PRUFAI_E2E_ALLOW_DEMO: "1",
            PRUFAI_E2E_ARTIFACT_DIR: "/public/synthetic-uploads",
            PRUFAI_E2E_ENROLLMENT_CAPTURE: "/private/synthetic/messages.jsonl",
          },
        },
        require: (name: string) => {
          if (name === "node:path") return path;
          if (name === "node:os") return os;
          if (name === "@playwright/test")
            return { defineConfig: (value: unknown) => value };
          throw new Error("Unexpected browser configuration dependency");
        },
      },
    );
    const projects = sandboxModule.exports.projects;
    const pattern = "**/system-handoff.spec.cjs";
    expect(
      projects.find((project) => project.name === "regression")!.testIgnore,
    ).toContain(pattern);
    const privateProject = projects.find(
      (project) => project.name === "enrollment",
    )!;
    expect(privateProject.testMatch).toContain(pattern);
    expect(privateProject.outputDir).toBe("/private/synthetic/browser-results");
    expect(
      privateProject.outputDir!.startsWith("/public/synthetic-uploads"),
    ).toBe(false);
  });
});
