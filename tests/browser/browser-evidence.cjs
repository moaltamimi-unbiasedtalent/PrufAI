// Only this projection leaves the private launcher directory. Never forward a
// reporter line, attachment, error message or service response verbatim.
const { readFileSync, readdirSync } = require("node:fs");
const path = require("node:path");
const { stripVTControlCharacters } = require("node:util");
const { diagnostic } = require("./lid-replay-diagnostics.cjs");

const [phase, status, file] = process.argv.slice(2);
if (!["preflight", "fixtures", "build", "api_startup", "web_startup", "journeys"].includes(phase)) {
  process.exit(1);
}
const result = status === "0" ? "PASS" : ["130", "143"].includes(status) ? "INTERRUPTED" : "FAIL";
console.log("BROWSER_" + phase.toUpperCase() + " = " + result);
if (phase !== "journeys") process.exit(0);

// Resolve labels only from static test declarations, never interpolated test
// names. The ordinal and project still identify parameterized journeys.
const titles = new Set();
for (const name of readdirSync(__dirname).filter((n) => n.endsWith(".spec.cjs"))) {
  const spec = readFileSync(path.join(__dirname, name), "utf8");
  for (const [, title] of spec.matchAll(/^\s*test\("([^"\n]+)"/gm)) titles.add(title);
}
const practice = readFileSync(path.join(__dirname, "standards-technical-lid-practice.spec.cjs"), "utf8");
const states = new Set([
  "timer-milestone",
  "result-withheld",
  "result-available",
  "result-error",
  "result-recovered",
  "initial-loading",
  "runtime-outage",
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
]);
const replay = "LID_REPLAY_DIAGNOSTIC = ";
for (const raw of stripVTControlCharacters(readFileSync(file, "utf8")).split("\n")) {
  if (raw.length > 2048) continue;
  const line = raw.trim();
  const test = /^([✓✘-])\s+(\d{1,4}) \[(regression|lid-practice|enrollment)\] .* › (.*) \([^)]+\)$/.exec(
    line,
  );
  if (test) {
    const [, mark, number, project, title] = test;
    console.log(mark, number, "[" + project + "]", titles.has(title) ? title : "");
  }
  const total = /^Running (\d{1,4}) tests?\b/.exec(line);
  if (total) console.log("Running", total[1], "tests");
  const count = /^(\d{1,4}) (passed|failed|skipped|interrupted|did not run)\b/.exec(line);
  if (count) console.log(count[1], count[2]);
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
  const audit = /^E05B_AUDIT (\S+) PASS; manual-review-rules=(.+)$/.exec(line);
  if (audit && states.has(audit[1])) {
    const manual = ["none", "color-contrast"].includes(audit[2]) ? audit[2] : "review-required";
    console.log("E05B_AUDIT", audit[1], "PASS; manual-review-rules=" + manual);
  }
  if (
    /^(LID_EXPIRY_ORDER_CHECK|BARRIER_LOCK_STARTUP|WRITER_\w+|LEGACY_FENCE_\w+) = PASS /.test(line) &&
    practice.includes('"' + line + '"')
  )
    console.log(line);
  const boundary =
    /^REJECTION_RECOVERY_BOUNDARY = PASS \((newer|legacy|runtime-failure|storage-failure|submitted|expired)\)$/.exec(
      line,
    );
  if (boundary) console.log("REJECTION_RECOVERY_BOUNDARY = PASS (" + boundary[1] + ")");
}
