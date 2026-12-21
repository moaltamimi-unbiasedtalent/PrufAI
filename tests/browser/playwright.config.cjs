const path = require("node:path");
const os = require("node:os");
const { defineConfig } = require("@playwright/test");

// Even without tracing, Playwright 1.56 snapshots the DOM on failure.
// Apply to workers launched directly as well as the integrated runner.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";

const baseURL = process.env.PRUFAI_E2E_BASE_URL;
const capture = process.env.PRUFAI_E2E_ENROLLMENT_CAPTURE;
const enrollmentSpec = "**/pilot-enrollment.spec.cjs";
const handoffSpec = "**/system-handoff.spec.cjs";
const lidSpec = "**/standards-technical-lid-practice.spec.cjs";
if (!baseURL || process.env.PRUFAI_E2E_ALLOW_DEMO !== "1") {
  throw new Error(
    "Set PRUFAI_E2E_BASE_URL and PRUFAI_E2E_ALLOW_DEMO=1 for an isolated demo database.",
  );
}
const target = new URL(baseURL);
if (
  target.protocol !== "http:" ||
  !["127.0.0.1", "localhost"].includes(target.hostname)
) {
  throw new Error(
    "Integrated demo acceptance only targets a local HTTP application.",
  );
}

const reporter = [["list"]];
const run = process.env.PRUFAI_BROWSER_EVIDENCE_RUN;
if (run) {
  reporter.push([
    require.resolve("./journey-reporter.cjs"),
    { directory: path.dirname(capture), run },
  ]);
}

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: "*.spec.cjs",
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter,
  outputDir: path.join(
    process.env.PRUFAI_E2E_ARTIFACT_DIR || "/tmp/prufai-integrated-browser",
    "results",
  ),
  projects: [
    { name: "regression", testIgnore: [enrollmentSpec, lidSpec, handoffSpec] },
    {
      name: "lid-practice",
      testMatch: lidSpec,
      outputDir: capture
        ? path.join(path.dirname(capture), "lid-results")
        : path.join(os.tmpdir(), "prufai-unconfigured-lid-results"),
    },
    {
      name: "enrollment",
      testMatch: [enrollmentSpec, handoffSpec],
      // Playwright may write a DOM snapshot even with tracing disabled. Keep
      // this project's entire output outside the GitHub upload directory.
      outputDir: capture
        ? path.join(path.dirname(capture), "browser-results")
        : path.join(os.tmpdir(), "prufai-unconfigured-enrollment-results"),
    },
  ],
  use: {
    baseURL,
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    viewport: { width: 1280, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
