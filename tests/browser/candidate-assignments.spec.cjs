const { test, expect } = require("@playwright/test");

const path = "/api/v1/candidate/exam-assignments";
const outage = { status: 503, json: { detail: "private-assignment-detail" } };
const before = "2030-05-01T09:59:00Z";
const start = "2030-05-01T10:00:00Z";
const end = "2030-05-01T10:00:01Z";
const article = (page, name) => page.getByRole("article", { name, exact: true });
const assignment = exam("practice", { lid_practice: { title: "Berlin practice" } });

const available = { json: [assignment] };
const retry = (page) => page.getByRole("button", { name: "Retry loading assignments" });
const heading = (page) => page.getByRole("heading", { name: "Assignments", exact: true });
const region = (page) => page.getByRole("region", { name: "Assignments" });

async function open(page, responses, schools = ["first"]) {
  const reads = [];
  const user = crypto.randomUUID();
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
          id: user,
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

function exam(id, changes = {}) {
  return {
    id,
    status: "ASSIGNED",
    available_from: null,
    available_until: null,
    maximum_attempts: 1,
    attempts: [],
    lid_practice: { title: id },
    ...changes,
  };
}

test("my exams only offers preparation inside an open assignment window", async ({ page }) => {
  await page.clock.setFixedTime(new Date(start));
  const rows = [
    exam("Future", { available_from: end }),
    exam("Elapsed", { available_until: before }),
    exam("Boundary", { available_until: start }),
    exam("Explicit", { status: "EXPIRED" }),
    exam("Withdrawn", { status: "CANCELLED" }),
    exam("Finished", { status: "COMPLETED" }),
    exam("Open", { available_from: start, available_until: end, status: "AVAILABLE" }),
  ];
  const verify = await open(page, [{ json: rows }]);
  await expect(region(page).getByRole("article")).toHaveCount(rows.length);
  const links = region(page).getByRole("link");
  expect(await links.count()).toBe(1);
  await expect(links).toHaveAttribute("href", "/candidate/exams/de-assignment-Open");
  for (const [i, label] of [
    "Not yet available",
    "Expired",
    "Expired",
    "Expired",
    "Cancelled",
    "Completed",
    "Available",
  ].entries()) {
    await expect(article(page, rows[i].id).getByText("Status: " + label, { exact: true })).toBeVisible();
  }
  await verify("first");
});

test("my exams updates at both boundaries without a reload or lost focus", async ({ page }) => {
  await page.clock.install({ time: new Date(before) });
  await page.clock.pauseAt(new Date(start));
  const row = exam("Window", { available_from: end, available_until: "2030-05-01T10:00:02Z" });
  const verify = await open(page, [{ json: [row, assignment] }]);
  const card = article(page, "Window");
  const link = card.getByRole("link");
  await expect(card.getByText("Status: Not yet available")).toBeVisible();
  expect(await link.count()).toBe(0);
  await page.clock.runFor(999);
  await expect(link).toHaveCount(0);
  await page.clock.runFor(1);
  await expect(link).toHaveAccessibleName("Prepare exam for Window");
  await link.focus();
  await page.clock.runFor(999);
  await expect(link).toBeFocused();
  await page.clock.runFor(1);
  await expect(card.getByText("Status: Expired")).toBeVisible();
  await expect(link).toHaveCount(0);
  await expect(card).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(article(page, "Berlin practice").getByRole("link")).toBeFocused();
  await verify("first");
});

test("my exams explains invalid dates and unavailable actions at narrow widths", async ({ page }) => {
  await page.clock.setFixedTime(new Date(start));
  const verify = await open(page, [
    {
      json: [
        exam("Unknown", { available_until: undefined }),
        exam("Invalid", { available_from: "2030-02-30T06:00:00Z" }),
        exam("Reversed", { available_from: end, available_until: start }),
        exam("Later", { available_from: end }),
        assignment,
      ],
    },
  ]);
  await expect(region(page).getByRole("article")).toHaveCount(5);
  expect(await region(page).getByRole("link").count()).toBe(1);
  for (const title of ["Unknown", "Invalid", "Reversed"]) {
    await expect(article(page, title)).toHaveAccessibleDescription(
      /Availability unknown.*contact your institution/i,
    );
  }
  await expect(region(page)).not.toContainText("Invalid Date");
  const later = article(page, "Later");
  await expect(later).toHaveAccessibleDescription(/Not yet available.*opens/i);
  await expect(later.locator("time")).toHaveAttribute("datetime", new Date(end).toISOString());
  for (const [width, zoom] of [
    [1280, "1"],
    [320, "1"],
    [640, "2"],
  ]) {
    await page.setViewportSize({ width, height: 800 });
    await page.getByRole("main").evaluate((el, scale) => (el.style.zoom = scale), zoom);
    await expect(later.locator("time")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.getByRole("link", { name: "View released results" }).focus();
  await page.keyboard.press("Tab");
  await expect(article(page, "Berlin practice").getByRole("link")).toBeFocused();
  await verify("first");
});

test("my exams retains valid attempt routes independently of new preparation", async ({ page }) => {
  await page.clock.setFixedTime(new Date(start));
  const states = ["READY", "IN_PROGRESS", "SUBMITTED", "EXPIRED"];
  const rows = states.map((status) =>
    exam(status, {
      available_until: start,
      status: status === "SUBMITTED" ? "COMPLETED" : "ASSIGNED",
      attempts: [{ id: "saved", attempt_number: 1, status }],
    }),
  );
  rows.push(exam("generic", { lid_practice: null, attempts: rows[0].attempts }));
  const verify = await open(page, [{ json: rows }]);
  await expect(region(page).getByRole("article")).toHaveCount(5);
  expect(
    await region(page)
      .getByRole("link", { name: /^Prepare exam/ })
      .count(),
  ).toBe(0);
  for (const [index, label] of ["Continue preparation", "Resume", "View submitted state"].entries()) {
    await expect(
      article(page, states[index]).getByRole("link", { name: label + " for " + states[index] }),
    ).toHaveAttribute("href", "/candidate/exams/de-saved");
  }
  await expect(article(page, "EXPIRED").getByRole("link")).toHaveCount(0);
  await expect(article(page, "Exam assignment").getByRole("link")).toHaveAttribute(
    "href",
    "/candidate/exams/saved",
  );
  await verify("first");
});

test("my exams counts prior attempts before offering new preparation", async ({ page }) => {
  const attempts = [{ id: "prior", attempt_number: 1, status: "EXPIRED" }];
  const verify = await open(page, [
    {
      json: [
        exam("Used", { attempts }),
        exam("Remaining", { attempts, maximum_attempts: 2 }),
        exam("Unknown", { maximum_attempts: 0 }),
      ],
    },
  ]);
  await expect(region(page).getByRole("article")).toHaveCount(3);
  expect(await region(page).getByRole("link").allTextContents()).toEqual(["Prepare exam for Remaining"]);
  await expect(article(page, "Remaining").getByRole("link")).toHaveAttribute(
    "href",
    "/candidate/exams/de-assignment-Remaining",
  );
  await expect(article(page, "Used")).toHaveAccessibleDescription(/no attempts remaining/i);
  await verify("first");
});

const refresh = (page) => region(page).getByRole("button", { name: "Refresh assignments", exact: true });
const empty = "No assignments are currently available.";

async function openForRefresh(page, responses, schools) {
  const verify = await open(page, responses, schools);
  const count = responses[0].json.length;
  await expect(region(page).getByRole("status")).toHaveText(
    count === 0 ? empty : count === 1 ? "1 assignment loaded." : count + " assignments loaded.",
  );
  expect(await refresh(page).count()).toBe(1);
  await verify("first");
  return verify;
}

test("my exams refresh finds a newly issued assignment by keyboard without navigation", async ({ page }) => {
  const verify = await openForRefresh(page, [{ json: [] }, available]);
  await page.evaluate(() => (window.originalCandidatePage = true));
  for (const [width, zoom] of [
    [1280, "1"],
    [320, "1"],
    [640, "2"],
  ]) {
    await page.setViewportSize({ width, height: 800 });
    await page.getByRole("main").evaluate((el, scale) => (el.style.zoom = scale), zoom);
    await expect(refresh(page)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.getByRole("link", { name: "View released results" }).focus();
  await page.keyboard.press("Tab");
  await expect(refresh(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(region(page).getByRole("status")).toHaveText("1 assignment loaded.");
  await expect(heading(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(region(page).getByRole("link", { name: "Prepare exam for Berlin practice" })).toBeFocused();
  expect(await page.evaluate(() => window.originalCandidatePage)).toBe(true);
  await verify("first", "first");
});

test("my exams refresh replaces the list on addition, removal and a successful empty read", async ({
  page,
}) => {
  const extra = exam("Another");
  const verify = await openForRefresh(page, [
    available,
    { json: [assignment, extra] },
    { json: [extra] },
    { json: [] },
  ]);
  const list = region(page);
  await refresh(page).click();
  await expect(list.getByRole("article")).toHaveCount(2);
  await expect(list.getByRole("status")).toHaveText("2 assignments loaded.");
  await refresh(page).click();
  await expect(article(page, "Another")).toBeVisible();
  await expect(article(page, "Berlin practice")).toHaveCount(0);
  await refresh(page).click();
  await expect(list.getByRole("status")).toHaveText(empty);
  await expect(list.getByRole("article")).toHaveCount(0);
  await expect(list.getByRole("link")).toHaveCount(0);
  await expect(retry(page)).toHaveCount(0);
  await expect(refresh(page)).toBeEnabled();
  await verify("first", "first", "first", "first");
});

test("my exams refresh withdraws actions for closed assignments and exhausted attempts", async ({ page }) => {
  const active = ["Cancelled", "Completed", "Expired", "Spent", "Remaining"].map((id) => exam(id));
  const attempts = [{ id: "spent", status: "EXPIRED", attempt_number: 1 }];
  const closed = [
    exam("Cancelled", { status: "CANCELLED" }),
    exam("Completed", { status: "COMPLETED" }),
    exam("Expired", { status: "EXPIRED" }),
    exam("Spent", { attempts }),
    exam("Remaining", { attempts, maximum_attempts: 2 }),
  ];
  const verify = await openForRefresh(page, [{ json: active }, { json: closed }]);
  await expect(region(page).getByRole("link")).toHaveCount(5);
  await refresh(page).click();
  for (const label of ["Cancelled", "Completed", "Expired"])
    await expect(article(page, label)).toHaveAccessibleDescription(new RegExp("Status: " + label));
  await expect(article(page, "Spent")).toHaveAccessibleDescription(/No attempts remaining/);
  await expect(region(page).getByRole("link")).toHaveAttribute(
    "href",
    "/candidate/exams/de-assignment-Remaining",
  );
  await verify("first", "first");
});

test("my exams refresh replaces preparation links with existing attempt destinations", async ({ page }) => {
  const active = [exam("Berlin"), exam("Generic", { lid_practice: null }), exam("Running"), exam("Finished")];
  const saved = active.map((row, i) => ({
    ...row,
    status: i === 3 ? "COMPLETED" : "ASSIGNED",
    available_until: before,
    attempts: [
      { id: "saved-" + i, status: ["READY", "READY", "IN_PROGRESS", "SUBMITTED"][i], attempt_number: 1 },
    ],
  }));
  await page.clock.setFixedTime(new Date(start));
  const verify = await openForRefresh(page, [{ json: active }, { json: saved }]);
  await expect(region(page).getByRole("link", { name: /Prepare exam/ })).toHaveCount(4);
  await refresh(page).click();
  for (const [i, label] of [
    "Continue preparation for Berlin",
    "Continue preparation for exam assignment",
    "Resume for Running",
    "View submitted state for Finished",
  ].entries())
    await expect(region(page).getByRole("link", { name: label, exact: true })).toHaveAttribute(
      "href",
      "/candidate/exams/" + (i === 1 ? "" : "de-") + "saved-" + i,
    );
  await expect(region(page).getByRole("link")).toHaveCount(4);
  await verify("first", "first");
});

test("my exams refresh applies new time boundaries without polling or visibility reads", async ({ page }) => {
  await page.clock.install({ time: new Date(before) });
  await page.clock.pauseAt(new Date(start));
  const verify = await openForRefresh(page, [
    available,
    { json: [{ ...assignment, available_from: end, available_until: "2030-05-01T10:00:02Z" }] },
  ]);
  const card = article(page, "Berlin practice");
  await refresh(page).click();
  await expect(card).toHaveAccessibleDescription(/Not yet available/);
  await expect(card.getByRole("link")).toHaveCount(0);
  await page.clock.runFor(1000);
  await expect(card.getByRole("link")).toHaveAccessibleName("Prepare exam for Berlin practice");
  await page.clock.runFor(1000);
  await expect(card).toHaveAccessibleDescription(/Expired/);
  await expect(card.getByRole("link")).toHaveCount(0);
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.fastForward(60000);
  await verify("first", "first");
});

test("my exams refresh is single flight and hides actions across a pending deadline", async ({ page }) => {
  await page.clock.install({ time: new Date(before) });
  await page.clock.pauseAt(new Date(start));
  const row = { json: [{ ...assignment, available_until: end }] };
  const held = Promise.withResolvers();
  try {
    const verify = await openForRefresh(page, [row, held.promise]);
    const list = region(page);
    await expect(list.getByRole("link")).toHaveCount(1);
    const started = page.waitForRequest((req) => req.url().endsWith(path));
    await refresh(page).evaluate((el) => {
      el.click();
      el.click();
    });
    await started;
    await expect(list.getByRole("status")).toContainText("Loading assignments");
    await expect(heading(page)).toBeFocused();
    await expect(list.getByRole("link")).toHaveCount(0);
    await expect(refresh(page)).toHaveCount(0);
    await page.keyboard.press("Enter");
    await page.clock.runFor(1000);
    await expect(list.getByRole("article")).toHaveCount(0);
    await verify("first", "first");
    held.resolve(row);
    await expect(article(page, "Berlin practice")).toHaveAccessibleDescription(/Expired/);
    await expect(list.getByRole("link")).toHaveCount(0);
    await verify("first", "first");
  } finally {
    held.resolve({ json: [] });
  }
});

test("my exams refresh refuses stale links on server rejection and recovers explicitly", async ({ page }) => {
  const verify = await openForRefresh(page, [available, { ...outage, status: 403 }, { json: [exam("New")] }]);
  await refresh(page).press("Space");
  await expect(region(page).getByRole("alert")).toContainText("Assignments are unavailable");
  await expect(retry(page)).toBeFocused();
  await expect(region(page).getByRole("article")).toHaveCount(0);
  await expect(refresh(page)).toHaveCount(0);
  await verify("first", "first");
  await page.keyboard.press("Enter");
  await expect(article(page, "New")).toBeVisible();
  await expect(article(page, "Berlin practice")).toHaveCount(0);
  await expect(refresh(page)).toBeVisible();
  await verify("first", "first", "first");
});

test("my exams refresh respects moved focus and does not retry when connectivity returns", async ({
  page,
}) => {
  const held = Promise.withResolvers();
  try {
    const verify = await openForRefresh(page, [available, held.promise, { json: [] }]);
    await refresh(page).click();
    await expect(heading(page)).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    const link = page.getByRole("link", { name: "View released results" });
    await expect(link).toBeFocused();
    held.resolve("network");
    await expect(retry(page)).toBeVisible();
    await expect(region(page).getByRole("link")).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(link).toBeFocused();
    await verify("first", "first");
    await retry(page).click();
    await expect(region(page).getByRole("status")).toHaveText(empty);
    await verify("first", "first", "first");
  } finally {
    held.resolve({ json: [] });
  }
});

test("my exams refresh ignores a late parsed body after an organisation change", async ({ page }) => {
  await page.addInitScript((path) => {
    const parse = Response.prototype.json;
    Response.prototype.json = async function () {
      const body = await parse.call(this);
      if (this.url.endsWith(path) && body[0]?.id === "prior-school")
        await new Promise((resolve) => (window.releaseOldRead = resolve));
      return body;
    };
  }, path);
  const verify = await openForRefresh(
    page,
    [available, { json: [exam("prior-school")] }, { json: [exam("current-school")] }],
    ["first", "second"],
  );
  await refresh(page).click();
  await page.waitForFunction(() => !!window.releaseOldRead);
  await page.getByRole("combobox", { name: "Organisation" }).selectOption("second");
  await expect(article(page, "current-school")).toBeVisible();
  await page.evaluate(() => {
    window.releaseOldRead();
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(article(page, "current-school")).toBeVisible();
  await expect(article(page, "prior-school")).toHaveCount(0);
  await expect(region(page).getByRole("link")).toHaveCount(1);
  await verify("first", "first", "second");
});

async function leaveDuringRefresh(page, leave) {
  const held = Promise.withResolvers();
  try {
    const verify = await openForRefresh(page, [available, held.promise]);
    const match = (req) => req.url().endsWith(path);
    const started = page.waitForRequest(match);
    await refresh(page).click();
    await started;
    const aborted = page.waitForEvent("requestfailed", { predicate: match });
    await leave();
    await aborted;
    held.resolve(available);
    await expect(region(page)).toHaveCount(0);
    await expect(page.getByText("Berlin practice")).toHaveCount(0);
    await verify("first", "first");
  } finally {
    held.resolve({ json: [] });
  }
}

test("my exams refresh cancels a held read on another tab's account change", async ({ page }) => {
  await leaveDuringRefresh(page, async () => {
    await page.evaluate(() =>
      window.dispatchEvent(new StorageEvent("storage", { key: "prufai_session_event" })),
    );
    await expect(page.getByRole("heading", { name: "Sign in to the platform" })).toBeVisible();
  });
});

test("my exams refresh cancels a held read on explicit sign out", async ({ page }) => {
  await leaveDuringRefresh(page, async () => {
    await page.route("**/api/v1/auth/logout", (route) => route.fulfill({ status: 204 }));
    await page.getByRole("button", { name: /^(Sign out|Abmelden)$/ }).click();
    await expect(page).toHaveURL(/\/(login|anmelden)$/);
  });
});
