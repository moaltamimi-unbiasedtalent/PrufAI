const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { mkdtempSync, mkdirSync, readFileSync, readdirSync, copyFileSync, rmSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const cases = [
  "connection_probe transport_unavailable",
  "timeout_probe request_timeout",
  "status_probe unexpected HTTP status",
  "denial_probe unexpected HTTP status",
  "reset_probe transport_unavailable",
  "assertion_probe unexpected HTTP status",
];
const redirects = [301, 302, 303, 307, 308].map((status) => "redirect guard " + status);

function contains(buffer, secrets) {
  return Object.values(secrets).some((secret) => buffer.includes(secret));
}

function files(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

function verify(root) {
  const cli = process.argv[2];
  if (!cli) throw new Error("playwright_cli_missing");
  const secrets = Object.fromEntries(
    ["access", "refresh", "invitation", "reset", "password", "form", "response"]
      .map((key) => [key, randomUUID()]),
  );
  const uploads = path.join(root, "uploads");
  const capture = path.join(root, "private");
  for (const directory of [uploads, capture]) mkdirSync(directory, { mode: 0o700 });
  const config = path.join(root, "playwright.config.cjs");
  writeFileSync(config, `module.exports = {
    ...require(${JSON.stringify(path.join(__dirname, "playwright.config.cjs"))}),
    testDir: __dirname, timeout: 20_000
  };\n`, { mode: 0o600 });
  copyFileSync(path.join(__dirname, "failure-log-fixture.cjs"), path.join(root, "pilot-enrollment.spec.cjs"));
  const env = {
    ...process.env,
    PRUFAI_E2E_BASE_URL: "http://127.0.0.1:1",
    PRUFAI_E2E_ALLOW_DEMO: "1",
    PRUFAI_E2E_ARTIFACT_DIR: uploads,
    PRUFAI_E2E_ENROLLMENT_CAPTURE: path.join(capture, "messages.jsonl"),
    PRUFAI_ENROLLMENT_PROBE_HELPER: path.join(__dirname, "enrollment-probes.cjs"),
    PRUFAI_FAILURE_LOG_SENTINELS: JSON.stringify(secrets),
  };
  for (const key of ["DEBUG", "DEBUG_FILE", "PWDEBUG", "NODE_DEBUG", "NODE_DEBUG_NATIVE"]) delete env[key];
  const args = [cli, "test", "--config", config];
  const run = (extraEnv, ...flags) => spawnSync(process.execPath, [...args, ...flags], {
    cwd: root, env: { ...env, ...extraEnv }, timeout: 90_000, maxBuffer: 2 * 1024 * 1024,
  });

  // Run the original unsafe call as a negative control. Pipes are private, and
  // neither child output nor any secret is ever forwarded to the parent reporter.
  const unsafe = run({ PRUFAI_FAILURE_LOG_UNSAFE_CONTROL: "1" }, "--project=enrollment", "--grep", "connection failure");
  if (unsafe.status !== 1 || !unsafe.stdout?.includes(secrets.access) ||
      !unsafe.stdout.includes(secrets.refresh)) {
    throw new Error("negative_control_not_detected");
  }
  const safe = run({ PRUFAI_FAILURE_LOG_UNSAFE_CONTROL: "0" }, "--project=enrollment");
  if (!safe.stdout || !safe.stderr || contains(safe.stdout, secrets) || contains(safe.stderr, secrets)) {
    throw new Error("secret_detected_in_reporter_output");
  }
  if (safe.status !== 1 || !/^\s*6 failed(?:\s|$)/m.test(safe.stdout.toString()) ||
      !cases.every((message) => safe.stdout.includes(message)) ||
      safe.stdout.includes("loopback server must receive")) {
    throw new Error("expected_failures_not_observed");
  }
  if (!/^\s*5 passed(?:\s|$)/m.test(safe.stdout.toString()) ||
      !redirects.every((title) => safe.stdout.includes(title))) {
    throw new Error("redirect_regression_failed");
  }
  const publicFiles = files(uploads);
  // Even an opaque archive here could hide a sentinel.
  if (publicFiles.length !== 0) throw new Error("enrollment_output_in_upload_directory");
  const privateFiles = files(capture);
  if (privateFiles.some((file) => !/[/\\](?:error-context\.md|\.last-run\.json)$/.test(file))) {
    throw new Error("unexpected_private_artifact");
  }
  if (!privateFiles.some((file) => path.basename(file) === "error-context.md" &&
      readFileSync(file).includes(secrets.form))) {
    throw new Error("private_form_snapshot_not_observed");
  }

  // Keep the actual list reporter in a private child. A short, random
  // prefix remains detectable even in a truncated parser excerpt.
  copyFileSync(path.join(__dirname, "lid-replay-failure-fixture.cjs"),
    path.join(root, "standards-technical-lid-practice.spec.cjs"));
  const marker = "Q" + randomUUID().slice(0, 8);
  const replay = (unsafe) => run({
    PRUFAI_REPLAY_HELPER: path.join(__dirname, "lid-replay-diagnostics.cjs"),
    PRUFAI_REPLAY_MARKER: marker,
    PRUFAI_REPLAY_UNSAFE: unsafe,
  }, "--project=lid-practice");
  const exposed = replay("1");
  if (exposed.status !== 1 || !exposed.stdout?.includes(marker)) {
    throw new Error("unsafe_replay_control_not_detected");
  }
  const protectedRun = replay("0");
  const messages = ["LiD replay response unreadable", "LiD replay request unreadable",
    "LiD persisted answer differs", "LiD retry differs",
    "LiD original confirmation assertion", "LiD closed page assertion"];
  if (protectedRun.status !== 1 || !protectedRun.stdout || !protectedRun.stderr ||
      !/^\s*6 failed(?:\s|$)/m.test(protectedRun.stdout.toString()) ||
      !messages.every((message) => protectedRun.stdout.includes("Error: " + message)) ||
      [protectedRun.stdout, protectedRun.stderr].some((stream) =>
        stream.includes(marker) || contains(stream, secrets) || stream.includes("Test timeout"))) {
    throw new Error("replay_reporter_check_failed");
  }
  if (files(uploads).length || files(capture).some((file) => readFileSync(file).includes(marker))) {
    throw new Error("replay_output_retained");
  }
  console.log("LID_REPLAY_REPORTER_CHECK = PASS (6 expected failures, 1 unsafe control detected, 0 upload files)");

  // Keep the unsafe control in a separate private child. Check teardown
  // failures too, including a failed cleanup after an earlier error.
  copyFileSync(path.join(__dirname, "candidate-title-failure-fixture.cjs"),
    path.join(root, "standards-technical-lid-practice.spec.cjs"));
  const titleMarker = "T" + randomUUID().slice(0, 8);
  const titleCapture = path.join(root, "title-private");
  mkdirSync(titleCapture, { mode: 0o700 });
  const title = (unsafe) => run({
    PRUFAI_E2E_ENROLLMENT_CAPTURE: path.join(titleCapture, "messages.jsonl"),
    PRUFAI_TITLE_HELPER: path.join(__dirname, "candidate-title.cjs"),
    PRUFAI_TITLE_MARKER: titleMarker,
    PRUFAI_TITLE_UNSAFE: unsafe,
  }, "--project=lid-practice");
  const detector = title("1");
  if (detector.status !== 1 || !detector.stdout?.includes(titleMarker) ||
      ![secrets.access, secrets.response, secrets.form].every((value) => detector.stdout.includes(value))) {
    throw new Error("unsafe_title_control_not_detected");
  }
  const checked = title("0");
  const output = checked.stdout?.toString() || "";
  const categories = [...output.matchAll(/Error: Candidate title (\w+) unavailable/g)]
    .map(([, phase]) => phase);
  const unexpected = (bytes) => bytes.includes(titleMarker) || contains(bytes, secrets) ||
    /Protocol error|CDPSession\.|Target closed|Test timeout|\/candidate\/exams\/de-|_rsc=|Bearer /.test(bytes.toString());
  if (checked.status !== 1 || !checked.stderr || !/^\s*8 failed(?:\s|$)/m.test(output) ||
      unexpected(checked.stdout) || unexpected(checked.stderr) ||
      categories.join(" ") !== "setup observation accessibility accessibility accessibility cleanup cleanup cleanup" ||
      files(uploads).length || files(titleCapture).some((file) =>
        !/[/\\](?:error-context\.md|\.last-run\.json)$/.test(file) || unexpected(readFileSync(file)))) {
    throw new Error("title_reporter_check_failed");
  }
  console.log("CANDIDATE_TITLE_REPORTER_CHECK = PASS (8 expected failures, 1 unsafe control detected, 0 upload files)");
  return `${cases.length} expected failures, 1 unsafe control detected, ${privateFiles.length} private diagnostic files, ${publicFiles.length} upload files`;
}

let root;
try {
  const replay = spawnSync(process.execPath, [
    path.join(__dirname, "check-lid-replay-diagnostics.cjs"),
  ], { timeout: 10_000 });
  if (replay.status !== 0 || replay.stdout.length || replay.stderr.length) {
    throw new Error("replay_diagnostic_check_failed");
  }
  console.log("LID_REPLAY_REDACTION_CHECK = PASS");
  root = mkdtempSync(path.join(os.tmpdir(), "prufai-failure-log-"));
  console.log("FAILURE_LOG_SECRET_CHECK = PASS (" + verify(root) + ")");
  console.log("ENROLLMENT_REDIRECT_CHECK = PASS (5 status codes, 10 redirect denials, 10 same-origin checks, 0 second-origin requests)");
} catch {
  console.error("FAILURE_LOG_SECRET_CHECK = FAIL");
  process.exitCode = 1;
} finally {
  if (root) rmSync(root, { recursive: true, force: true });
}
