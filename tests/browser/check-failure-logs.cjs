const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const {
  closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, readSync, rmSync, symlinkSync, writeFileSync,
} = require("node:fs");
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

// Faults are injected only in the isolated staging child. The launcher and
// staging code have no test-mode switches.
const stagingFault = `
import os, runpy, stat, sys
fault = os.environ["CASE"]
write, close, link, open_fd = os.write, os.close, os.link, os.open
pread, inspect = os.pread, os.stat
summary = os.path.join(sys.argv[-1], "summary.txt")
replacement = os.environ["PROBE"] + ".replacement"
reads = 0
checked_fd = None
def acquire(name, flags, *args, **kwargs):
    fd = open_fd(name, flags, *args, **kwargs)
    if fault == "late-swap" and flags & os.O_APPEND:
        hit()
        os.rename(sys.argv[1], sys.argv[1] + ".original")
        os.mkdir(sys.argv[1])
    return fd
def hit():
    with open(os.environ["PROBE"] + ".hit", "xb"):
        pass
def publish(*args, **kwargs):
    if fault == "late-stale":
        hit()
        with open(os.path.join(sys.argv[1], "summary.txt"), "x") as f:
            f.write("late")
    link(*args, **kwargs)
    if fault == "replace":
        hit()
        os.replace(replacement, summary)
    if fault == "same-metadata":
        before = inspect(summary)
        with open(summary, "r+b") as f:
            f.write(b"!" * before.st_size)
        os.utime(summary, ns=(before.st_atime_ns, before.st_mtime_ns))
        after = inspect(summary)
        if os.path.samestat(before, after) and before.st_size == after.st_size and before.st_mtime_ns == after.st_mtime_ns:
            hit()
def read(fd, length, offset):
    global reads, checked_fd
    data = pread(fd, length, offset)
    reads += 1
    if fault == "after-readback" and reads == 1:
        if os.pwrite(fd, b"!" * len(data), 0) == len(data):
            hit()
    if reads == 2:
        checked_fd = fd
        if fault == "after-final-read":
            os.replace(replacement, summary)
            hit()
        if fault == "final-short":
            hit()
            return data[:-1]
        if fault == "final-read-error":
            hit()
            raise OSError("private")
    return data
def snapshot(name, *args, **kwargs):
    info = inspect(name, *args, **kwargs)
    if fault == "after-snapshot" and name == "summary.txt" and os.path.exists(replacement):
        os.replace(replacement, summary)
        hit()
    return info
def put(fd, data):
    if fault == "write":
        hit()
        raise OSError("private")
    if fault == "short":
        hit()
        return write(fd, data[:-1])
    return write(fd, data)
def finish(fd):
    regular = stat.S_ISREG(os.fstat(fd).st_mode)
    close(fd)
    if regular:
        if fault == "close" or (fault == "final-close" and fd == checked_fd):
            hit()
            raise OSError("private")
        if fault == "swap":
            hit()
            os.rename(sys.argv[1], sys.argv[1] + ".original")
            os.mkdir(sys.argv[1])
os.write, os.close, os.link, os.open = put, finish, publish, acquire
os.pread, os.stat = read, snapshot
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`;

function verifyDestinations(root, runner, raw) {
  // Stop before any service is contacted. Exercise the real EXIT trap for
  // failures and signals. A blocked FIFO must not trap the test's timeout.
  const script = `
    if [[ "$CASE" == cleanup ]]; then
      mktemp() { command mktemp -d "$PROBE.private.XXXXXXXX"; }
      rm() { return 77; }
    fi
    python3() {
      if [[ "$1" == -I ]]; then
        if [[ -z "$FAULT" ]]; then command python3 "$@"; return $?; fi
        shift 2
        command python3 -I -S -c "$FAULT" "$@"
        return $?
      fi
      printf '%s' "$PRUFAI_E2E_ARTIFACT_DIR" >"$PROBE"
      for file in api.log web.log error-context.md; do
        printf '%s' "$PRIVATE_LOG" >"$PRUFAI_E2E_ARTIFACT_DIR/$file"
      done
      printf '%s' "$PRIVATE_LOG" >&2
      if [[ "$SIGNAL" != FAIL ]]; then kill -s "$SIGNAL" "$$"; fi
      return 1
    }
    source "$1"
  `;
  const faults = [
    "write", "short", "close", "swap", "late-stale", "replace", "late-swap",
    "after-readback", "same-metadata", "after-snapshot", "after-final-read",
    "final-short", "final-read-error", "final-close",
  ];
  const modes = [
    "fresh", "existing-dir", "stale", "hardlink", "symlink", "dangling", "folder",
    "dirlink", "broken-dirlink", "ancestor", "fifo", "fifo-link", "fifo-alone",
    "fifo-link-alone", "output-pipe", "output-link", ...faults,
  ];
  for (const [signal, status] of [["FAIL", 1], ["INT", 130], ["TERM", 143]]) {
    for (const mode of signal === "FAIL" ? [...modes, "cleanup"] : modes) {
      const base = mkdtempSync(path.join(root, "stage-"));
      const target = path.join(base, "target");
      const stale = path.join(base, "stale");
      const probe = path.join(base, "probe");
      const output = path.join(base, "output");
      const parent = path.join(base, "upload");
      const dir = mode === "ancestor" ? path.join(parent, "child") : parent;
      const summary = path.join(dir, "summary.txt");
      mkdirSync(target);
      writeFileSync(stale, raw);
      if (["dirlink", "broken-dirlink", "ancestor"].includes(mode)) {
        symlinkSync(mode === "broken-dirlink" ? target + ".absent" : target, parent);
      } else if (mode !== "fresh") mkdirSync(dir);
      if (mode === "stale") writeFileSync(summary, raw);
      if (mode === "existing-dir") writeFileSync(output, "previous=value\n");
      if (mode === "hardlink") linkSync(stale, summary);
      if (mode === "symlink") symlinkSync(stale, summary);
      if (mode === "dangling") symlinkSync(stale + ".absent", summary);
      if (mode === "folder") mkdirSync(summary);
      const replace = ["replace", "after-snapshot", "after-final-read"].includes(mode);
      if (replace) writeFileSync(probe + ".replacement", raw);
      if (mode === "output-link") symlinkSync(stale, output);
      if (mode === "output-pipe" && spawnSync("mkfifo", [output]).status !== 0) {
        throw new Error("output_pipe_fixture_failed");
      }
      let reader;
      if (mode.startsWith("fifo")) {
        const pipe = mode.includes("link") ? path.join(base, "pipe") : summary;
        if (spawnSync("mkfifo", [pipe]).status !== 0) throw new Error("fifo_fixture_failed");
        if (pipe !== summary) symlinkSync(pipe, summary);
        if (!mode.endsWith("alone")) reader = openSync(pipe, constants.O_RDONLY | constants.O_NONBLOCK);
      }
      try {
        const original = lstatSync(summary, { throwIfNoEntry: false });
        const child = spawnSync("bash", ["-c", script, "probe", runner], {
          env: {
            PATH: process.env.PATH, DATABASE_URL: "postgresql+psycopg://invalid",
            PRUFAI_BROWSER_TOOL_DIR: root, PRUFAI_E2E_ARTIFACT_DIR: dir,
            PRIVATE_LOG: raw, PROBE: probe, SIGNAL: signal, GITHUB_OUTPUT: output,
            CASE: mode, FAULT: faults.includes(mode) ? stagingFault : "",
          },
          timeout: 10_000, killSignal: "SIGKILL",
        });
        const expected = mode === "cleanup" ? "BROWSER_CLEANUP = FAIL\n" :
          "BROWSER_PREFLIGHT = " + (status === 1 ? "FAIL" : "INTERRUPTED") + "\n";
        const publish = ["fresh", "existing-dir", "cleanup"].includes(mode);
        const flag = existsSync(output) && lstatSync(output).isFile() ? readFileSync(output, "utf8") : "";
        const prefix = mode === "existing-dir" ? "previous=value\n" : "";
        const privateDir = readFileSync(probe, "utf8");
        if (child.status !== status || child.stdout.toString() !== expected || child.stderr.length ||
            existsSync(privateDir) !== (mode === "cleanup") || flag !== prefix + (publish ? "summary=ready\n" : "") ||
            readFileSync(stale, "utf8") !== raw || existsSync(stale + ".absent") ||
            readdirSync(target).length || (mode === "stale" && readFileSync(summary, "utf8") !== raw)) {
          throw new Error("private_launcher_cleanup_failed");
        }
        if (original) {
          const retained = lstatSync(summary);
          if (original.dev !== retained.dev || original.ino !== retained.ino || original.mode !== retained.mode) {
            throw new Error("existing_destination_changed");
          }
        }
        if (faults.includes(mode) !== existsSync(probe + ".hit") ||
            (mode === "late-stale" && readFileSync(summary, "utf8") !== "late") ||
            (replace && readFileSync(summary, "utf8") !== raw) ||
            (["after-readback", "same-metadata"].includes(mode) &&
              readFileSync(summary, "utf8") !== "!".repeat(expected.length)) ||
            (["write", "short", "close", "swap"].includes(mode) && readdirSync(dir).length)) {
          throw new Error("staging_fault_not_contained");
        }
        if (publish && (files(dir).length !== 1 || !lstatSync(summary).isFile() ||
            readFileSync(summary, "utf8") !== expected)) throw new Error("invalid_staged_summary");
        if (reader !== undefined && readSync(reader, Buffer.alloc(1)) !== 0) throw new Error("fifo_write");
      } finally {
        if (reader !== undefined) closeSync(reader);
      }
    }
  }
}

function verifyContainment(root, checked, secrets, marker, unexpected) {
  // Exercise the real launcher traps in a private child. Stop at the first
  // Python preflight, before creating any services or contacting a database.
  const runner = path.resolve(__dirname, "../../scripts/run-integrated-browser.sh");
  const raw = "GET /exam-attempts/" + marker + " HTTP/1.1\n" +
    "Protocol error " + JSON.stringify(secrets) + "\n";
  verifyDestinations(root, runner, raw);

  // Include the real eight-fault reporter, a raw log, and hostile fields in
  // an otherwise valid replay diagnostic. Only fixed categories may survive.
  const file = path.join(root, "untrusted.log");
  writeFileSync(file, Buffer.concat([checked.stdout, checked.stderr, Buffer.from(
    "\n" + raw + "Error: reset_replay_check unexpected_redirect (308)\n" +
    "Error: LiD replay request unreadable\nLID_REPLAY_DIAGNOSTIC = " +
    JSON.stringify({ save: "FAILED", writer: marker, ...secrets }) + "\n",
  )]));
  if (!unexpected(readFileSync(file))) throw new Error("private_control_not_detected");
  const safe = spawnSync(process.execPath, [
    path.join(__dirname, "browser-evidence.cjs"), "journeys", "1", file,
  ]);
  if (safe.status !== 0 || safe.stderr.length || unexpected(safe.stdout) ||
      !safe.stdout.includes("reset_replay_check unexpected_redirect") ||
      !safe.stdout.includes("LiD replay request unreadable") ||
      !safe.stdout.includes('"save":"FAILED"') || !safe.stdout.includes('"writer":"UNKNOWN"') ||
      !["setup", "observation", "accessibility", "cleanup"].every((category) =>
        safe.stdout.includes("Candidate title " + category + " unavailable"))) {
    throw new Error("private_projection_failed");
  }
  console.log("BROWSER_EVIDENCE_CHECK = PASS (private logs, fixed categories, failure and signal cleanup)");
}

function verify(root) {
  const cli = process.argv[2];
  if (!cli) throw new Error("playwright_cli_missing");
  require("./check-journey-evidence.cjs")(cli, root);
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
  };
  // Preserve the private enrollment form-snapshot control in this child only.
  if (process.env.PRUFAI_FAILURE_LOG_UNSAFE_CONTROL !== undefined) delete process.env.PLAYWRIGHT_NO_COPY_PROMPT;
  `, { mode: 0o600 });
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
  delete env.PRUFAI_FAILURE_LOG_UNSAFE_CONTROL;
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
        path.basename(file) !== ".last-run.json" || unexpected(readFileSync(file)))) {
    throw new Error("title_reporter_check_failed");
  }
  verifyContainment(root, checked, secrets, titleMarker, unexpected);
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
