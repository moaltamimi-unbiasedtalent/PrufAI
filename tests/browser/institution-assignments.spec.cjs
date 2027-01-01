const { test, expect } = require("@playwright/test");

const candidate = (page) => page.getByRole("combobox", { name: "Candidate", exact: true });
const version = (page) => page.getByRole("combobox", { name: "Practice exam version", exact: true });
const submit = (page) => page.getByRole("button", { name: "Assign assessment", exact: true });
const inspect = (page) => page.getByRole("link", { name: "Inspect existing assignments" });
const alert = (page) => page.locator("section").getByRole("alert");
const canary = "synthetic-private-assignment-detail";
const refusal = (status) => ({ status, json: { detail: canary } });
const created = () => ({ status: 201, json: { id: crypto.randomUUID(), status: "ASSIGNED" } });

async function open(page, responses, { read = true, schools = ["first"], failOptions = false } = {}) {
  const permissions = ["exam_assignment.manage", "exam.read", "membership.read"];
  if (read) permissions.push("exam_assignment.read");
  const user = crypto.randomUUID();
  const candidates = ["Alex", "Sam"].map((display_name) => ({ id: crypto.randomUUID(), display_name }));
  const exams = ["Alpha", "Beta"].map((exam_name) => ({
    id: crypto.randomUUID(),
    exam_id: crypto.randomUUID(),
    exam_name,
    version_label: "Practice 1",
    standard_pack_version_id: crypto.randomUUID(),
    status: "PUBLISHED",
    classification: "PRACTICE",
  }));
  const writes = [];
  const reads = [];
  let inspections = 0;
  let unexpected = 0;
  let echoed = false;
  page.on("console", (message) => {
    if (message.text().includes(canary)) echoed = true;
  });
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (body) => route.fulfill({ json: body });
    if (path === "/api/v1/auth/csrf") return json({ csrf_token: "fixture" });
    if (path === "/api/v1/auth/refresh") return json({ access_token: "fixture" });
    if (path === "/api/v1/auth/logout") return route.fulfill({ status: 204 });
    if (path === "/api/v1/auth/me")
      return json({
        id: user,
        display_name: "Staff",
        platform_permissions: [],
        memberships: schools.map((id) => ({
          organisation_id: id,
          organisation_name: id,
          status: "ACTIVE",
          permissions,
          role_keys: ["INSTITUTION_ADMIN"],
        })),
      });
    const org = req.headers()["x-prufai-organisation-id"];
    const root = "/api/v1/organisations/" + org;
    if (schools.includes(org) && path === root + "/exam-assignment-options" && req.method() === "GET") {
      reads.push(org);
      if (failOptions && reads.length === 1) return route.fulfill(refusal(503));
      return json({ candidates, exam_versions: exams });
    }
    if (path === "/api/v1/organisations/first/exam-assignments" && org === "first") {
      if (req.method() === "POST") {
        writes.push(req.postDataJSON());
        const response = await responses[writes.length - 1];
        if (response === "network") return route.abort("failed");
        if (response) return route.fulfill(response);
      }
      if (read && req.method() === "GET") {
        inspections++;
        return json([
          {
            id: crypto.randomUUID(),
            candidate_user_id: candidates[0].id,
            candidate_name: "Alex",
            exam_version_id: exams[0].id,
            exam_version_label: "Practice 1",
            exam_name: "Alpha",
            status: "ASSIGNED",
            attempts: [],
            maximum_attempts: 1,
          },
        ]);
      }
    }
    unexpected++;
    return route.abort();
  });
  await page.goto("/institution/assignments");
  async function choose(index = 0) {
    await candidate(page).selectOption(candidates[index].id);
    await version(page).selectOption(exams[index].id);
  }
  async function verify({ pairs = [0], options = ["first"], inspected = 0 } = {}) {
    expect(reads).toEqual(options);
    expect(inspections).toBe(inspected);
    expect(unexpected).toBe(0);
    expect(writes).toEqual(
      pairs.map((i) => ({
        candidate_user_id: candidates[i].id,
        exam_version_id: exams[i].id,
        maximum_attempts: 1,
      })),
    );
    expect(echoed).toBe(false);
    await expect(page.locator("body")).not.toContainText(canary);
  }
  if (!failOptions) await choose();
  return { choose, verify };
}

async function uncertain(page) {
  await expect(alert(page)).toBeVisible();
  expect(await submit(page).isDisabled()).toBe(true);
  await expect(alert(page)).toContainText("may already exist");
  await expect(candidate(page)).toBeDisabled();
  await expect(version(page)).toBeDisabled();
  await expect(page.getByText(/Assignment reference:/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Reload assignment options" })).toHaveCount(0);
}

test("institution interrupted creation locks the operation and keeps inspection explicit", async ({
  page,
}) => {
  const { verify } = await open(page, ["network"]);
  await submit(page).press("Enter");
  await uncertain(page);
  await expect(alert(page)).toBeFocused();
  await page.locator("form").evaluate((form) => form.requestSubmit());
  await page.evaluate(() => {
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.keyboard.press("Tab");
  await expect(inspect(page)).toBeFocused();
  await verify();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Alpha" })).toBeVisible();
  await expect(page.getByText(/Assessment assigned/)).toHaveCount(0);
  await verify({ inspected: 1 });
});

test("institution manager without read access gets a safe staff handoff", async ({ page }) => {
  const { verify } = await open(page, [refusal(503)], { read: false });
  await submit(page).click();
  await uncertain(page);
  await expect(page.locator('a[href="/institution/overview"]')).toHaveCount(0);
  await expect(alert(page)).toContainText("authorised");
  await verify();
});

test("institution recovery requires fresh selection and a deliberate new submission", async ({ page }) => {
  const { verify, choose } = await open(page, [refusal(502), created()]);
  await submit(page).click();
  await uncertain(page);
  await page.getByRole("button", { name: "Choose again after checking" }).press("Space");
  await expect(candidate(page)).toBeEnabled();
  await expect(candidate(page)).toHaveValue("");
  await expect(version(page)).toHaveValue("");
  await expect(submit(page)).toBeDisabled();
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  await choose(1);
  await verify({ options: ["first", "first"] });
  await submit(page).click();
  await expect(page.getByRole("status")).toContainText("Assessment assigned.");
  await expect(inspect(page)).toBeVisible();
  await verify({ options: ["first", "first"], pairs: [0, 1] });
});

test("institution delayed creation is single flight and allows another deliberate assignment", async ({
  page,
}) => {
  const held = Promise.withResolvers();
  try {
    const { verify, choose } = await open(page, [held.promise, created()], { read: false });
    const sent = page.waitForRequest((req) => req.url().endsWith("/exam-assignments"));
    await submit(page).evaluate((button) => {
      button.click();
      button.form.requestSubmit();
    });
    await sent;
    await expect(candidate(page)).toBeDisabled();
    await expect(version(page)).toBeDisabled();
    await verify();
    held.resolve(created());
    await expect(page.getByRole("status")).toContainText("Assessment assigned.");
    expect(await page.locator('a[href="/institution/overview"]').count()).toBe(0);
    await page.getByRole("button", { name: "Assign another assessment" }).click();
    await expect(submit(page)).toBeDisabled();
    await choose(1);
    await submit(page).click();
    await expect(page.getByRole("status")).toContainText("Assessment assigned.");
    await verify({ options: ["first", "first"], pairs: [0, 1] });
  } finally {
    held.resolve(created());
  }
});

test("institution options failure retries only the read and hides server details", async ({ page }) => {
  const { verify } = await open(page, [], { failOptions: true });
  await expect(alert(page)).toBeVisible();
  expect(await alert(page).innerText()).not.toContain(canary);
  await page.getByRole("button", { name: "Reload assignment options" }).click();
  await expect(candidate(page)).toHaveValue("");
  await expect(submit(page)).toBeDisabled();
  await verify({ options: ["first", "first"], pairs: [] });
});

test("institution validation refusal asks for a new selection", async ({ page }) => {
  const { verify } = await open(page, [refusal(422)]);
  await submit(page).click();
  await expect(alert(page)).toBeVisible();
  expect(await alert(page).innerText()).toContain("selection was refused");
  await page.getByRole("button", { name: "Reload assignment options" }).click();
  await expect(candidate(page)).toHaveValue("");
  await verify({ options: ["first", "first"] });
});

test("institution permission refusal does not offer a write retry", async ({ page }) => {
  const { verify } = await open(page, [refusal(403)]);
  await submit(page).click();
  await expect(alert(page)).toBeVisible();
  expect(await alert(page).innerText()).toContain("permission");
  await expect(submit(page)).toBeDisabled();
  await expect(page.getByRole("button", { name: /Reload|Choose again/ })).toHaveCount(0);
  await verify();
});

test("institution invalid creation receipt cannot establish success", async ({ page }) => {
  const { verify } = await open(page, [{ status: 201, json: { id: canary, status: "ASSIGNED" } }]);
  await submit(page).click();
  await expect(page.getByText(/Assignment reference:/).or(alert(page))).toBeVisible();
  expect(await page.getByText(/Assignment reference:/).count()).toBe(0);
  await uncertain(page);
  await verify();
});

test("institution interrupted creation preserves moved focus and narrow reflow", async ({ page }) => {
  const held = Promise.withResolvers();
  try {
    const { verify } = await open(page, [held.promise]);
    const sent = page.waitForRequest((req) => req.url().endsWith("/exam-assignments"));
    await submit(page).click();
    await sent;
    const signOut = page.getByRole("button", { name: "Sign out" });
    await signOut.focus();
    held.resolve(refusal(500));
    await uncertain(page);
    await expect(signOut).toBeFocused();
    for (const [width, zoom] of [
      [1280, "1"],
      [320, "1"],
      [640, "2"],
    ]) {
      await page.setViewportSize({ width, height: 800 });
      await page
        .locator("section")
        .filter({ has: candidate(page) })
        .evaluate((el, scale) => (el.style.zoom = scale), zoom);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expect(inspect(page)).toBeVisible();
    }
    await verify();
  } finally {
    held.resolve(refusal(500));
  }
});

async function lateResponse(page, change, schools = ["first"]) {
  await page.addInitScript(() => {
    const parse = Response.prototype.json;
    Response.prototype.json = async function () {
      const body = await parse.call(this);
      if (this.url.endsWith("/exam-assignments") && this.status === 201)
        await new Promise((resolve) => (window.finishAssignment = resolve));
      return body;
    };
  });
  const { verify } = await open(page, [created()], { schools });
  await submit(page).click();
  await page.waitForFunction(() => !!window.finishAssignment);
  await change();
  await page.evaluate(async () => {
    window.finishAssignment();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(page.getByText(/Assignment reference:/)).toHaveCount(0);
  await verify({ options: schools });
}

test("institution late confirmation stays out of the next organisation", async ({ page }) => {
  await lateResponse(page, async () => {
    await page.getByRole("combobox", { name: "Organisation" }).selectOption("second");
    await expect(candidate(page)).toHaveValue("");
  }, ["first", "second"]);
  await expect(submit(page)).toBeDisabled();
});

test("institution late confirmation stays out of another account", async ({ page }) => {
  await lateResponse(page, async () => {
    await page.evaluate(() =>
      window.dispatchEvent(new StorageEvent("storage", { key: "prufai_session_event" })),
    );
    await expect(page.getByRole("heading", { name: "Sign in to the platform" })).toBeVisible();
  });
  await expect(candidate(page)).toHaveCount(0);
});

test("institution late confirmation stays hidden after sign out", async ({ page }) => {
  await lateResponse(page, async () => {
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);
  });
  await expect(candidate(page)).toHaveCount(0);
});

test("institution accepted but incomplete response cannot confirm creation", async ({ page }) => {
  const { verify } = await open(page, [{ ...created(), status: 202 }]);
  await submit(page).click();
  await expect(page.getByText(/Assignment reference:/).or(alert(page))).toBeVisible();
  expect(await page.getByText(/Assignment reference:/).count()).toBe(0);
  await uncertain(page);
  await verify();
});

test("institution creation never follows a redirect with the assignment payload", async ({ page }) => {
  let forwarded = 0;
  page.on("request", (req) => {
    if (req.redirectedFrom()?.url().endsWith("/exam-assignments")) forwarded++;
  });
  const { verify } = await open(page, [{ status: 307, headers: { location: "/intercepted-assignment" } }]);
  await submit(page).click();
  await expect(alert(page)).toBeVisible();
  expect(forwarded).toBe(0);
  await uncertain(page);
  await verify();
});
