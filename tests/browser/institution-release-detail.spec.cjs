const { test, expect } = require("@playwright/test");

const id = () => crypto.randomUUID();
const privateText = "PROBEONLY-" + id();
const offline = "The connection was interrupted. Check your connection and refresh the release.";
const denied = "You do not have permission to inspect this release. Contact your institution administrator.";
const unavailable =
  "Release details are temporarily unavailable. Refresh in a moment. If this continues, contact support.";
const invalid =
  "The release details could not be verified. Refresh the release. If this continues, contact support.";
const json = (body) => ({ json: body });
const failure = (status) => ({ status, json: { detail: privateText } });
const alert = (page) => page.locator("section").getByRole("alert");
const title = (page) => page.getByRole("heading", { name: "Result release detail" });
const refresh = (page) => page.getByRole("button", { name: "Refresh release" });
const writes = (page) => page.getByRole("button", { name: /Issue Statement of Results|Revoke release/ });
const read = ["result.read"];
const staff = [...read, "result.release", "result.manage"];
const timestamp = "2026-01-02T10:00:00Z";

function release() {
  const result_version_id = id(),
    result_checksum = "b".repeat(64);
  return {
    id: id(),
    candidate_user_id: id(),
    attempt_id: id(),
    assessment_result_id: id(),
    scoring_run_id: id(),
    standard_pack_version_id: id(),
    result_version_id,
    classification: "PRACTICE",
    status: "RELEASED",
    effective_status: "RELEASED",
    released_at: timestamp,
    checksum: "c".repeat(64),
    result_checksum,
    result: { result_version_id, result_checksum },
    statements: [],
    certificates: [],
  };
}
function statement(r) {
  return {
    id: id(),
    checksum: "a".repeat(64),
    issued_at: timestamp,
    status: "ISSUED",
    effective_status: r.effective_status === "RELEASED" ? "ISSUED" : r.effective_status,
    currently_valid: r.effective_status === "RELEASED",
    classification: r.classification,
    payload: {
      result_release_id: r.id,
      release_checksum: r.checksum,
      organisation_id: "first",
      result_version_id: r.result_version_id,
      result_checksum: r.result_checksum,
      attempt_id: r.attempt_id,
      scoring_run_id: r.scoring_run_id,
      standard_pack_version_id: r.standard_pack_version_id,
      classification: r.classification,
      candidate_user_id: r.candidate_user_id,
    },
  };
}

async function safe(page) {
  const body = page.locator("body");
  expect((await body.innerText()).includes(privateText)).toBe(false);
  expect((await body.ariaSnapshot()).includes(privateText)).toBe(false);
  expect((await body.innerHTML()).includes(privateText)).toBe(false);
}
async function inspect(
  page,
  r,
  responses,
  { permissions = staff, schools = ["first"], action, history = false } = {},
) {
  const user = id(),
    reads = [],
    operations = [];
  let unexpected = 0,
    faults = 0,
    returns = 0;
  page.on("pageerror", () => faults++);
  page.on("console", (m) => {
    if (m.text().includes(privateText)) faults++;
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
          id: user,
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
    const org = req.headers()["x-prufai-organisation-id"],
      base = "/api/v1/organisations/" + org + "/releases",
      detail = base + "/" + r.id;
    if (schools.includes(org)) {
      if (req.method() === "GET" && path === detail) {
        reads.push(org);
        const response = await responses[reads.length - 1];
        if (response === "offline") return route.abort("failed");
        if (response) return route.fulfill(response);
      }
      if (req.method() === "GET" && path === base && history) {
        returns++;
        return route.fulfill(json([r]));
      }
      if (action && req.method() === "POST" && path === detail + "/" + action) {
        const body = req.postDataJSON();
        operations.push(body.operation_id);
        if (action === "revoke" && body.reason !== "Review needed") faults++;
        return route.fulfill(failure(503));
      }
    }
    unexpected++;
    return route.abort();
  });
  await page.goto("/institution/releases/" + r.id);
  return async (expected = responses.map(() => "first")) => {
    expect(reads).toEqual(expected);
    expect(returns).toBe(Number(history));
    expect(unexpected).toBe(0);
    expect(faults).toBe(0);
    expect(operations.length).toBe(action ? 2 : 0);
    if (action) {
      expect(typeof operations[0] === "string" && operations[0].length > 0).toBe(true);
      expect(operations[0] === operations[1]).toBe(true);
    }
    await safe(page);
  };
}
async function loaded(page, r) {
  for (const key of [
    "id",
    "candidate_user_id",
    "result_version_id",
    "attempt_id",
    "scoring_run_id",
    "standard_pack_version_id",
    "checksum",
  ])
    await expect(page.getByText(r[key], { exact: true })).toBeVisible();
  await expect(alert(page)).toHaveCount(0);
}
async function problem(page, text) {
  await expect(alert(page)).toBeVisible({ timeout: 3000 });
  await safe(page);
  await expect(alert(page).locator("p")).toHaveText(text, { timeout: 2000 });
  await expect(writes(page)).toHaveCount(0);
  await expect(page.locator("section dl")).toHaveCount(0);
  await expect(page.getByText("No statement has been issued.")).toHaveCount(0);
  await expect(page.getByText(/Current release\./)).toHaveCount(0);
}
async function rejectEach(page, r, bodies) {
  const check = await inspect(page, r, [...bodies.map(json), json(r)]);
  for (const _ of bodies) {
    await problem(page, invalid);
    await refresh(page).press("Enter");
  }
  await loaded(page, r);
  await check();
}

test("release detail protects private errors and recovers by keyboard", async ({ page }) => {
  const r = release(),
    check = await inspect(page, r, [failure(503), json(r)]);
  await problem(page, unavailable);
  await refresh(page).press("Enter");
  await loaded(page, r);
  await expect(title(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(refresh(page)).toBeFocused();
  await check();
});

test("release detail retries an interrupted read only on request", async ({ page }) => {
  const r = release(),
    check = await inspect(page, r, ["offline", json(r)]);
  await problem(page, offline);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await refresh(page).press("Space");
  await loaded(page, r);
  await expect(title(page)).toBeFocused();
  await check();
});

test("release detail removes stale actions on interrupted refresh", async ({ page }) => {
  const r = release(),
    held = Promise.withResolvers(),
    check = await inspect(page, r, [json(r), held.promise, json(r)]);
  await loaded(page, r);
  await expect(writes(page)).toHaveCount(2);
  try {
    await refresh(page).press("Enter", { timeout: 3000 });
    await expect(page.getByRole("status")).toContainText("Loading release");
    await expect(writes(page)).toHaveCount(0);
    await expect(page.locator("section dl")).toHaveCount(0);
    held.resolve("offline");
    await problem(page, offline);
    await refresh(page).press("Enter");
    await loaded(page, r);
    await check();
  } finally {
    held.resolve("offline");
  }
});

test("release detail distinguishes access refusal from service failure", async ({ page }) => {
  const check = await inspect(page, release(), [failure(403)]);
  await problem(page, denied);
  await expect(refresh(page)).toHaveCount(0);
  await check();
});

test("release detail handles repeated service failures without replay", async ({ page }) => {
  const r = release(),
    check = await inspect(page, r, [failure(500), failure(503), json(r)]);
  for (const key of ["Space", "Enter"]) {
    await problem(page, unavailable);
    await refresh(page).press(key);
    await expect(title(page)).toBeFocused();
  }
  await loaded(page, r);
  await check();
});

test("release detail refuses broken JSON and HTML responses", async ({ page }) => {
  const r = release(),
    check = await inspect(page, r, [
      { contentType: "application/json", body: '{"detail":"' + privateText },
      { contentType: "text/html", body: "<p>" + privateText + "</p>" },
      json(r),
    ]);
  for (let i = 0; i < 2; i++) {
    await problem(page, invalid);
    await refresh(page).press("Space");
  }
  await loaded(page, r);
  await check();
});

test("release detail refuses absent records and incomplete collections", async ({ page }) => {
  const r = release();
  await rejectEach(page, r, [
    null,
    [],
    {},
    { ...r, statements: null },
    { ...r, certificates: undefined },
    { ...r, statements: [null] },
    { ...r, candidate_user_id: privateText },
    { ...r, classification: privateText },
    { ...r, checksum: "" },
  ]);
});

test("release detail refuses wrong identities and conflicting provenance", async ({ page }) => {
  const r = release();
  await rejectEach(page, r, [
    { ...r, id: id() },
    { ...r, result_version_id: id() },
    { ...r, attempt_id: null },
    { ...r, scoring_run_id: privateText },
    { ...r, result_checksum: "e".repeat(64) },
    { ...r, supersedes_release_id: r.id },
    { ...r, status: "REVOKED" },
    { ...r, effective_status: "UNKNOWN" },
  ]);
});

test("release detail checks statement provenance before presenting validity", async ({ page }) => {
  const r = release(),
    s = statement(r);
  const bad = Object.keys(s.payload).map((key) => ({
    ...r,
    statements: [{ ...s, payload: { ...s.payload, [key]: id() } }],
  }));
  await rejectEach(page, r, [
    ...bad,
    { ...r, statements: [s, s] },
    { ...r, statements: [{ ...s, currently_valid: false }] },
    { ...r, statements: [{ ...s, issued_at: privateText }] },
    { ...r, certificates: [{ ...s, serial: privateText }] },
  ]);
});

test("release detail preserves an existing statement and its checksum", async ({ page }) => {
  const r = release(),
    s = statement(r);
  const check = await inspect(page, r, [json({ ...r, statements: [s] })]);
  await loaded(page, r);
  await expect(page.getByText("Artifact: " + s.id)).toBeVisible();
  await expect(page.getByText("Checksum: " + s.checksum)).toBeVisible();
  await expect(page.getByText("Current validity: ISSUED")).toBeVisible();
  await expect(page.getByRole("button", { name: "Issue Statement of Results" })).toHaveCount(0);
  await check();
});

test("release detail preserves revoked and superseded history", async ({ page }) => {
  const r = release(),
    history = ["REVOKED", "SUPERSEDED"].map((status) => {
      const item = { ...r, status, effective_status: status };
      return json({ ...item, statements: [statement(item)] });
    });
  const check = await inspect(page, r, history);
  for (const status of ["REVOKED", "SUPERSEDED"]) {
    if (status === "SUPERSEDED") await refresh(page).press("Enter", { timeout: 3000 });
    await loaded(page, r);
    await expect(page.getByText("Effective status: " + status)).toBeVisible();
    await expect(page.getByText("Current validity: Not currently valid")).toBeVisible();
    await expect(writes(page)).toHaveCount(0);
  }
  await check();
});

test("release detail blocks issuance while preserving authorized management", async ({ page }) => {
  const r = release(),
    check = await inspect(page, r, [json({ ...r, effective_status: "BLOCKED" })]);
  await loaded(page, r);
  await expect(page.getByText("This release is not eligible for artifact issuance.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Issue Statement of Results" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Revoke release" })).toBeDisabled();
  await check();
});

test("release detail preserves intentional focus movement during retry", async ({ page }) => {
  const r = release(),
    held = Promise.withResolvers(),
    check = await inspect(page, r, [failure(503), held.promise]);
  try {
    await refresh(page).press("Space");
    await expect(page.getByRole("status")).toContainText("Loading release");
    const away = page.getByRole("button", { name: "Sign out" });
    await away.focus();
    held.resolve(json(r));
    await loaded(page, r);
    await expect(away).toBeFocused();
    await check();
  } finally {
    held.resolve(json(r));
  }
});

// Delay a parsed detail response until the original account context is gone.
async function lateRead(page, change, schools = ["first"]) {
  const r = release();
  await page.addInitScript((releaseId) => {
    const parse = Response.prototype.json;
    Response.prototype.json = async function () {
      const body = await parse.call(this);
      if (this.url.endsWith("/releases/" + releaseId) && !window.finishRelease)
        await new Promise((resolve) => (window.finishRelease = resolve));
      return body;
    };
  }, r.id);
  const check = await inspect(page, r, [json(r), ...(schools.length === 2 ? [failure(403)] : [])], {
    schools,
  });
  await page.waitForFunction(() => !!window.finishRelease);
  await change();
  await page.evaluate(() => window.finishRelease());
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
  await expect(page.locator("body")).not.toContainText(r.result_version_id);
  await expect(writes(page)).toHaveCount(0);
  await check(schools);
}

test("release detail ignores old institution reads after switching", async ({ page }) => {
  await lateRead(page, async () => {
    await page.getByRole("combobox", { name: "Organisation" }).selectOption("second");
    await expect(alert(page)).toBeVisible();
  }, ["first", "second"]);
  await problem(page, denied);
});

test("release detail ignores late reads after account changes", async ({ page }) => {
  await lateRead(page, async () => {
    await page.evaluate(() =>
      window.dispatchEvent(new StorageEvent("storage", { key: "prufai_session_event" })),
    );
    await expect(page.getByRole("heading", { name: "Sign in to the platform" })).toBeVisible();
  });
  await expect(alert(page)).toHaveText("The account changed in another tab. Please sign in again.");
});

test("release detail ignores late reads after signing out", async ({ page }) => {
  await lateRead(page, async () => {
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);
  });
});

async function failedAction(page, action, button, message) {
  const r = release(),
    check = await inspect(page, r, [json(r), json(r)], { action });
  for (let n = 0; n < 2; n++) {
    if (n === 1) await refresh(page).press("Enter");
    await loaded(page, r);
    if (action === "revoke")
      await page.getByLabel("Revocation reason").fill(n ? "Review needed" : " Review needed ");
    await page.getByRole("button", { name: button }).click();
    await problem(page, message);
  }
  await check();
}
test("release detail protects issuance errors and retains the operation", async ({ page }) => {
  await failedAction(
    page,
    "statement",
    "Issue Statement of Results",
    "Statement issuance could not be confirmed. Refresh the release before continuing.",
  );
});

test("release detail protects revocation errors and retains the operation", async ({ page }) => {
  await failedAction(
    page,
    "revoke",
    "Revoke release",
    "Revocation could not be confirmed. Refresh the release before continuing.",
  );
});

test("release detail preserves read only navigation back to history", async ({ page }) => {
  const r = release(),
    check = await inspect(page, r, [json(r)], { permissions: read, history: true });
  await loaded(page, r);
  await expect(writes(page)).toHaveCount(0);
  await page.getByRole("link", { name: /Release queue and history/ }).press("Enter");
  await expect(page.getByRole("link", { name: "Inspect release detail and artifacts" })).toBeVisible();
  await check();
});

test("release detail supports narrow recovery and reflow", async ({ page }) => {
  const r = release(),
    check = await inspect(page, r, [failure(503), json(r)]);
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
  await fits([alert(page), refresh(page)]);
  await refresh(page).press("Enter");
  await loaded(page, r);
  await fits([
    refresh(page),
    page.getByText(r.checksum, { exact: true }),
    page.getByLabel("Revocation reason"),
    page.getByRole("button", { name: "Issue Statement of Results" }),
  ]);
  await check();
});

test("release detail requires read permission before fetching", async ({ page }) => {
  const check = await inspect(page, release(), [], { permissions: ["result.manage"] });
  await expect(page.getByRole("heading", { name: "Access restricted" })).toBeVisible();
  await expect(refresh(page)).toHaveCount(0);
  await expect(writes(page)).toHaveCount(0);
  await check();
});
