const { test, expect } = require("@playwright/test");

test.use({ trace: "off", screenshot: "off", video: "off" });

const own = {
  id: "practice",
  candidate_user_id: "current",
  result_version_id: "eligible",
  classification: "PRACTICE",
  status: "RELEASED",
  released_at: "2026-01-03T08:30:00Z",
};

async function mockReleases(page, candidateId = own.candidate_user_id) {
  let response = {
    json: [own, { ...own, id: "second", result_version_id: "requested", candidate_user_id: "other" }],
  };
  await page.route("**/api/v1/**", async (route) => {
    switch (new URL(route.request().url()).pathname) {
      case "/api/v1/auth/csrf":
        return route.fulfill({ json: { csrf_token: "fixture" } });
      case "/api/v1/auth/refresh":
        return route.fulfill({ json: { access_token: "fixture" } });
      case "/api/v1/auth/me":
        return route.fulfill({
          json: {
            id: candidateId,
            display_name: "Practice candidate",
            platform_permissions: [],
            memberships: [
              { organisation_id: "school", status: "ACTIVE", role_keys: ["EXAMINER"], permissions: [] },
            ],
          },
        });
      case "/api/v1/candidate/releases":
        return route.fulfill(await response);
      default:
        return route.abort();
    }
  });
  return (next) => {
    response = next;
  };
}

test("candidate history rejects the entire mixed list and recovers on retry", async ({ page }) => {
  const respond = await mockReleases(page);
  await page.goto("/candidate/results");
  const retry = page.getByRole("button", { name: "Retry released results" });
  await expect(retry).toBeVisible();
  await expect(page.locator("article, a[href*='/results/releases/'], a[href*='/appeal?']")).toHaveCount(0);
  respond({ json: [own] });
  await retry.press("Enter");
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(page.getByRole("link", { name: "Appeal this released result" })).toBeVisible();
});

test("appeal selection never offers a conflicting version or echoes a load error", async ({ page }) => {
  const respond = await mockReleases(page);
  await page.goto("/candidate/results/appeal?resultVersionId=requested");
  const retry = page.getByRole("button", { name: "Reload released results" });
  const safeError = page.getByText("Released results could not be loaded.", { exact: true });
  await expect(safeError).toBeVisible();
  await expect(page.locator("form, option")).toHaveCount(0);

  respond({ status: 503, json: { detail: "private-fixture-detail" } });
  const failure = page.waitForResponse(
    (response) => response.url().endsWith("/api/v1/candidate/releases") && response.status() === 503,
  );
  await retry.press("Enter");
  await failure;
  await expect(safeError).toBeVisible();
  await expect(page.getByText("private-fixture-detail")).toHaveCount(0);
  await expect(page.locator("form, option")).toHaveCount(0);

  respond({ json: [own] });
  await retry.press("Enter");
  const selector = page.getByRole("combobox", { name: "Released result version" });
  await expect(selector).toBeFocused();
  await expect(selector).toHaveValue("");
  await expect(selector.locator("option")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Submit appeal" })).toBeDisabled();
});

const appeal = "/candidate/results/appeal?resultVersionId=eligible";
const next = { ...own, id: "another", result_version_id: "new-version" };
const selector = (page) => page.getByRole("combobox", { name: "Released result version" });
const submit = (page) => page.getByRole("button", { name: "Submit appeal" });

async function visibility(page, state) {
  await page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

test("a blank active identity prevents history and appeal reads", async ({ page }) => {
  await mockReleases(page, "   ");
  const reads = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/v1/candidate/releases")) reads.push(request.method());
  });
  for (const path of ["/candidate/results", appeal]) {
    await page.goto(path);
    await expect(page.getByRole("button", { name: /^(Retry|Reload) released results$/ })).toBeVisible();
    await expect(page.locator("article, form, option")).toHaveCount(0);
  }
  expect(reads).toEqual([]);
});

test("inconsistent refreshes never expose a partial history or appeal action", async ({ page }) => {
  const respond = await mockReleases(page);
  for (const path of ["/candidate/results", appeal]) {
    respond({ json: [own] });
    await page.goto(path);
    await expect(page.locator("article, form")).toHaveCount(1);
    await visibility(page, "hidden");
    const actions = "article, form, option, a[href*='/results/releases/'], a[href*='/appeal?']";
    await expect(page.locator(actions)).toHaveCount(0);
    await page.evaluate((query) => {
      window.exposed = false;
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node instanceof Element && (node.matches(query) || node.querySelector(query)))
              window.exposed = true;
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }, actions);
    for (const change of [
      ...["RELEASED", "REVOKED", "SUPERSEDED", "BLOCKED"].map((effective_status) => ({
        candidate_user_id: "other",
        effective_status,
      })),
      { candidate_user_id: undefined },
      { candidate_user_id: null },
      { candidate_user_id: " " },
      { result_version_id: undefined },
      { result_version_id: " " },
      { result_version_id: own.result_version_id },
      { id: own.id },
    ]) {
      respond({ json: [own, { ...next, ...change }] });
      await visibility(page, "visible");
      await expect(page.getByRole("button", { name: /^(Retry|Reload) released results$/ })).toBeVisible();
      await expect(page.locator(actions)).toHaveCount(0);
      await visibility(page, "hidden");
    }
    expect(await page.evaluate(() => window.exposed)).toBe(false);
  }
});

test("appeal drafts survive revalidation without inheriting a stale selection", async ({ page }) => {
  const respond = await mockReleases(page);
  respond({ json: [own] });
  const writes = [];
  page.on("request", (request) => {
    if (request.method() !== "GET" && request.url().includes("/api/v1/candidate/"))
      writes.push(request.method());
  });
  await page.goto(appeal);
  await expect(selector(page)).toHaveValue("eligible");
  await page.getByLabel("Category").fill("Practice");
  await page.getByLabel("Grounds").fill("Please review this example.");
  await expect(submit(page)).toBeEnabled();

  for (const boundary of ["cached", "hidden", "offline"]) {
    if (boundary === "offline") await page.context().setOffline(true);
    else if (boundary === "hidden") await visibility(page, "hidden");
    else
      await page.evaluate(() =>
        window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })),
      );
    await expect(page.locator("form, option")).toHaveCount(0);
    const refreshed =
      boundary === "cached"
        ? [{ ...own, effective_status: "REVOKED" }, next]
        : boundary === "hidden"
          ? [{ ...next, result_version_id: "replacement" }]
          : [own];
    respond({ json: refreshed });
    if (boundary === "offline") await page.context().setOffline(false);
    else if (boundary === "hidden") await visibility(page, "visible");
    else
      await page.evaluate(() =>
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
      );

    await expect(selector(page).locator("option")).toHaveCount(2);
    await expect(selector(page)).toHaveValue("");
    await expect(submit(page)).toBeDisabled();
    await expect(page.getByLabel("Category")).toHaveValue("Practice");
    await expect(page.getByLabel("Grounds")).toHaveValue("Please review this example.");
    await expect(page.getByText(/Your draft is here/)).toBeVisible();
    await selector(page).selectOption(refreshed.at(-1).result_version_id);
    await expect(page.getByText(/Your draft is here/)).toHaveCount(0);
    await expect(submit(page)).toBeEnabled();
  }
  expect(writes).toEqual([]);
});

test("appeal reload cancels a held list and respects a later keyboard destination", async ({ page }) => {
  const respond = await mockReleases(page);
  await page.goto(appeal);
  const retry = page.getByRole("button", { name: "Reload released results" });
  const held = Promise.withResolvers();
  const isList = (request) => request.url().endsWith("/api/v1/candidate/releases");
  try {
    await expect(retry).toBeVisible();
    respond(held.promise);
    const started = page.waitForRequest(isList);
    await retry.press("Enter");
    await started;
    await expect(page.locator("form, option")).toHaveCount(0);
    const aborted = page.waitForEvent("requestfailed", { predicate: isList });
    await visibility(page, "hidden");
    held.resolve({ json: [own] });
    await aborted;
    respond({ json: [{ ...own, effective_status: "BLOCKED" }] });
    await visibility(page, "visible");
    await expect(page.getByText("No current released result is available to appeal.")).toBeVisible();
    await expect(page.locator("form, option")).toHaveCount(0);
  } finally {
    held.resolve({ json: [] });
  }

  respond({ status: 503, json: {} });
  await visibility(page, "hidden");
  await visibility(page, "visible");
  const pending = Promise.withResolvers();
  try {
    await expect(retry).toBeVisible();
    respond(pending.promise);
    await page.evaluate(() => {
      document.addEventListener(
        "keyup",
        () => {
          window.retryStillPresent = Boolean(document.querySelector("section [role=alert] button"));
        },
        { once: true },
      );
    });
    await retry.press("Enter");
    expect(await page.evaluate(() => window.retryStillPresent)).toBe(false);
    const link = page.getByRole("link", { name: /My appeal history/ });
    await expect(page.getByRole("heading", { name: "Appeal a released result" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
    pending.resolve({ json: [own] });
    await expect(selector(page)).toHaveValue("");
    await expect(link).toBeFocused();
  } finally {
    pending.resolve({ json: [] });
  }
});

test("an explicit appeal retry keeps its operation and locks the submitted form", async ({ page }) => {
  const respond = await mockReleases(page);
  respond({ json: [own] });
  const held = Promise.withResolvers();
  let firstOperation;
  let sameOperation = false;
  let attempts = 0;
  await page.route("**/api/v1/candidate/results/eligible/appeals", async (route) => {
    const operation = route.request().postDataJSON().operation_id;
    if (++attempts === 1) {
      firstOperation = operation;
      return route.fulfill({ status: 503, json: { detail: "private-fixture-detail" } });
    }
    sameOperation = Boolean(operation) && operation === firstOperation;
    await held.promise;
    return route.fulfill({ json: { id: "synthetic-appeal" } });
  });

  await page.goto(appeal);
  await page.getByLabel("Category").fill("Practice");
  await page.getByLabel("Grounds").fill("Please review this example.");
  await submit(page).click();
  await expect(page.getByText(/The appeal could not be confirmed/)).toBeVisible();
  await expect(page.getByText(/private-fixture-detail/)).toHaveCount(0);
  try {
    await submit(page).click();
    await expect.poll(() => attempts).toBe(2);
    await expect(selector(page)).toBeDisabled();
    await expect(page.getByRole("button", { name: "Submitting appeal…" })).toBeDisabled();
    await visibility(page, "hidden");
    await visibility(page, "visible");
    await expect(selector(page)).toBeDisabled();
    held.resolve();
    await expect(page.getByRole("button", { name: "Appeal submitted" })).toBeDisabled();
    await expect(selector(page)).toBeDisabled();
    expect(attempts).toBe(2);
    expect(sameOperation).toBe(true);
  } finally {
    held.resolve();
  }
});

test("appeal operations distinguish field boundaries and reuse a reselected draft", async ({ page }) => {
  const respond = await mockReleases(page);
  respond({ json: [own, next] });
  const attempts = [];
  await page.route("**/api/v1/candidate/results/*/appeals", async (route) => {
    const request = route.request();
    const { category, grounds, operation_id } = request.postDataJSON();
    attempts.push({ path: new URL(request.url()).pathname, category, grounds, id: operation_id });
    return route.fulfill({ status: 503, json: { detail: "private-fixture-detail" } });
  });

  await page.goto(appeal);
  await expect(selector(page)).toHaveValue(own.result_version_id);

  // Compare first-use positions so a failing assertion never prints operation IDs.
  async function send(category, grounds, firstUse) {
    await page.getByLabel("Category").fill(category);
    await page.getByLabel("Grounds").fill(grounds);
    const path = `/api/v1/candidate/results/${await selector(page).inputValue()}/appeals`;
    const count = attempts.length;
    const response = page.waitForResponse(
      (r) => new URL(r.url()).pathname === path && r.request().method() === "POST",
    );
    await submit(page).click();
    await response;
    await expect(page.locator("section").getByRole("alert")).toContainText(
      "The appeal could not be confirmed. Retry with the same details.",
    );
    await expect(page.getByText("private-fixture-detail")).toHaveCount(0);
    await expect(submit(page)).toBeEnabled();
    expect(attempts.length).toBe(count + 1);
    const sent = attempts[count];
    expect(sent.path).toBe(path);
    expect(sent.category).toBe(category.trim());
    expect(sent.grounds).toBe(grounds.trim());
    expect(typeof sent.id === "string" && sent.id.length === 36).toBe(true);
    expect(attempts.findIndex((entry) => entry.id === sent.id)).toBe(firstUse);
  }

  await send("Speaking", "Part:Audio", 0);
  await send("Speaking", "Part:Audio", 0);
  await send(" Speaking ", " Part:Audio ", 0);
  await send("Speaking:Part", "Audio", 3);
  await send("Speaking:Part", "Audio", 3);
  await send("Writing", "Audio", 5);
  await send("Writing", "Amended", 6);
  await selector(page).selectOption(next.result_version_id);
  await send("Writing", "Amended", 7);

  await visibility(page, "hidden");
  await visibility(page, "visible");
  await expect(selector(page)).toHaveValue("");
  await expect(submit(page)).toBeDisabled();
  await selector(page).selectOption(own.result_version_id);
  expect(attempts.length).toBe(8);
  await send("Writing", "Amended", 6);
  await send("Speaking", "Part:Audio", 0);
  expect(attempts.length).toBe(10);
});
