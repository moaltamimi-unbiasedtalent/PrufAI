const { writeFileSync } = require("node:fs");
const path = require("node:path");

// Only the integrated launcher enables this second reporter. Never serialize
// titles, errors, stdout, attachment paths or the Playwright result object.
class JourneyReporter {
  constructor({ directory, run }) {
    this.file = path.join(directory, "journeys.json");
    this.run = run;
    this.results = [];
    this.valid = true;
  }

  onBegin(config, suite) {
    this.index = new Map();
    this.plan = suite.allTests().map((test, index) => {
      const { file, line } = test.location;
      if (path.dirname(file) !== config.rootDir || this.index.has(test.id)) this.valid = false;
      this.index.set(test.id, index);
      const entry = [test.parent.project().name, path.basename(file), line];
      // The two upgrades share a location and a public control. Only retain
      // their declared version, never a runtime title or arbitrary annotation.
      const versions = (test.annotations || []).filter(({ type }) => type === "prufai-storage-version");
      if (versions.length) {
        const version = versions[0].description;
        if (versions.length !== 1 || !["3", "4"].includes(version)) this.valid = false;
        else entry.push(Number(version));
      }
      return entry;
    });
  }

  onTestEnd(test, result) {
    const claims = result.annotations
      .filter(({ type }) => type === "prufai-audit" || type === "prufai-control")
      .map(({ type, description }) => [type, description]);
    this.results.push([this.index.get(test.id), result.status, claims]);
  }

  onEnd({ status }) {
    try {
      if (this.valid && this.plan) {
        const record = JSON.stringify([this.run, status, this.plan, this.results]);
        writeFileSync(this.file, record, { flag: "wx", mode: 0o600 });
        return;
      }
    } catch {
      // Playwright may otherwise log a reporter exception and still exit zero.
    }
    if (status === "passed") return { status: "failed" };
  }

  printsToStdio() {
    return false;
  }
}

module.exports = JourneyReporter;
