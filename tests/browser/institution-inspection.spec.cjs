const { test, expect } = require("@playwright/test");

const read = "exam_assignment.read";
const canary = "synthetic-private-inspection-detail";
const cards = (page) => page.getByRole("list", { name: "Institution exam assignments" }).getByRole("article");
const refresh = (page) => page.getByRole("button", { name: "Refresh assignments" });
const assignment = () => ({
  id: crypto.randomUUID(),
  candidate_user_id: crypto.randomUUID(),
  candidate_name: "Alex",
  exam_version_id: crypto.randomUUID(),
  exam_name: "Practice exam",
  exam_version_label: "Practice 1",
  status: "ASSIGNED",
  attempts: [],
  maximum_attempts: 1,
});

async function open(page, responses, { permissions = [read], create, schools = ["first"] } = {}) {
  const account = crypto.randomUUID();
  const reads = [];
  const writes = [];
  let unexpected = 0;
  let echoed = false;
  page.on("console", (message) => {
    if (message.text().includes(canary)) echoed = true;
  });
  await page.route("**/api/v1/**", (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (body) => route.fulfill({ json: body });
    if (path === "/api/v1/auth/csrf") return json({ csrf_token: "fixture" });
    if (path === "/api/v1/auth/refresh") return json({ access_token: "fixture" });
    if (path === "/api/v1/auth/logout") return route.fulfill({ status: 204 });
    if (path === "/api/v1/auth/me")
      return json({
        id: account,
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
    if (create && org === "first" && path === root + "/exam-assignment-options" && req.method() === "GET") {
      return json({
        candidates: [{ id: create.candidate_user_id, display_name: create.candidate_name }],
        exam_versions: [
          {
            id: create.exam_version_id,
            exam_id: crypto.randomUUID(),
            exam_name: create.exam_name,
            version_label: create.exam_version_label,
            standard_pack_version_id: crypto.randomUUID(),
            classification: "PRACTICE",
            status: "PUBLISHED",
          },
        ],
      });
    }
    if (schools.includes(org) && path === root + "/exam-assignments") {
      if (req.method() === "GET") {
        reads.push(org);
        const response = responses[reads.length - 1];
        if (response === "offline") return route.abort("failed");
        if (response === "denied") return route.fulfill({ status: 403, json: { detail: canary } });
        if (response) return json(response);
      }
      if (create && req.method() === "POST") {
        writes.push(req.postDataJSON());
        return route.fulfill({ status: 201, json: { id: create.id, status: "ASSIGNED" } });
      }
    }
    unexpected++;
    return route.abort();
  });
  await page.goto(create ? "/institution/assignments" : "/institution/overview");
  return async (expected = responses.map(() => "first")) => {
    expect(reads).toEqual(expected);
    expect(writes).toEqual(
      create
        ? [
            {
              candidate_user_id: create.candidate_user_id,
              exam_version_id: create.exam_version_id,
              maximum_attempts: 1,
            },
          ]
        : [],
    );
    expect(unexpected).toBe(0);
    expect(echoed).toBe(false);
    await expect(page.locator("body")).not.toContainText(canary);
  };
}

async function identify(card, row) {
  const label = "Assignment reference: " + row.id;
  await expect(card.getByRole("heading", { level: 2 })).toHaveText(row.exam_name);
  await expect(card.getByText(label, { exact: true })).toBeVisible({ timeout: 3000 });
  await expect(card).toHaveAccessibleName(row.exam_name + " " + label);
  await expect(card).toContainText("Assignment: " + row.status);
  await expect(card).not.toContainText(row.candidate_user_id);
  await expect(card).not.toContainText(row.exam_version_id);
}

test("inspection keeps identical assignments distinct through reversal and removal", async ({ page }) => {
  const first = assignment();
  const second = { ...first, id: crypto.randomUUID() };
  const verify = await open(page, [[first, second], [second, first], [first]]);
  const list = cards(page);
  await expect(list).toHaveCount(2);
  await identify(list.first(), first);
  await identify(list.last(), second);
  await refresh(page).press("Enter");
  await identify(list.first(), second);
  await identify(list.last(), first);
  await expect(refresh(page)).toBeFocused();
  await refresh(page).press("Space");
  await expect(list).toHaveCount(1);
  await identify(list, first);
  await expect(page.locator("body")).not.toContainText(second.id);
  await verify();
});

test("inspection matches a confirmed reference among similar historical records", async ({ page }) => {
  const created = assignment();
  const older = { ...created, id: crypto.randomUUID() };
  const verify = await open(page, [[older, created]], {
    create: created,
    permissions: [read, "exam_assignment.manage", "exam.read", "membership.read"],
  });
  await page
    .getByRole("combobox", { name: "Candidate", exact: true })
    .selectOption(created.candidate_user_id);
  await page.getByRole("combobox", { name: "Practice exam version" }).selectOption(created.exam_version_id);
  await page.getByRole("button", { name: "Assign assessment", exact: true }).press("Enter");
  await expect(page.getByRole("status")).toContainText("Assignment reference: " + created.id);
  await page.getByRole("link", { name: "Inspect existing assignments" }).press("Enter");
  await expect(cards(page)).toHaveCount(2);
  await identify(cards(page).first(), older);
  await identify(cards(page).last(), created);
  await expect(page.getByText("Assessment assigned.")).toHaveCount(0);
  await verify();
});

test("inspection ties attempt progression and exhaustion to the right reference", async ({ page }) => {
  const row = assignment();
  const id = crypto.randomUUID();
  const stages = ["READY", "IN_PROGRESS", "SUBMITTED"].map((status) => ({
    ...row,
    status: status === "SUBMITTED" ? "COMPLETED" : "AVAILABLE",
    attempts: [{ id, status, attempt_number: 1, result: null }],
  }));
  const other = assignment();
  const verify = await open(
    page,
    stages.map((stage) => [other, stage]),
    { permissions: [read, "scoring.run"] },
  );
  for (const stage of stages) {
    if (stage !== stages[0]) await refresh(page).click();
    const card = cards(page).last();
    const status = stage.attempts[0].status;
    await expect(card.getByRole("heading", { level: 3 })).toHaveText("Attempt 1: " + status);
    await expect(card).toContainText("1 of 1 attempts used");
    await expect(card.getByRole("button", { name: "Score submitted attempt" })).toHaveCount(
      status === "SUBMITTED" ? 1 : 0,
    );
    await expect(card.getByRole("link")).toHaveCount(0);
    await identify(card, stage);
    await identify(cards(page).first(), other);
  }
  await verify();
});

test("inspection refuses malformed references without borrowing another identity", async ({ page }) => {
  const missing = assignment();
  delete missing.id;
  const valid = assignment();
  valid.id = valid.id.toUpperCase();
  const rows = [
    missing,
    ...[null, "", 42, [valid.id], { toString: canary }, valid.id + canary].map((id) => ({
      ...assignment(),
      id,
    })),
    valid,
  ];
  const verify = await open(page, [rows]);
  await expect(cards(page)).toHaveCount(rows.length);
  await expect(cards(page).getByText("Assignment reference: Unavailable", { exact: true })).toHaveCount(
    rows.length - 1,
  );
  await expect(cards(page).filter({ hasText: valid.id })).toHaveCount(1);
  await identify(cards(page).last(), valid);
  await verify();
});

test("inspection denies the route without the assignment read grant", async ({ page }) => {
  const verify = await open(page, [], { permissions: ["exam_assignment.manage"] });
  await expect(page.getByRole("heading", { name: "Access restricted" })).toBeVisible();
  await expect(cards(page)).toHaveCount(0);
  await verify();
});

test("inspection clears prior references when the server refuses access", async ({ page }) => {
  const first = assignment();
  const verify = await open(page, [[first], "denied"]);
  await identify(cards(page), first);
  await refresh(page).click();
  await expect(page.locator("section").getByRole("alert")).toContainText("not permitted");
  await expect(page.locator("body")).not.toContainText(first.id);
  await expect(cards(page)).toHaveCount(0);
  await verify();
});

test("inspection interrupted refresh requires an explicit read to recover", async ({ page }) => {
  const first = assignment(),
    replacement = assignment();
  const verify = await open(page, [[first], "offline", [replacement]]);
  await identify(cards(page), first);
  await refresh(page).press("Enter");
  const retry = page.getByRole("button", { name: "Retry assignments" });
  await expect(retry).toBeVisible();
  await expect(page.locator("body")).not.toContainText(first.id);
  await verify(["first", "first"]);
  await retry.press("Enter");
  await identify(cards(page), replacement);
  await expect(retry).toHaveCount(0);
  await verify();
});

test("inspection ignores a late refresh from the previous organisation", async ({ page }) => {
  await page.addInitScript(() => {
    const parse = Response.prototype.json;
    let reads = 0;
    Response.prototype.json = async function () {
      const body = await parse.call(this);
      if (this.url.endsWith("/exam-assignments") && ++reads === 2)
        await new Promise((resolve) => (window.finishInspection = resolve));
      return body;
    };
  });
  const first = assignment(),
    late = assignment(),
    second = assignment();
  const verify = await open(page, [[first], [late], [second]], { schools: ["first", "second"] });
  await identify(cards(page), first);
  await refresh(page).click();
  await page.waitForFunction(() => !!window.finishInspection);
  await expect(cards(page)).toHaveCount(0);
  await page.getByRole("combobox", { name: "Organisation" }).selectOption("second");
  await identify(cards(page), second);
  await page.evaluate(async () => {
    window.finishInspection();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(cards(page)).toHaveCount(1);
  await identify(cards(page), second);
  for (const id of [first.id, late.id]) await expect(page.locator("body")).not.toContainText(id);
  await verify(["first", "first", "second"]);
});

test("inspection removes the reference on a cross-tab account change", async ({ page }) => {
  const row = assignment();
  const verify = await open(page, [[row]]);
  await identify(cards(page), row);
  await page.evaluate(() =>
    window.dispatchEvent(new StorageEvent("storage", { key: "prufai_session_event" })),
  );
  await expect(page.getByRole("heading", { name: "Sign in to the platform" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(row.id);
  await verify();
});

test("inspection removes the reference after staff sign out", async ({ page }) => {
  const row = assignment();
  const verify = await open(page, [[row]]);
  await identify(cards(page), row);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.locator("body")).not.toContainText(row.id);
  await verify();
});

test("inspection references reflow and remain selectable without extra tab stops", async ({ page }) => {
  const row = assignment();
  const verify = await open(page, [[row]]);
  const card = cards(page);
  await identify(card, row);
  for (const [width, zoom] of [
    [1280, 1],
    [320, 1],
    [640, 2],
  ]) {
    await page.setViewportSize({ width, height: 900 });
    await page.locator("html").evaluate((el, value) => (el.style.zoom = String(value)), zoom);
    const label = card.getByText("Assignment reference: " + row.id, { exact: true });
    await expect(label).toBeVisible();
    expect(
      await label.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const rect = el.getBoundingClientRect();
        return (
          el.scrollWidth <= el.clientWidth &&
          rect.left >= 0 &&
          rect.right <= innerWidth &&
          selection.toString().includes("Assignment reference:")
        );
      }),
    ).toBe(true);
    expect(await page.evaluate(() => getSelection().toString())).toContain(row.id);
    await expect(card.locator("a,button,input,[tabindex]")).toHaveCount(0);
  }
  await verify();
});
