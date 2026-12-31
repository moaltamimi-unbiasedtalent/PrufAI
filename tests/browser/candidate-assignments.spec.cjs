const { test, expect } = require("@playwright/test");

const path = "/api/v1/candidate/exam-assignments";
const outage = { status: 503, json: { detail: "private-assignment-detail" } };
const assignment = {
  id: "practice",
  status: "ASSIGNED",
  attempts: [],
  maximum_attempts: 1,
  lid_practice: { title: "Berlin practice" },
};
const available = { json: [assignment] };
const retry = (page) => page.getByRole("button", { name: "Retry loading assignments" });
const heading = (page) => page.getByRole("heading", { name: "Assignments", exact: true });
const region = (page) => page.getByRole("region", { name: "Assignments" });

async function open(page, responses, schools = ["first"]) {
  const reads = [];
  let unexpected = 0;
  let echoed = false;
  page.on("console", (message) => {
    if (message.text().includes(outage.json.detail)) echoed = true;
  });
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/v1/auth/csrf") return route.fulfill({ json: { csrf_token: "fixture" } });
    if (url.pathname === "/api/v1/auth/refresh") return route.fulfill({ json: { access_token: "fixture" } });
    if (url.pathname === "/api/v1/auth/me")
      return route.fulfill({
        json: {
          id: "candidate",
          display_name: "Practice",
          v1_pilot_profile: "BERLIN_LID_SYNTHETIC",
          platform_permissions: [],
          memberships: schools.map((id) => ({
            organisation_id: id,
            organisation_name: id,
            status: "ACTIVE",
            role_keys: ["EXAMINER"],
            permissions: [],
          })),
        },
      });
    if (url.pathname === path && request.method() === "GET" && !url.search) {
      reads.push(request.headers()["x-prufai-organisation-id"]);
      const response = await responses[reads.length - 1];
      if (response === "network") return route.abort("failed");
      if (response) return route.fulfill(response);
    }
    unexpected++;
    return route.abort();
  });
  await page.goto("/candidate");
  return async (...expected) => {
    expect(reads).toEqual(expected);
    expect(unexpected).toBe(0);
    expect(echoed).toBe(false);
    await expect(page.locator("body")).not.toContainText(outage.json.detail);
  };
}

test("my exams keeps existing assignment destinations and expired locks", async ({ page }) => {
  const attempts = ["READY", "IN_PROGRESS", "SUBMITTED", "EXPIRED"].map((status) => ({
    ...assignment,
    id: status,
    attempts: [{ id: status, status, attempt_number: 1 }],
  }));
  const verify = await open(page, [{ json: [assignment, ...attempts] }]);
  const list = region(page);
  for (const [label, target] of [
    ["Prepare exam", "assignment-practice"],
    ["Continue preparation", "READY"],
    ["Resume", "IN_PROGRESS"],
    ["View submitted state", "SUBMITTED"],
  ]) {
    await expect(list.getByRole("link", { name: label + " for Berlin practice" })).toHaveAttribute(
      "href",
      "/candidate/exams/de-" + target,
    );
  }
  await expect(list.getByRole("button", { name: "Expired" })).toBeDisabled();
  await expect(retry(page)).toHaveCount(0);
  await verify("first");
});

test("my exams announces a successful empty list without offering retry", async ({ page }) => {
  const verify = await open(page, [{ json: [] }]);
  await expect(region(page).getByRole("status")).toHaveText("No assignments are currently available.");
  await expect(region(page).getByRole("alert")).toHaveCount(0);
  await expect(retry(page)).toHaveCount(0);
  await verify("first");
});

test("my exams retries once by keyboard at narrow and zoomed widths", async ({ page }) => {
  const held = Promise.withResolvers();
  try {
    const verify = await open(page, [outage, held.promise]);
    const list = region(page);
    await expect(list.getByRole("alert")).toContainText("Assignments are unavailable");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(retry(page)).toBeVisible();
    for (const [width, zoom] of [
      [1280, "1"],
      [320, "1"],
      [640, "2"],
    ]) {
      await page.setViewportSize({ width, height: 800 });
      await page.getByRole("main").evaluate((el, scale) => (el.style.zoom = scale), zoom);
      await expect(retry(page)).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await verify("first");
    await page.getByRole("link", { name: "View released results" }).focus();
    await page.keyboard.press("Tab");
    await expect(retry(page)).toBeFocused();
    const started = page.waitForRequest((req) => req.url().endsWith(path));
    await page.keyboard.press("Enter");
    await started;
    await expect(list.getByRole("status")).toContainText("Loading assignments");
    await expect(heading(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(list.getByRole("alert")).toHaveCount(0);
    held.resolve(available);
    await expect(list.getByRole("status")).toHaveText("1 assignment loaded.");
    await expect(heading(page)).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(list.getByRole("link")).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await verify("first", "first");
  } finally {
    held.resolve({ json: [] });
  }
});

test("my exams retries network errors explicitly and respects later focus", async ({ page }) => {
  const held = Promise.withResolvers();
  try {
    const verify = await open(page, ["network", outage, held.promise]);
    await expect(region(page).getByRole("alert")).toBeVisible();
    await expect(retry(page)).toBeVisible();
    await retry(page).press("Space");
    await expect(retry(page)).toBeFocused();
    await verify("first", "first");
    await retry(page).evaluate((el) => {
      el.click();
      el.click();
    });
    await expect(heading(page)).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    const link = page.getByRole("link", { name: "View released results" });
    await expect(link).toBeFocused();
    held.resolve({ json: [] });
    await expect(region(page).getByRole("status")).toHaveText("No assignments are currently available.");
    await expect(link).toBeFocused();
    await verify("first", "first", "first");
  } finally {
    held.resolve({ json: [] });
  }
});

test("my exams discards a late retry body when the organisation changes", async ({ page }) => {
  // Hold body parsing after headers, so even a transport that ignores abort cannot win.
  await page.addInitScript((path) => {
    const parse = Response.prototype.json;
    Response.prototype.json = async function () {
      const body = await parse.call(this);
      if (this.url.endsWith(path) && body[0]?.id === "practice") {
        await new Promise((resolve) => (window.finishAssignmentRead = resolve));
      }
      return body;
    };
  }, path);
  const verify = await open(page, [outage, available, { json: [] }], ["first", "second"]);
  await expect(retry(page)).toBeVisible();
  await retry(page).click();
  await page.waitForFunction(() => !!window.finishAssignmentRead);
  await page.getByRole("combobox", { name: "Organisation" }).selectOption("second");
  const status = region(page).getByRole("status");
  await expect(status).toHaveText("No assignments are currently available.");
  await page.evaluate(() => {
    window.finishAssignmentRead();
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(status).toHaveText("No assignments are currently available.");
  await expect(region(page).getByRole("link")).toHaveCount(0);
  await verify("first", "first", "second");
});

test("my exams cancels a held retry on another tab's account change", async ({ page }) => {
  const held = Promise.withResolvers();
  try {
    const verify = await open(page, [outage, held.promise]);
    await expect(retry(page)).toBeVisible();
    const match = (req) => req.url().endsWith(path);
    const started = page.waitForRequest(match);
    await retry(page).click();
    await started;
    const aborted = page.waitForEvent("requestfailed", { predicate: match });
    await page.evaluate(() =>
      window.dispatchEvent(new StorageEvent("storage", { key: "prufai_session_event" })),
    );
    await expect(page.getByRole("heading", { name: "Sign in to the platform" })).toBeVisible();
    held.resolve(available);
    await aborted;
    await expect(region(page)).toHaveCount(0);
    await expect(page.getByText("Berlin practice")).toHaveCount(0);
    await verify("first", "first");
  } finally {
    held.resolve({ json: [] });
  }
});
