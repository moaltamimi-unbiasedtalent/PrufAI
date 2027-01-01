const { test, expect } = require("@playwright/test");

const root = "/api/v1/candidate";
const list = root + "/exam-assignments";
const start = "2030-05-01T10:00:00Z";
const end = "2030-05-01T10:00:01Z";
const marker = "private-preparation-detail";
const practice = {
  title: "Berlin practice",
  bundeslaender: [{ code: "DE-BE", label: "Berlin", available: true }],
};
const prepare = (page) => page.getByRole("button", { name: /^(Prepare exam|Übung vorbereiten)$/ });
const states = (page) => page.getByRole("combobox", { name: "Bundesland für die Übung" });
const back = (page) => page.getByRole("link", { name: /Back to my exams|Zurück zu meinen Prüfungen/ });
const saved = (status) => [{ id: "saved", status, attempt_number: 1 }];

async function direct(page, changes, options = {}) {
  const id = crypto.randomUUID();
  const user = crypto.randomUUID();
  const row = {
    id,
    status: "ASSIGNED",
    available_from: null,
    available_until: null,
    maximum_attempts: 1,
    attempts: [],
    ...changes,
  };
  const reads = [],
    writes = [];
  let unexpected = 0;
  let echoed = false;
  page.on("console", (message) => {
    if (message.text().includes(marker)) echoed = true;
  });
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const send = (json, status = 200) => route.fulfill({ json, status });
    if (url.pathname === "/api/v1/auth/csrf") return send({ csrf_token: "fixture" });
    if (url.pathname === "/api/v1/auth/refresh") return send({ access_token: "fixture" });
    if (url.pathname === "/api/v1/auth/me")
      return send({
        id: user,
        display_name: "Practice",
        platform_permissions: [],
        memberships: (options.schools ?? ["first"]).map((org) => ({
          organisation_id: org,
          organisation_name: org,
          status: "ACTIVE",
          role_keys: ["EXAMINER"],
          permissions: [],
        })),
      });
    if (url.pathname === list && req.method() === "GET" && !url.search) {
      reads.push(req.headers()["x-prufai-organisation-id"]);
      const next = await options.read?.(reads.length);
      return send(next === null ? [] : [{ ...row, ...next }]);
    }
    if (url.pathname === list + "/" + id + "/attempts" && req.method() === "POST") {
      writes.push(req.postData() ? req.postDataJSON() : null);
      return options.accept ? send({ id: "prepared", status: "READY" }, 201) : send({ detail: marker }, 409);
    }
    if (options.accept && url.pathname === root + "/exam-attempts/prepared/runtime" && req.method() === "GET")
      return send({
        attempt_id: "prepared",
        status: "READY",
        started_at: null,
        deadline_at: null,
        server_now: start,
        runtime_plan: { duration_seconds: 900, modules: [] },
        session: { current_binding_id: null },
        responses: [],
      });
    unexpected++;
    return route.abort();
  });
  await page.goto("/candidate/exams/" + (row.lid_practice ? "de-" : "") + "assignment-" + id);
  if (!options.held)
    await expect(
      page.getByRole("heading", { name: row.lid_practice?.title ?? "Exam assignment", exact: true }),
    ).toBeVisible();
  return async (expected = ["first"], created = []) => {
    expect(reads).toEqual(expected);
    expect(writes).toEqual(created);
    expect(unexpected).toBe(0);
    expect(echoed).toBe(false);
    await expect(page.locator("body")).not.toContainText(marker);
  };
}

async function refused(page, row, message) {
  await page.clock.setFixedTime(new Date(start));
  const verify = await direct(page, row);
  expect(await prepare(page).count()).toBe(0);
  await expect(states(page)).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("status")).toContainText(message);
  await expect(back(page)).toHaveAttribute("href", "/candidate");
  await verify();
}

test("direct Berlin preparation waits for the opening and preserves focus on expiry", async ({ page }) => {
  await page.clock.install({ time: new Date("2030-05-01T09:00:00Z") });
  await page.clock.pauseAt(new Date(Date.parse(start) - 1));
  const verify = await direct(page, { lid_practice: practice, available_from: start, available_until: end });
  expect(await prepare(page).count()).toBe(0);
  const status = page.getByRole("main").getByRole("status");
  await expect(status).toContainText("noch nicht verfügbar");
  await page.clock.runFor(1);
  await expect(prepare(page)).toBeDisabled();
  await states(page).focus();
  await states(page).selectOption("DE-BE");
  await expect(states(page)).toHaveValue("DE-BE");
  await expect(prepare(page)).toBeEnabled();
  await page.keyboard.press("Tab");
  await expect(prepare(page)).toBeFocused();
  await page.clock.runFor(999);
  await expect(prepare(page)).toBeEnabled();
  await page.clock.runFor(1);
  await expect(status).toContainText("abgelaufen");
  await expect(prepare(page)).toHaveCount(0);
  await expect(status).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(back(page)).toBeFocused();
  await verify();
});

test("direct generic preparation creates once and keeps start explicit", async ({ page }) => {
  const verify = await direct(page, {}, { accept: true });
  await expect(page.getByText("Availability: confirmed by the server.")).toHaveCount(0);
  await prepare(page).click();
  await expect(page).toHaveURL(/\/candidate\/exams\/prepared$/);
  await expect(page.getByRole("button", { name: "Start exam", exact: true })).toBeEnabled();
  await expect(page.locator("time")).toHaveCount(0);
  await verify(["first", "first"], [null]);
});

test("direct expired assignment refuses new preparation", async ({ page }) => {
  await refused(page, { status: "EXPIRED", lid_practice: practice }, "abgelaufen");
});

test("direct cancelled assignment offers accessible recovery at narrow widths", async ({ page }) => {
  await refused(page, { status: "CANCELLED", lid_practice: practice }, "abgesagt");
  for (const [width, zoom] of [
    [1280, "1"],
    [320, "1"],
    [640, "2"],
  ]) {
    await page.setViewportSize({ width, height: 800 });
    await page.getByRole("main").evaluate((el, scale) => (el.style.zoom = scale), zoom);
    await expect(back(page)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await back(page).focus();
  await expect(back(page)).toBeFocused();
});

test("direct completed assignment offers a way back without another attempt", async ({ page }) => {
  await refused(page, { status: "COMPLETED" }, "completed");
});

test("direct preparation refuses an elapsed window", async ({ page }) => {
  await refused(page, { available_until: "2030-04-30T23:59:59Z" }, "expired");
});

test("direct preparation refuses missing date data", async ({ page }) => {
  await refused(page, { available_from: undefined }, "cannot confirm");
});

test("direct preparation refuses an invalid calendar date", async ({ page }) => {
  await refused(page, { available_from: "2030-02-30T12:00:00Z" }, "cannot confirm");
});

test("direct preparation refuses an inverted window", async ({ page }) => {
  await refused(page, { available_from: end, available_until: start }, "cannot confirm");
});

test("direct preparation counts expired attempts against the limit", async ({ page }) => {
  await refused(page, { attempts: saved("EXPIRED") }, "No attempts remaining");
});

test("direct preparation offers the remaining slot without reusing an expired attempt", async ({ page }) => {
  const verify = await direct(page, { attempts: saved("EXPIRED"), maximum_attempts: 2 });
  await expect(prepare(page)).toBeEnabled();
  await expect(page.getByRole("link", { name: /Resume|Continue preparation/ })).toHaveCount(0);
  await expect(back(page)).toHaveAttribute("href", "/candidate");
  await verify();
});

async function existing(page, status, lid, label) {
  await page.clock.setFixedTime(new Date(start));
  const verify = await direct(page, {
    attempts: saved(status),
    lid_practice: lid ? practice : null,
    available_until: start,
    status: status === "SUBMITTED" ? "COMPLETED" : "ASSIGNED",
  });
  expect(await prepare(page).count()).toBe(0);
  await expect(page.getByRole("link", { name: label, exact: true })).toHaveAttribute(
    "href",
    "/candidate/exams/" + (lid ? "de-" : "") + "saved",
  );
  await expect(page.getByRole("button", { name: /Start exam|Übung starten/ })).toHaveCount(0);
  if (status !== "READY")
    await expect(page.getByRole("main")).not.toContainText(/Bearbeitungszeit beginnt|pre-start screen/);
  await verify();
}

test("direct Berlin assignment links to the ready attempt", async ({ page }) => {
  await existing(page, "READY", true, "Vorbereitung fortsetzen");
});
test("direct generic assignment links to the ready attempt", async ({ page }) => {
  await existing(page, "READY", false, "Continue preparation");
});
test("direct assignment resumes a running attempt after the window closes", async ({ page }) => {
  await existing(page, "IN_PROGRESS", true, "Übung fortsetzen");
});
test("direct assignment retains the submitted destination", async ({ page }) => {
  await existing(page, "SUBMITTED", false, "View submitted state");
});

test("direct preparation rechecks a suspended clock before any request", async ({ page }) => {
  await page.clock.setFixedTime(new Date(start));
  const verify = await direct(page, { available_until: end });
  await page.clock.setFixedTime(new Date(end));
  await prepare(page).click();
  await expect(prepare(page)).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("status")).toContainText("expired");
  await verify();
});

test("direct preparation respects a cancellation returned on explicit recheck", async ({ page }) => {
  const verify = await direct(
    page,
    { lid_practice: practice },
    { read: (n) => (n === 2 ? { status: "CANCELLED" } : {}) },
  );
  await states(page).selectOption("DE-BE");
  await prepare(page).click();
  await expect(prepare(page)).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("status")).toContainText("abgesagt");
  await verify(["first", "first"]);
});

test("direct preparation refuses a selection removed by a fresh read", async ({ page }) => {
  const verify = await direct(
    page,
    { lid_practice: practice },
    { read: (n) => (n === 2 ? { lid_practice: { ...practice, bundeslaender: [] } } : {}) },
  );
  await states(page).selectOption("DE-BE");
  await prepare(page).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Versuch");
  await expect(prepare(page)).toHaveCount(0);
  await verify(["first", "first"]);
});

test("direct preparation handles a private refusal and retries only the read", async ({ page }) => {
  const verify = await direct(
    page,
    { lid_practice: practice },
    { read: (n) => (n === 3 ? { attempts: saved("READY") } : {}) },
  );
  await expect(page.getByText("Verfügbarkeit vom Server bestätigt.")).toHaveCount(0);
  await states(page).selectOption("DE-BE");
  await prepare(page).evaluate((el) => {
    el.click();
    el.click();
  });
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Versuch");
  await expect(prepare(page)).toHaveCount(0);
  await verify(["first", "first"], [{ bundesland: "DE-BE" }]);
  await page.getByRole("button", { name: "Erneut versuchen" }).press("Enter");
  await expect(page.getByRole("link", { name: "Vorbereitung fortsetzen" })).toHaveAttribute(
    "href",
    "/candidate/exams/de-saved",
  );
  await verify(["first", "first", "first"], [{ bundesland: "DE-BE" }]);
});

test("direct preparation cancels the old assignment read on organisation change", async ({ page }) => {
  const held = Promise.withResolvers();
  const match = (req) => req.url().endsWith(list) && req.headers()["x-prufai-organisation-id"] === "first";
  const started = page.waitForRequest(match);
  try {
    const verify = await direct(
      page,
      { lid_practice: practice },
      { schools: ["first", "second"], held: true, read: (n) => (n === 1 ? held.promise : null) },
    );
    await started;
    const aborted = page.waitForEvent("requestfailed", { predicate: match, timeout: 5000 });
    await page.getByRole("combobox", { name: "Organisation" }).selectOption("second");
    await aborted;
    held.resolve({});
    await expect(page.getByRole("main").getByRole("alert")).toBeVisible();
    await expect(page.getByText(practice.title)).toHaveCount(0);
    await verify(["first", "second"]);
  } finally {
    held.resolve({});
  }
});

test("direct preparation discards a late eligibility response after sign out", async ({ page }) => {
  await page.addInitScript((list) => {
    const parse = Response.prototype.json;
    let count = 0;
    Response.prototype.json = async function () {
      const body = await parse.call(this);
      if (this.url.endsWith(list) && ++count === 2)
        await new Promise((resolve) => (window.finishRead = resolve));
      return body;
    };
  }, list);
  const verify = await direct(page, {});
  await prepare(page).click();
  await page.waitForFunction(() => !!window.finishRead, null, { timeout: 5000 });
  await page.evaluate(() =>
    window.dispatchEvent(new StorageEvent("storage", { key: "prufai_session_event" })),
  );
  await expect(page.getByRole("heading", { name: "Sign in to the platform" })).toBeVisible();
  await page.evaluate(() => {
    window.finishRead();
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(prepare(page)).toHaveCount(0);
  await verify(["first", "first"]);
});
