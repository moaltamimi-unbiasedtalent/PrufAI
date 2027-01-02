const { test, expect } = require("@playwright/test");

const id = () => crypto.randomUUID();
const privateText = "PROBEONLY-" + id();
const json = (json) => ({ json });
const failure = (status) => ({ status, json: { detail: privateText } });
const alert = (page) => page.locator("main").getByRole("alert");
const title = (page) => page.getByRole("heading", { name: "Appeals queue", exact: true });
const retry = (page) => page.getByRole("button", { name: "Retry appeals queue" });
const refresh = (page) => page.getByRole("button", { name: "Refresh appeals", exact: true });
const empty = (page) => page.getByText("No appeals are available for review in this organisation.");
const links = (page) => page.getByRole("table").getByRole("link");
const loading = (page) => page.getByText("Loading appeals…");
const invalid = /could not be verified/;
const offline = /connection was interrupted/i;
const denied = /permission.*institution administrator/i;
const unavailable = /temporarily unavailable.*support/i;

function appeal(patch = {}) {
  return {
    id: id(),
    status: "SUBMITTED",
    category: "SCORING",
    result_id: id(),
    challenged_result_version_id: id(),
    challenged_result_checksum: "a".repeat(64),
    current_version_number: 1,
    current_checksum: "b".repeat(64),
    ...patch,
  };
}
function pending() {
  let send;
  const response = new Promise((resolve) => {
    send = resolve;
  });
  return { send, response };
}

async function safe(page) {
  const body = page.locator("body");
  for (const projection of [await body.innerText(), await body.ariaSnapshot(), await body.innerHTML()])
    expect(projection.includes(privateText)).toBe(false);
  await expect(
    page.getByRole("button", {
      name: /adjudicate|uphold|reject appeal|start review|rescore|release result/i,
    }),
  ).toHaveCount(0);
}

async function open(page, replies, { permissions = ["appeal.read"], schools = ["first"], detail } = {}) {
  const user = id(),
    reads = [];
  let details = 0,
    unexpected = 0,
    faults = 0;
  page.on("pageerror", () => faults++);
  page.on("console", (msg) => {
    if (msg.text().includes(privateText)) faults++;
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
      base = "/api/v1/organisations/" + org + "/appeals";
    if (req.method() === "GET" && schools.includes(org)) {
      if (path === base) {
        const result = await replies[reads.push(org) - 1];
        if (result === "offline") return route.abort("failed");
        if (result) return route.fulfill(result);
      }
      if (detail && path === base + "/" + detail.id) {
        details++;
        return route.fulfill(json(detail));
      }
    }
    // This includes every write and any unsolicited detail or private evidence read.
    unexpected++;
    return route.abort();
  });
  await page.goto("/institution/appeals");
  return async () => {
    expect(reads).toEqual(replies.map((_, i) => schools[i] ?? "first"));
    expect({ details, unexpected, faults }).toEqual({ details: Number(!!detail), unexpected: 0, faults: 0 });
    await safe(page);
  };
}

async function withheld(page) {
  await safe(page);
  await expect(links(page)).toHaveCount(0);
  await expect(empty(page)).toHaveCount(0);
}
async function problem(page, message) {
  await expect(alert(page)).toBeVisible({ timeout: 3000 });
  await withheld(page);
  await expect(alert(page)).toContainText(message, { timeout: 2500 });
  await expect(retry(page)).toBeEnabled();
}
async function loaded(page, row) {
  const link = page.getByRole("link", { name: row.id, exact: true });
  await expect(link).toHaveAttribute("href", "/institution/appeals/" + row.id);
  await expect(page.getByRole("row").filter({ has: link })).toContainText(row.challenged_result_version_id);
  await expect(alert(page)).toHaveCount(0);
  await expect(loading(page)).toHaveCount(0);
  await safe(page);
  return link;
}
async function reload(page) {
  await expect(refresh(page)).toBeEnabled({ timeout: 2500 });
  await refresh(page).press("Enter");
}

test("appeals queue limits the projection to authorized references", async ({ page }) => {
  const row = appeal({
    grounds: privateText,
    decision_reason: privateText,
    additional_information: privateText,
    candidate_answers: [privateText],
    evidence_bundle: { prompt: privateText },
    category: privateText,
  });
  const check = await open(page, [json([row])], {
    permissions: ["appeal.read", "appeal.adjudicate", "result.read", "question_bank.read"],
  });
  await loaded(page, row);
  await expect(links(page)).toHaveCount(1);
  await check();
});

test("appeals queue distinguishes waiting from verified empty", async ({ page }) => {
  const p = pending(),
    check = await open(page, [p.response]);
  await expect(loading(page)).toBeVisible();
  await withheld(page);
  p.send(json([]));
  await expect(empty(page)).toBeVisible();
  await expect(alert(page)).toHaveCount(0);
  await check();
});

test("appeals queue protects private outages and restores heading focus", async ({ page }) => {
  const r = appeal(),
    check = await open(page, [failure(503), json([r])]);
  await problem(page, unavailable);
  await retry(page).focus();
  await expect(retry(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await loaded(page, r);
  await expect(title(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(refresh(page)).toBeFocused();
  await check();
});

test("appeals queue supports Space recovery after an interrupted connection", async ({ page }) => {
  const r = appeal(),
    check = await open(page, ["offline", json([r])]);
  await problem(page, offline);
  await retry(page).press("Space");
  await loaded(page, r);
  await expect(title(page)).toBeFocused();
  await check();
});

test("appeals queue recovers only after deliberate retry across repeated failures", async ({ page }) => {
  const check = await open(page, [failure(500), failure(503), "offline", json([])]);
  for (const message of [unavailable, unavailable, offline]) {
    await problem(page, message);
    await retry(page).press("Enter");
  }
  await expect(empty(page)).toBeVisible();
  await check();
});

test("appeals queue drops stale links on interrupted manual refresh", async ({ page }) => {
  const first = appeal(),
    next = appeal(),
    p = pending();
  const check = await open(page, [json([first]), p.response, json([next])]);
  await loaded(page, first);
  await reload(page);
  await expect(loading(page)).toBeVisible();
  await withheld(page);
  p.send("offline");
  await problem(page, offline);
  await retry(page).press("Space");
  await loaded(page, next);
  await expect(links(page)).toHaveCount(1);
  await expect(page.locator("body")).not.toContainText(first.id);
  await check();
});

test("appeals queue respects a deliberate focus move during recovery", async ({ page }) => {
  const p = pending(),
    r = appeal(),
    check = await open(page, [failure(503), p.response]);
  await problem(page, unavailable);
  await retry(page).press("Enter");
  await expect(loading(page)).toBeVisible();
  const away = page.getByRole("button", { name: "Sign out" });
  await away.focus();
  p.send(json([r]));
  await loaded(page, r);
  await expect(away).toBeFocused();
  await check();
});

test("appeals queue keeps authorization refusal private and actionable", async ({ page }) => {
  const check = await open(page, [failure(403)]);
  await problem(page, denied);
  await check();
});

test("appeals queue blocks reads without appeal permission", async ({ page }) => {
  const check = await open(page, [], { permissions: ["result.read", "appeal.adjudicate"] });
  await expect(page.getByRole("heading", { name: "Access restricted" })).toBeVisible();
  await withheld(page);
  await check();
});

async function rejectEach(page, items) {
  const valid = appeal(),
    check = await open(page, [...items, json([valid])]);
  for (const _ of items) {
    await problem(page, invalid);
    await retry(page).press("Enter");
  }
  await loaded(page, valid);
  await check();
}

test("appeals queue protects malformed JSON and HTML responses", async ({ page }) => {
  await rejectEach(page, [
    { body: '{"detail":"' + privateText, contentType: "application/json" },
    { body: "<h1>" + privateText + "</h1>", contentType: "text/html" },
    { body: "[]", contentType: "text/html" },
    { status: 206, json: [] },
    { status: 204 },
  ]);
});

test("appeals queue refuses unusable collections and mixed valid rows", async ({ page }) => {
  await rejectEach(page, [null, {}, [null], [appeal(), false], { detail: privateText }].map(json));
});

test("appeals queue requires a complete appeal identity before navigation", async ({ page }) => {
  await rejectEach(
    page,
    [undefined, null, privateText, 42, "", "bad/id", "..", [], {}].map((value) =>
      json([appeal({ id: value })]),
    ),
  );
});

test("appeals queue checks challenged version and result references", async ({ page }) => {
  await rejectEach(
    page,
    [
      { challenged_result_version_id: undefined },
      { challenged_result_version_id: null },
      { challenged_result_version_id: privateText },
      { challenged_result_version_id: ["bad"] },
      { result_id: "../wrong" },
      { result_id: null },
      { challenged_result_checksum: "bad" },
      { current_checksum: privateText },
      { current_version_number: 0 },
      { current_version_number: 1.5 },
    ].map((patch) => json([appeal(patch)])),
  );
});

test("appeals queue rejects unsupported statuses before rendering", async ({ page }) => {
  await rejectEach(
    page,
    [privateText, null, "UNKNOWN", ["SUBMITTED"], "toString"].map((status) => json([appeal({ status })])),
  );
});

test("appeals queue rejects duplicated IDs and inconsistent version bindings", async ({ page }) => {
  const r = appeal(),
    sameVersion = { ...r, id: id() };
  await rejectEach(
    page,
    [
      [r, r],
      [r, { ...r, id: r.id.toUpperCase() }],
      [r, appeal({ id: r.id })],
      [r, { ...sameVersion, result_id: id() }],
      [r, { ...sameVersion, challenged_result_checksum: "d".repeat(64) }],
    ].map(json),
  );
});

test("appeals queue retains closed and withdrawn history for a shared version", async ({ page }) => {
  const r = appeal(),
    rows = [
      "DRAFT",
      "SUBMITTED",
      "UNDER_REVIEW",
      "INFORMATION_REQUIRED",
      "ADJUDICATED_UPHELD",
      "ADJUDICATED_PARTIALLY_UPHELD",
      "ADJUDICATED_REJECTED",
      "WITHDRAWN",
      "CLOSED",
    ].map((status) => appeal({ status }));
  rows.push({ ...r, status: "CLOSED" }, { ...r, id: id(), status: "WITHDRAWN" });
  const check = await open(page, [json(rows)]);
  await expect(links(page)).toHaveCount(rows.length);
  for (const row of rows) {
    const link = await loaded(page, row);
    const summary = page.getByRole("row").filter({ has: link });
    await expect(summary).toContainText(row.status.replaceAll("_", " "), { ignoreCase: true });
  }
  await check();
});

test("appeals queue keeps the original challenge across a state transition", async ({ page }) => {
  const r = appeal(),
    newer = { ...r, status: "UNDER_REVIEW", current_version_number: 2, current_checksum: "c".repeat(64) };
  const check = await open(page, [json([r]), json([newer])]);
  await loaded(page, r);
  await reload(page);
  await loaded(page, r);
  await expect(page.getByRole("table")).toContainText(/under review/i);
  await check();
});

test("appeals queue refuses a changed challenge for the same appeal", async ({ page }) => {
  const r = appeal(),
    check = await open(page, [json([r]), json([{ ...r, challenged_result_version_id: id() }]), json([r])]);
  await loaded(page, r);
  await reload(page);
  await problem(page, invalid);
  await retry(page).press("Enter");
  await loaded(page, r);
  await check();
});

test("appeals queue navigates a historical reference and returns with native Back", async ({ page }) => {
  const r = appeal({ status: "WITHDRAWN" }),
    h = json([r]),
    check = await open(page, [h, h], { detail: r });
  const link = await loaded(page, r);
  await link.press("Enter");
  await expect(page.getByRole("heading", { name: "Pinned result evidence" })).toBeVisible();
  await expect(page.getByText(r.challenged_result_version_id, { exact: true })).toBeVisible();
  await page.goBack();
  await loaded(page, r);
  await check();
});

// Resolve the parsed payload after the workspace changes, even when the network read finished.
async function lateRead(page, change, schools = ["first"]) {
  const r = appeal();
  await page.addInitScript(() => {
    const parse = Response.prototype.json;
    Response.prototype.json = async function () {
      const body = await parse.call(this);
      if (this.url.endsWith("/first/appeals")) await new Promise((resolve) => (window.finishQueue = resolve));
      return body;
    };
  });
  const check = await open(
    page,
    schools.map((_, i) => (i ? failure(403) : json([r]))),
    { schools },
  );
  await page.waitForFunction(() => !!window.finishQueue);
  await change();
  await page.evaluate(() => window.finishQueue());
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
  await expect(page.locator("body")).not.toContainText(r.id);
  await expect(page.locator("body")).not.toContainText(r.challenged_result_version_id);
  await withheld(page);
  await check();
}
test("appeals queue ignores old institution reads after switching", async ({ page }) => {
  await lateRead(page, async () => {
    await page.getByRole("combobox", { name: "Organisation" }).selectOption("second");
    await expect(alert(page)).toBeVisible();
  }, ["first", "second"]);
  await problem(page, denied);
});

test("appeals queue ignores late reads after account changes", async ({ page }) => {
  await lateRead(page, async () => {
    await page.evaluate(() =>
      window.dispatchEvent(new StorageEvent("storage", { key: "prufai_session_event" })),
    );
    await expect(page.getByRole("heading", { name: "Sign in to the platform" })).toBeVisible();
  });
  await expect(
    page.getByText("The account changed in another tab. Please sign in again.", { exact: true }),
  ).toBeVisible();
});

test("appeals queue ignores late reads after signing out", async ({ page }) => {
  await lateRead(page, async () => {
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);
  });
});

async function viewport(page, width, zoom = 1) {
  await page.setViewportSize({ width, height: 900 });
  await page.locator("html").evaluate((h, z) => (h.style.zoom = String(z)), zoom);
}
async function fits(node) {
  await expect(node).toBeVisible();
  expect(
    await node.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return (
        rect.left >= 0 &&
        rect.right <= innerWidth + 1 &&
        el.scrollWidth <= el.clientWidth + 1 &&
        el.scrollHeight <= el.clientHeight + 1
      );
    }),
  ).toBe(true);
}
async function layout(page, width, zoom) {
  await viewport(page, width, zoom);
  const r = appeal({ status: "ADJUDICATED_PARTIALLY_UPHELD" });
  const check = await open(page, [json([r])]);
  const link = await loaded(page, r),
    table = page.getByRole("table", { name: "Candidate result appeals" });
  await fits(table);
  await expect(table.getByRole("columnheader")).toHaveText(["Appeal", "Status", "Result version"]);
  const item = table.getByRole("row").filter({ has: link });
  await expect(item.getByRole("rowheader")).toHaveCount(1);
  await expect(item.getByRole("cell")).toHaveCount(2);
  for (const cell of await item.locator("th, td").all()) await fits(cell);
  for (const ref of [r.id, r.challenged_result_version_id]) {
    const value = item.getByText(ref, { exact: true });
    const selectable = await value.evaluate((el, text) => {
      const range = document.createRange(),
        selection = window.getSelection();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
      const ok =
        selection.toString() === text &&
        getComputedStyle(el).userSelect !== "none" &&
        [...range.getClientRects()].every((r) => r.left >= 0 && r.right <= innerWidth + 1);
      selection.removeAllRanges();
      return ok;
    }, ref);
    expect(selectable).toBe(true);
  }
  await link.focus();
  await expect(link).toBeFocused();
  await check();
}

test("appeals queue preserves desktop table relationships", async ({ page }) => {
  await layout(page, 1280, 1);
});

test("appeals queue fits exact selectable references at narrow width", async ({ page }) => {
  await layout(page, 320, 1);
});

test("appeals queue preserves readable references under simulated zoom", async ({ page }) => {
  await layout(page, 640, 2);
});

test("appeals queue supports narrow keyboard retry and verified empty state", async ({ page }) => {
  await viewport(page, 320);
  const check = await open(page, [failure(503), json([])]);
  await problem(page, unavailable);
  await fits(alert(page));
  await fits(retry(page));
  await retry(page).press("Space");
  await fits(empty(page));
  await fits(refresh(page));
  await expect(title(page)).toBeFocused();
  await check();
});
