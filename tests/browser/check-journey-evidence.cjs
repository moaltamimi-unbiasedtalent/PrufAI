// Real list-reporter exceptions and deliberately invalid receipts stay in a private child fixture.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const path = require("node:path");

module.exports = function checkJourneys(cli, parent) {
  const root = mkdtempSync(path.join(parent, "journeys-"));
  const lid = "standards-technical-lid-practice.spec.cjs";
  const config = path.join(__dirname, "playwright.config.cjs");
  const script = path.join(root, "browser-evidence.cjs");
  const marker = randomUUID();
  const fakeAudit = "E05B_AUDIT submission-dialog PASS; manual-review-rules=none";
  const forged = ["Running 9 tests", "9 passed", "8 skipped", fakeAudit];
  const options = { cwd: root, timeout: 20000, killSignal: "SIGKILL" };
  for (const name of ["browser-evidence.cjs", "lid-replay-diagnostics.cjs"]) {
    copyFileSync(path.join(__dirname, name), path.join(root, name));
  }
  writeFileSync(
    path.join(root, "playwright.config.cjs"),
    "module.exports = { ...require(" + JSON.stringify(config) + "), testDir: __dirname };\n",
  );
  writeFileSync(
    path.join(root, "projection.spec.cjs"),
    [
      'const { test } = require("@playwright/test");',
      "const text = process.env.TEXT;",
      "test(process.env.MARKER, async ({}, info) => {",
      '  if (process.env.MODE === "clean") return;',
      '  if (process.env.MODE === "streams") {',
      "    console.log(text); console.error(text);",
      '    await info.attach("untrusted", { body: text }); return;',
      "  }",
      "  throw new Error(text);",
      "});",
      'if (process.env.MODE === "mixed") {',
      '  test("second", async () => {});',
      "}",
    ].join("\n"),
  );
  writeFileSync(
    path.join(root, lid),
    [
      'const { test } = require("@playwright/test");',
      'test("Berlin localized routes announce German loading and recover from the initial runtime outage", async () => {',
      "  console.log(process.env.TEXT);",
      '  for (const description of ["initial-loading none", "runtime-outage color-contrast"])',
      '    test.info().annotations.push({type: "prufai-audit", description});',
      "});",
    ].join("\n"),
  );

  function execute(mode, text, exit) {
    const dir = mkdtempSync(path.join(root, "private-"));
    const run = randomUUID();
    const log = path.join(dir, "reporter.log");
    const file = path.join(dir, "journeys.json");
    const child = spawnSync(
      process.execPath,
      [
        cli,
        "test",
        "--config",
        "playwright.config.cjs",
        "--project=" + (mode === "genuine" ? "lid-practice" : "regression"),
      ],
      {
        ...options,
        env: {
          ...process.env,
          CI: "true",
          PRUFAI_E2E_ALLOW_DEMO: "1",
          PRUFAI_E2E_BASE_URL: "http://127.0.0.1:1",
          PRUFAI_BROWSER_EVIDENCE_RUN: run,
          PRUFAI_E2E_ARTIFACT_DIR: dir,
          PRUFAI_E2E_ENROLLMENT_CAPTURE: path.join(dir, "capture"),
          MODE: mode,
          MARKER: marker,
          TEXT: [marker, ...text].join("\n"),
        },
      },
    );
    assert.equal(child.status, exit);
    const raw = Buffer.concat([child.stdout, child.stderr]);
    assert.ok(raw.includes(marker) && text.every((value) => raw.includes(value)));
    writeFileSync(log, raw);
    function project(status) {
      const result = spawnSync(process.execPath, [script, "journeys", String(status), log, run], options);
      assert.equal(result.stderr.length, 0);
      assert.ok(!result.stdout.includes(marker));
      return result;
    }
    const original = readFileSync(file, "utf8");
    assert.ok(!original.includes(marker));
    const result = project(exit);
    assert.equal(result.status, 0);
    const output = result.stdout.toString();
    const total = mode === "mixed" ? 2 : 1;
    assert.ok(output.startsWith("BROWSER_JOURNEYS = " + (exit ? "FAIL" : "PASS") + "\n"));
    assert.deepEqual(output.match(/^Running .*$/gm), ["Running " + total + " tests"]);
    assert.deepEqual(
      output.match(/^\d+ .*$/gm),
      total === 2 ? ["1 passed", "1 failed"] : [exit ? "1 failed" : "1 passed"],
    );
    assert.equal(output.match(/^[✓✘-] /gm)?.length, total);
    if (mode !== "genuine") assert.ok(!output.includes("E05B_AUDIT"));
    return { dir, file, original, output, project };
  }

  execute("clean", [], 0);
  execute("ordinary", [], 1);
  execute("unknown", ["E05B_AUDIT unknown PASS; manual-review-rules=none"], 1);
  execute("counts", forged.slice(0, 3), 1);
  execute("audit", [fakeAudit], 1);
  execute("combined", forged, 1);
  execute("streams", forged, 0);
  const mixed = execute("mixed", forged, 1);
  const destination = path.join(mixed.dir, "staged");
  const flags = path.join(mixed.dir, "flags");
  const stage = spawnSync(
    "python3",
    ["-I", "-S", path.join(__dirname, "../../scripts/stage-browser-summary.py"), destination],
    { ...options, input: mixed.output, env: { PATH: process.env.PATH, GITHUB_OUTPUT: flags } },
  );
  assert.equal(stage.status, 0);
  assert.equal(readFileSync(path.join(destination, "summary.txt"), "utf8"), mixed.output);
  assert.equal(readFileSync(flags, "utf8"), "summary=ready\n");

  const { file, original, output, project } = execute(
    "genuine",
    ["E05B_AUDIT runtime-outage PASS; manual-review-rules=none"],
    0,
  );
  assert.deepEqual(output.match(/^E05B_AUDIT .*$/gm), [
    "E05B_AUDIT initial-loading PASS; manual-review-rules=none",
    "E05B_AUDIT runtime-outage PASS; manual-review-rules=color-contrast",
  ]);
  for (const status of [1, 130, 143]) {
    const child = project(status);
    assert.equal(
      child.stdout.toString(),
      "BROWSER_JOURNEYS = " +
        (status === 1 ? "FAIL" : "INTERRUPTED") +
        "\nBROWSER_EVIDENCE = UNAVAILABLE\n",
    );
  }
  function refuse(bytes) {
    if (bytes === null) rmSync(file);
    else writeFileSync(file, bytes);
    const child = project(0);
    assert.equal(child.status, 1);
    assert.equal(child.stdout.toString(), "BROWSER_EVIDENCE = FAIL\n");
  }
  refuse(null);
  refuse(original.slice(0, -1));
  refuse(mixed.original);
  for (const change of [
    (r) => {
      r[0] = randomUUID();
    },
    (r) => {
      r[1] = "failed";
    },
    (r) => {
      r[1] = "interrupted";
    },
    (r) => {
      r[2][0][0] = "regression";
    },
    (r) => {
      r[2][0][1] = "projection.spec.cjs";
    },
    (r) => {
      r[3] = [];
    },
    (r) => {
      r[2].push(r[2][0]);
      r[3].push(r[3][0]);
    },
    (r) => {
      r[3][0][1] = "skipped";
    },
    (r) => {
      r[3][0][2].pop();
    },
    (r) => {
      r[3][0][2][0][1] = "unknown none";
    },
    (r) => {
      r[3][0][2][0][1] = "initial-loading " + marker;
    },
    (r) => {
      r[3][0][2].push(["prufai-audit", "runtime-outage none"]);
    },
  ]) {
    const copy = JSON.parse(original);
    change(copy);
    refuse(JSON.stringify(copy));
  }
  rmSync(root, { recursive: true, force: true });
  console.log("JOURNEY_EVIDENCE_CHECK = PASS (typed outcomes, audit provenance, invalid receipts refused)");
};
