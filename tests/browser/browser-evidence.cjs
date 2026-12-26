// Only this projection leaves the private launcher directory. Never forward a
// reporter line, attachment, error message or service response verbatim.
const { closeSync, constants, fstatSync, openSync, readFileSync, readdirSync } = require("node:fs");
const path = require("node:path");
const { stripVTControlCharacters } = require("node:util");
const { diagnostic } = require("./lid-replay-diagnostics.cjs");

const [phase, status, file, run, scope] = process.argv.slice(2);
if (!["preflight", "fixtures", "build", "api_startup", "web_startup", "journeys"].includes(phase)) {
  process.exit(1);
}
const result = status === "0" ? "PASS" : ["130", "143"].includes(status) ? "INTERRUPTED" : "FAIL";
if (phase !== "journeys") {
  console.log("BROWSER_" + phase.toUpperCase() + " = " + result);
  process.exit(0);
}

// A result can only identify a declaration in this checked-out test suite.
// Never render the runtime title (including parameter values).
const practice = "standards-technical-lid-practice.spec.cjs";
const specs = new Map();
for (const name of readdirSync(__dirname).filter((n) => n.endsWith(".spec.cjs"))) {
  const project =
    name === practice
      ? "lid-practice"
      : ["pilot-enrollment.spec.cjs", "system-handoff.spec.cjs"].includes(name)
        ? "enrollment"
        : "regression";
  const source = readFileSync(path.join(__dirname, name), "utf8");
  specs.set(name, { project, lines: source.split("\n") });
}

const audits = new Map([
  [
    "LiD Standards, institution and candidate run the real Berlin practice journey with separate thresholds",
    ["timer-milestone", "result-withheld", "result-available", "result-error", "result-recovered"],
  ],
  [
    "Berlin localized routes announce German loading and recover from the initial runtime outage",
    ["initial-loading", "runtime-outage"],
  ],
  [
    "E05B synthetic accessibility audits preparation, answers, overview, save errors, retry and submission",
    [
      "login",
      "preparation",
      "ready-to-start",
      "started-answers",
      "overview-1280-css-zoom-1",
      "overview-320-css-zoom-1",
      "overview-640-css-zoom-2",
      "save-in-progress",
      "save-error",
      "retry-confirmed",
      "network-interruption",
      "submission-dialog",
      "dialog-dismissed",
    ],
  ],
]);

// Ownership is defined independently of the claims in the receipt. A test
// cannot borrow another test's allowlisted control, even on a failed run.
const upgrade = 'test(`Berlin writer upgrade retains version-${legacyVersion} queued answers and legacy fences until explicit recovery`,';
const recovery = "Berlin rejection recovery preserves newer and legacy fences and fails closed on verification errors";
const owners = new Map([
  ["LiD Standards, institution and candidate run the real Berlin practice journey with separate thresholds",
    ["LID_EXPIRY_ORDER_CHECK"]],
  ["Berlin held attempt lock keeps startup read-only until explicit recovery", ["BARRIER_LOCK_STARTUP"]],
  ["Berlin cross-partition writer authority blocks silent submission and retains the original pending operation",
    ["WRITER_CROSS_PARTITION"]],
  ["Berlin writer fencing persists through API restart and recovers an in-flight submission after explicit takeover",
    ["WRITER_RESTART_AND_SUBMISSION"]],
  ["Berlin legacy fence stays unknown through takeovers and permits only an explicit authenticated submission retry",
    ["LEGACY_FENCE_RETRY_A9", "LEGACY_FENCE_PROVENANCE"]],
]);
const boundaries = ["newer", "legacy", "runtime-failure", "storage-failure", "submitted", "expired"]
  .map((scenario) => "REJECTION_RECOVERY_BOUNDARY = PASS (" + scenario + ")");
const controls = new Map(
  specs.get(practice).lines.flatMap((line) => {
    const match =
      /^\s*"(LID_EXPIRY_ORDER_CHECK|BARRIER_LOCK_STARTUP|WRITER_\w+|LEGACY_FENCE_\w+) = PASS \(([^"\n]+)\)",$/.exec(
        line,
      );
    return match ? [[match[1], match[1] + " = PASS (" + match[2] + ")"]] : [];
  }),
);

// The launcher supplies no selection flag. A receipt cannot downgrade a full
// run to a subset. Consume the checked-out declarations as a multiset so
// terminal order is irrelevant and substitution cannot hide a missing test.
function declarations() {
  const remaining = new Map();
  for (const [spec, source] of specs) {
    source.lines.forEach((text, i) => {
      if (!/^\s*test\(/.test(text)) return;
      const title = /^\s*test\("([^"\n]+)",/.exec(text)?.[1] || "";
      const storage = spec === practice && text.trimStart().startsWith(upgrade);
      // Non-evidence parameterized declarations (languages and clock skews)
      // run twice. Explicitly selected synthetic loops have their own case sets.
      const loop = source.lines[i - 1] || "";
      const pair =
        (spec === "pilot-enrollment.spec.cjs" && /^for \(const german of \[false, true\]/.test(loop)) ||
        (spec === "recorded-audio-corrective.spec.cjs" && /^for \(const offset of \[-60_000, 60_000\]/.test(loop));
      const syntheticLoop = scope === "--selected" && spec !== practice && !pair &&
        !title && /^\s*for\s*\(/.test(loop);
      const key = spec + ":" + (i + 1);
      const required = storage ? ["WRITER_STORAGE_UPGRADE"] : owners.get(title) || [];
      const expected = title === recovery ? boundaries : required.map((name) => controls.get(name));
      for (const variant of storage ? [3, 4] : [0]) {
        remaining.set(key + ":" + variant, {
          title,
          expected: spec === practice ? expected : [],
          count: pair ? 2 : syntheticLoop ? Infinity : 1,
        });
      }
    });
  }
  return remaining;
}

function requireEvidence(ok) {
  if (!ok) throw new Error("invalid_journey_evidence");
}

function readReceipt() {
  const fd = openSync(
    path.join(path.dirname(file), "journeys.json"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = fstatSync(fd);
    requireEvidence(info.isFile() && info.nlink === 1 && info.size <= 1024 * 1024);
    const bytes = readFileSync(fd, "utf8");
    const record = JSON.parse(bytes);
    requireEvidence(Array.isArray(record) && record.length === 4 && JSON.stringify(record) === bytes);
    return record;
  } finally {
    closeSync(fd);
  }
}

// Validate the complete handoff before emitting even the first success claim.
function project() {
  const [id, outcome, plan, results] = readReceipt();
  requireEvidence(/^[a-f0-9-]{36}$/.test(run) && id === run && ["passed", "failed"].includes(outcome));
  requireEvidence(Array.isArray(plan) && plan.length > 0 && plan.length <= 9999);
  requireEvidence(Array.isArray(results) && results.length === plan.length);
  requireEvidence(scope === undefined || scope === "--selected");
  const remaining = declarations();
  const completed = new Set();
  const observedAudits = new Set();
  const counts = { passed: 0, failed: 0, skipped: 0 };
  const lines = ["Running " + plan.length + " tests"];
  for (const row of results) {
    requireEvidence(Array.isArray(row) && row.length === 3);
    const [index, actual, claims] = row;
    requireEvidence(Number.isInteger(index) && !completed.has(index));
    completed.add(index);
    const entry = plan[index];
    requireEvidence(Array.isArray(entry) && (entry.length === 3 ||
      (entry.length === 4 && [3, 4].includes(entry[3]))));
    const [project, spec, line, variant = 0] = entry;
    const source = specs.get(spec);
    requireEvidence(source && source.project === project && Number.isInteger(line));
    const key = spec + ":" + line + ":" + variant;
    const owner = remaining.get(key);
    requireEvidence(owner);
    if (--owner.count === 0) remaining.delete(key);
    const { title } = owner;
    const requiredControls = new Set(owner.expected);
    requireEvidence(["passed", "failed", "timedOut", "skipped"].includes(actual));
    const state = actual === "timedOut" ? "failed" : actual;
    counts[state]++;
    const mark = { passed: "✓", failed: "✘", skipped: "-" }[state];
    lines.push(mark + " " + (index + 1) + " [" + project + "] " + title);
    const expected = new Set(spec === practice ? audits.get(title) : []);
    requireEvidence(Array.isArray(claims));
    for (const claim of claims) {
      requireEvidence(spec === practice && Array.isArray(claim) && claim.length === 2);
      const [type, value] = claim;
      requireEvidence(typeof value === "string");
      if (type === "prufai-audit") {
        const match = /^([a-z0-9-]+) (none|color-contrast|review-required)$/.exec(value);
        requireEvidence(match && expected.delete(match[1]) && !observedAudits.has(match[1]));
        observedAudits.add(match[1]);
        if (state === "passed")
          lines.push("E05B_AUDIT " + match[1] + " PASS; manual-review-rules=" + match[2]);
      } else {
        requireEvidence(type === "prufai-control" && requiredControls.delete(value));
        if (state === "passed") lines.push(value);
      }
    }
    requireEvidence(state !== "passed" || (expected.size === 0 && requiredControls.size === 0));
  }
  requireEvidence(scope === "--selected" || remaining.size === 0);
  if (outcome === "passed") requireEvidence(status === "0" && counts.passed === plan.length);
  else requireEvidence(status === "1" && counts.failed > 0);
  for (const [label, count] of Object.entries(counts)) if (count) lines.push(count + " " + label);
  return lines;
}

let lines;
try {
  lines = project();
} catch {
  if (status === "0") {
    console.log("BROWSER_EVIDENCE = FAIL");
    process.exit(1);
  }
  lines = ["BROWSER_EVIDENCE = UNAVAILABLE"];
}
console.log("BROWSER_JOURNEYS = " + result);
for (const line of lines) console.log(line);

// Only fixed diagnostic categories can originate in the private list stream.
const replay = "LID_REPLAY_DIAGNOSTIC = ";
for (const raw of stripVTControlCharacters(readFileSync(file, "utf8")).split("\n")) {
  if (raw.length > 2048) continue;
  const line = raw.trim();
  const category = /^Error: Candidate title (setup|observation|accessibility|cleanup) unavailable$/.exec(
    line,
  );
  if (category) console.log("Candidate title", category[1], "unavailable");
  const probe =
    /^Error: (signed_out_session_check|recovered_session_check|reset_replay_check) (transport_unavailable|request_timeout|unexpected_redirect|unexpected HTTP status)\b/.exec(
      line,
    );
  if (probe) console.log(probe[1], probe[2]);
  const replayError =
    /^Error: LiD replay (response unreadable|request unreadable|comparison unavailable)$/.exec(line);
  if (replayError) console.log("LiD replay", replayError[1]);
  if (line.startsWith(replay)) {
    try {
      const fields = JSON.parse(line.slice(replay.length));
      console.log(diagnostic(fields, fields));
    } catch {
      console.log("LiD replay diagnostic unavailable");
    }
  }
}
