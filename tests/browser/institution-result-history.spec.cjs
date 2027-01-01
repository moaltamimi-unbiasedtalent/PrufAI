const { test, expect } = require("@playwright/test");

const id = () => crypto.randomUUID();
const privateText = "PROBEONLY-" + id();
const invalid =
  "The result history could not be verified. Refresh the result. If this continues, contact support.";
const offline = "The connection was interrupted. Check your connection and refresh the result.";
const unavailable =
  "Result history is temporarily unavailable. Refresh in a moment. If this continues, contact support.";
const denied = "You do not have permission to inspect this result. Contact your institution administrator.";
const json = (body) => ({ json: body });
const outage = (status) => ({ status, json: { detail: privateText } });
const alert = (page) => page.locator("section").getByRole("alert");
const title = (page) => page.getByRole("heading", { name: "Result review and release" });
const selector = (page) => page.getByRole("combobox", { name: "Result version" });
const refresh = (page) => page.getByRole("button", { name: "Refresh evidence" });
const retry = (page) => page.getByRole("button", { name: "Refresh result" });
const writes = (page) =>
  page.getByRole("button", {
    name: /^Request human result review|^Approve reviewed result|^Release approved result/,
  });
const releaseLinks = (page) =>
  page.locator("section").getByRole("link", { name: /Inspect release|successor release/ });
const read = ["result.read", "exam_assignment.read"];
const staff = [...read, "result.review", "result.release"];

function fixture() {
  const result = id(),
    attempt = id();
  function version(n, status = "REVIEW_REQUIRED") {
    return {
      result_id: result,
      result_version_id: id(),
      attempt_id: attempt,
      scoring_run_id: id(),
      version_number: n,
      status,
      raw_awarded_points: "2",
      raw_maximum_points: "3",
      outcome: null,
      incomplete_reason: null,
      checksum: "a".repeat(64),
      response_set_checksum: "b".repeat(64),
      scoring_run_checksum: "c".repeat(64),
      created_at: "2026-01-01T10:00:00Z",
      released_at: null,
      rule_provenance: {},
      review: null,
      assessment_components: [],
    };
  }
  return { result, version };
}
const runFor = (v) => ({
  id: v.scoring_run_id,
  attempt_id: v.attempt_id,
  status: "COMPLETED",
  response_set_checksum: v.response_set_checksum,
  scoring_engine: "Synthetic engine",
  checksum: v.scoring_run_checksum,
});
const releaseFor = (v) => ({
  id: id(),
  assessment_result_id: v.result_id,
  result_version_id: v.result_version_id,
  attempt_id: v.attempt_id,
  scoring_run_id: v.scoring_run_id,
  status: "RELEASED",
  classification: "PRACTICE",
  released_at: "2026-01-02T00:00:00Z",
});

async function privateCheck(page) {
  const body = page.locator("body");
  expect((await body.innerText()).includes(privateText)).toBe(false);
  expect((await body.ariaSnapshot()).includes(privateText)).toBe(false);
}

async function open(
  page,
  result,
  {
    versions,
    history = versions.map(() => json([])),
    runs = [],
    schools = ["first"],
    permissions = staff,
    overview = false,
  },
) {
  const account = id();
  let unexpected = 0,
    crashed = false,
    echoed = false,
    overviewReads = 0;
  const order = [],
    requested = [];
  let h = 0;
  page.on("console", (m) => {
    if (m.text().includes(privateText)) echoed = true;
  });
  page.on("pageerror", () => {
    crashed = true;
  });
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    if (path === "/api/v1/auth/csrf") return route.fulfill(json({ csrf_token: "fixture" }));
    if (path === "/api/v1/auth/refresh") return route.fulfill(json({ access_token: "fixture" }));
    if (path === "/api/v1/auth/logout") return route.fulfill({ status: 204 });
    if (path === "/api/v1/auth/me")
      return route.fulfill(
        json({
          id: account,
          display_name: "Staff",
          platform_permissions: [],
          memberships: schools.map((organisation_id) => ({
            organisation_id,
            organisation_name: organisation_id,
            status: "ACTIVE",
            permissions,
            role_keys: ["INSTITUTION_ADMIN"],
          })),
        }),
      );
    const org = req.headers()["x-prufai-organisation-id"];
    const base = "/api/v1/organisations/" + org;
    if (schools.includes(org) && req.method() === "GET") {
      let response;
      if (path === base + "/results/" + result + "/versions") {
        order.push(org);
        response = await versions[order.length - 1];
      } else if (path === base + "/releases") response = await history[h++];
      else if (path.startsWith(base + "/scoring-runs/")) {
        const entry = runs[requested.length];
        requested.push(path.split("/").pop());
        if (entry) response = await (entry.response ?? json(runFor(entry.v)));
      } else if (overview && path === base + "/exam-assignments") {
        overviewReads++;
        response = json([]);
      }
      if (response === "offline") return route.abort("failed");
      if (response) return route.fulfill(response);
    }
    unexpected++;
    return route.abort();
  });
  await page.goto("/institution/results/" + result);
  return async (expected = versions.map(() => "first")) => {
    expect(order).toEqual(expected);
    expect(h).toBe(history.length);
    expect(requested).toEqual(runs.map(({ v }) => v.scoring_run_id));
    expect(overviewReads).toBe(Number(overview));
    expect(unexpected).toBe(0);
    expect(crashed || echoed).toBe(false);
    await privateCheck(page);
  };
}

async function loaded(page, v) {
  await expect(page.getByText("Synthetic engine", { exact: true })).toBeVisible();
  await expect(selector(page)).toHaveValue(v.result_version_id);
  await expect(page.getByText(v.scoring_run_id, { exact: true })).toBeVisible();
  await expect(alert(page)).toHaveCount(0);
}
async function problem(page, text) {
  await expect(alert(page)).toBeVisible({ timeout: 4000 });
  await privateCheck(page);
  await expect(alert(page).locator("p")).toHaveText(text, { timeout: 3000 });
  await expect(page.getByText("No result versions are available.")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Persisted result" })).toHaveCount(0);
  await expect(writes(page)).toHaveCount(0);
  await expect(releaseLinks(page)).toHaveCount(0);
  await expect(page.getByText("Synthetic engine", { exact: true })).toHaveCount(0);
}

test("result history protects private details and recovers by keyboard", async ({ page }) => {
  const { result, version } = fixture(),
    v = version(1);
  const check = await open(page, result, { versions: [outage(503), json([v])], runs: [{ v }] });
  await problem(page, unavailable);
  await retry(page).press("Enter");
  await loaded(page, v);
  await expect(title(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(selector(page)).toBeFocused();
  await expect(writes(page)).toHaveText("Request human result review");
  await check();
});

test("result history retries interrupted reads only on request", async ({ page }) => {
  const { result } = fixture();
  const check = await open(page, result, { versions: ["offline", json([])] });
  await problem(page, offline);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await retry(page).press("Space");
  await expect(page.getByRole("status")).toHaveText("No result versions are available.");
  await expect(title(page)).toBeFocused();
  await expect(writes(page)).toHaveCount(0);
  await check();
});

test("result history clears old release actions on interrupted refresh", async ({ page }) => {
  const { result, version } = fixture(),
    v = version(1, "APPROVED");
  const check = await open(page, result, {
    versions: [json([v]), "offline", json([v])],
    runs: [{ v }, { v }],
  });
  await loaded(page, v);
  await expect(writes(page)).toHaveText("Release approved result");
  await refresh(page).press("Enter");
  await problem(page, offline);
  await expect(selector(page)).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(v.result_version_id);
  await retry(page).press("Space");
  await loaded(page, v);
  await expect(writes(page)).toHaveCount(1);
  await check();
});

test("result history distinguishes forbidden reads from outages", async ({ page }) => {
  const { result } = fixture();
  const check = await open(page, result, { versions: [outage(403)] });
  await problem(page, denied);
  await expect(retry(page)).toHaveCount(0);
  await check();
});

test("result history survives repeated service failures without focus loss", async ({ page }) => {
  const { result, version } = fixture(),
    v = version(1);
  const check = await open(page, result, { versions: [outage(500), outage(503), json([v])], runs: [{ v }] });
  await problem(page, unavailable);
  const later = page.waitForResponse((r) => r.status() === 503);
  await retry(page).press("Space");
  await later;
  await problem(page, unavailable);
  await expect(title(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(retry(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await loaded(page, v);
  await check();
});

test("result history rejects malformed JSON and HTML before rendering", async ({ page }) => {
  const { result } = fixture();
  const check = await open(page, result, {
    versions: [
      { body: privateText, contentType: "application/json" },
      { body: "<html>" + privateText + "</html>", contentType: "text/html" },
      json([]),
    ],
  });
  await problem(page, invalid);
  const html = page.waitForResponse(
    (r) => r.url().endsWith("/versions") && r.headers()["content-type"]?.startsWith("text/html"),
  );
  await retry(page).press("Enter");
  await html;
  await problem(page, invalid);
  await retry(page).press("Space");
  await expect(page.getByRole("status")).toContainText("No result versions");
  await check();
});

test("result history refuses incomplete or inconsistent version sets", async ({ page }) => {
  const { result, version } = fixture(),
    v = version(1, "APPROVED");
  const bad = [
    null,
    {},
    [null],
    [v, { ...version(2), result_id: id() }],
    [v, v],
    [v, version(1)],
    [v, { ...version(2), attempt_id: id() }],
    [{ ...v, assessment_components: [null] }],
    [{ ...v, review: { status: "PENDING" } }],
    [{ ...v, rule_provenance: null }],
    [{ ...v, raw_awarded_points: { detail: privateText } }],
  ];
  const check = await open(page, result, { versions: [...bad.map(json), json([v])], runs: [{ v }] });
  for (let i = 0; i < bad.length; i++) {
    await problem(page, invalid);
    const next = page.waitForResponse((r) => r.url().endsWith("/versions"));
    await retry(page).press("Enter");
    await next;
  }
  await loaded(page, v);
  await check();
});

test("result history withholds actions when release history cannot be trusted", async ({ page }) => {
  const { result, version } = fixture(),
    v = version(1, "APPROVED"),
    release = releaseFor(v);
  const check = await open(page, result, {
    versions: [json([v]), json([v]), json([v])],
    history: [outage(503), json([{}]), json([release])],
    runs: [{ v }],
  });
  await problem(page, unavailable);
  await retry(page).press("Enter");
  await problem(page, invalid);
  await retry(page).press("Space");
  await loaded(page, v);
  await expect(releaseLinks(page)).toHaveAttribute("href", "/institution/releases/" + release.id);
  await expect(writes(page)).toHaveCount(0);
  await check();
});

test("result history requires the exact scoring run before offering actions", async ({ page }) => {
  const { result, version } = fixture(),
    v = version(1);
  const wrong = [
    outage(500),
    json({ ...runFor(v), id: id() }),
    json({ ...runFor(v), attempt_id: id() }),
    json({ ...runFor(v), checksum: "d".repeat(64) }),
    json({ ...runFor(v), response_set_checksum: "e".repeat(64) }),
  ];
  const check = await open(page, result, {
    versions: [...wrong.map(() => json([v])), json([v])],
    runs: [...wrong.map((response) => ({ v, response })), { v }],
  });
  for (let i = 0; i < wrong.length; i++) {
    await problem(page, i === 0 ? unavailable : invalid);
    const next = page.waitForResponse((r) => r.url().endsWith(v.scoring_run_id));
    await retry(page).press("Enter");
    await next;
  }
  await loaded(page, v);
  await expect(writes(page)).toHaveCount(1);
  await check();
});

test("result history retains a valid historical choice and its scoring run", async ({ page }) => {
  const { result, version } = fixture(),
    v = version(2),
    old = version(1, "SUPERSEDED");
  const check = await open(page, result, {
    versions: [json([old, v]), json([v, old])],
    runs: [{ v }, { v: old }, { v: old }],
  });
  await loaded(page, v);
  await selector(page).selectOption(old.result_version_id);
  await loaded(page, old);
  const next = page.waitForResponse((r) => r.url().endsWith(old.scoring_run_id));
  await refresh(page).press("Enter");
  await next;
  await loaded(page, old);
  await expect(page.getByText(/^Historical version/)).toBeVisible();
  await expect(title(page)).toBeFocused();
  await expect(writes(page)).toHaveCount(0);
  await check();
});

test("result history falls back to the newest remaining version", async ({ page }) => {
  const { result, version } = fixture(),
    v = version(2),
    old = version(1),
    fresh = version(3);
  const check = await open(page, result, {
    versions: [json([old, v]), json([v, fresh])],
    runs: [{ v }, { v: old }, { v: fresh }],
  });
  await loaded(page, v);
  await selector(page).selectOption(old.result_version_id);
  await loaded(page, old);
  await refresh(page).press("Space");
  await loaded(page, fresh);
  await expect(page.locator("body")).not.toContainText(old.scoring_run_id);
  await check();
});

test("result history ignores a late scoring response after selection", async ({ page }) => {
  const { result, version } = fixture(),
    v = version(2),
    old = version(1),
    held = Promise.withResolvers();
  const pending = page.waitForRequest((r) => r.url().endsWith(v.scoring_run_id));
  const check = await open(page, result, {
    versions: [json([old, v])],
    runs: [{ v, response: held.promise }, { v: old }],
  });
  try {
    await pending;
    await expect(writes(page)).toHaveCount(0);
    await selector(page).selectOption(old.result_version_id);
    await loaded(page, old);
    const late = page.waitForResponse((r) => r.url().endsWith(v.scoring_run_id));
    held.resolve(json(runFor(v)));
    await late;
    await settle(page);
    await loaded(page, old);
    await expect(page.locator("body")).not.toContainText(v.scoring_run_id);
    await expect(writes(page)).toHaveCount(0);
    await check();
  } finally {
    held.resolve(json(runFor(v)));
  }
});

test("result history respects deliberate focus movement during retry", async ({ page }) => {
  const { result, version } = fixture(),
    v = version(1),
    held = Promise.withResolvers();
  const check = await open(page, result, { versions: [outage(503), held.promise], runs: [{ v }] });
  try {
    await retry(page).press("Space");
    await expect(page.getByRole("status")).toContainText("Loading persisted");
    const away = page.getByRole("button", { name: "Sign out" });
    await away.focus();
    held.resolve(json([v]));
    await loaded(page, v);
    await expect(away).toBeFocused();
    await check();
  } finally {
    held.resolve(json([]));
  }
});

async function settle(page) {
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
}

// Hold the parsed version response so the old read finishes after the context changes.
async function lateRead(page, change, schools = ["first"]) {
  await page.addInitScript(() => {
    const parse = Response.prototype.json;
    Response.prototype.json = async function () {
      const body = await parse.call(this);
      if (this.url.endsWith("/versions") && !window.finishHistory)
        await new Promise((resolve) => (window.finishHistory = resolve));
      return body;
    };
  });
  const { result, version } = fixture(),
    v = version(1, "APPROVED");
  const check = await open(page, result, {
    versions: [json([v]), ...(schools.length === 2 ? [json([])] : [])],
    schools,
  });
  await page.waitForFunction(() => !!window.finishHistory);
  await change();
  await page.evaluate(() => window.finishHistory());
  await settle(page);
  await expect(page.locator("body")).not.toContainText(v.result_version_id);
  await expect(selector(page)).toHaveCount(0);
  await expect(writes(page)).toHaveCount(0);
  await expect(retry(page)).toHaveCount(0);
  await check(schools);
}

test("result history discards replies from the previous institution", async ({ page }) => {
  await lateRead(page, async () => {
    await page.getByRole("combobox", { name: "Organisation" }).selectOption("second");
    await expect(page.getByText("No result versions are available.")).toBeVisible();
  }, ["first", "second"]);
  await expect(page.getByText("No result versions are available.")).toBeVisible();
});

test("result history discards previous account data on account change", async ({ page }) => {
  await lateRead(page, async () => {
    await page.evaluate(() =>
      window.dispatchEvent(new StorageEvent("storage", { key: "prufai_session_event" })),
    );
    await expect(page.getByRole("heading", { name: "Sign in to the platform" })).toBeVisible();
  });
  await expect(alert(page)).toHaveText("The account changed in another tab. Please sign in again.");
});

test("result history discards outstanding reads after sign out", async ({ page }) => {
  await lateRead(page, async () => {
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);
  });
});

test("result history preserves read only examiner navigation", async ({ page }) => {
  const { result, version } = fixture(),
    v = version(1, "APPROVED");
  const check = await open(page, result, {
    versions: [json([v])],
    runs: [{ v }],
    permissions: read,
    overview: true,
  });
  await loaded(page, v);
  await expect(writes(page)).toHaveCount(0);
  await page
    .locator("section")
    .getByRole("link", { name: /Institution inspection/ })
    .press("Enter");
  await expect(page.getByText("No assignments are available in this institution.")).toBeVisible();
  await check();
});

test("result history keeps recovery and selection usable at narrow widths", async ({ page }) => {
  const { result, version } = fixture(),
    v = version(1);
  const check = await open(page, result, { versions: [outage(503), json([v])], runs: [{ v }] });
  async function fits(elements) {
    for (const [width, zoom] of [
      [1280, 1],
      [320, 1],
      [640, 2],
    ]) {
      await page.setViewportSize({ width, height: 900 });
      await page.locator("html").evaluate((h, z) => (h.style.zoom = String(z)), zoom);
      for (const node of elements)
        expect(
          await node.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            return el.scrollWidth <= el.clientWidth + 1 && rect.left >= 0 && rect.right <= innerWidth + 1;
          }),
        ).toBe(true);
    }
  }
  await problem(page, unavailable);
  await fits([alert(page), retry(page)]);
  await retry(page).press("Enter");
  await loaded(page, v);
  await fits([selector(page), refresh(page), page.getByText(v.scoring_run_id, { exact: true })]);
  await check();
});
