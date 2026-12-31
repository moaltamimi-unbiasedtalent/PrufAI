const { test, expect } = require("@playwright/test");

test.use({ trace: "off", screenshot: "off", video: "off" });

const released = {
  id: "practice",
  candidate_user_id: "candidate",
  result_version_id: "version",
  classification: "PRACTICE",
  status: "RELEASED",
  effective_status: "RELEASED",
  released_at: "2026-01-03T08:30:00Z",
};

async function openResults(page, { pilot = true, rows = [released] } = {}) {
  const profile = {
    id: "candidate",
    display_name: "Practice candidate",
    platform_permissions: [],
    v1_pilot_profile: pilot ? "BERLIN_LID_SYNTHETIC" : "DISABLED",
    memberships: [{ organisation_id: "school", status: "ACTIVE", role_keys: ["EXAMINER"], permissions: [] }],
  };
  let reply = () => ({ json: rows });
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/v1/auth/csrf") return route.fulfill({ json: { csrf_token: "fixture" } });
    if (path === "/api/v1/auth/refresh") return route.fulfill({ json: { access_token: "fixture" } });
    if (path === "/api/v1/auth/me") return route.fulfill({ json: profile });
    if (path === "/api/v1/candidate/releases") return route.fulfill(await reply());
    return route.abort();
  });
  await page.goto("/candidate/results");
  const badges = page.getByText("Effective status: RELEASED", { exact: true });
  await expect(badges).toHaveCount(rows.length);
  await expect(badges.first()).toBeVisible();
  return (next) => {
    reply = next;
  };
}

test("candidate results drop stale links offline and show a revocation on reconnect", async ({ page }) => {
  const respond = await openResults(page);
  const links = page.getByRole("article").getByRole("link");
  await expect(links).toHaveCount(1);
  await expect(links).toHaveText("View result and Statement of Results");
  respond(() => ({ json: [{ ...released, effective_status: "REVOKED" }] }));
  await page.context().setOffline(true);
  await expect(page.getByRole("status")).toContainText("offline");
  await expect(links).toHaveCount(0);
  await page.context().setOffline(false);
  await expect(page.getByText("Effective status: REVOKED")).toBeVisible();
  await expect(page.getByText(/Current release\./)).toHaveCount(0);
  await expect(links).toHaveText("View release history");
  await expect(links).toHaveAttribute("href", "/candidate/results/releases/practice");
  await expect(page.getByRole("link", { name: /appeal/i })).toHaveCount(0);
});

test("candidate history restore clears the snapshot before rechecking and supports retry", async ({
  page,
}) => {
  const respond = await openResults(page, { pilot: false });
  await expect(page.getByRole("link", { name: "Appeal this released result" })).toBeVisible();
  await page.getByText("Appeal this released result").focus();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await expect(page.getByRole("article")).toHaveCount(0);
  respond(() => ({ status: 503, json: { detail: "private-fixture-detail" } }));
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  const alert = page.getByRole("main").getByRole("alert");
  await expect(alert).toContainText("Released results are unavailable");
  await expect(page.getByRole("main")).not.toContainText("private-fixture-detail");
  await expect(page.getByRole("article")).toHaveCount(0);
  respond(() => ({ json: [] }));
  await expect(page.getByRole("button", { name: "Retry released results" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText("No released result is available.")).toBeVisible();
  await expect(alert).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Released results" })).toBeFocused();
});

test("candidate results discard an in-flight list when the tab is hidden", async ({ page }) => {
  const respond = await openResults(page, { pilot: false });
  const held = Promise.withResolvers();
  const started = Promise.withResolvers();
  respond(() => {
    started.resolve();
    return held.promise;
  });
  const visibility = (state) =>
    page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
  try {
    await page.getByText("Appeal this released result").focus();
    await visibility("hidden");
    await expect(page.getByRole("article")).toHaveCount(0);
    await visibility("visible");
    await started.promise;
    await expect(page.getByRole("status")).toContainText("Loading released results");
    const cancelled = page.waitForEvent("requestfailed", {
      predicate: (request) => new URL(request.url()).pathname === "/api/v1/candidate/releases",
    });
    await visibility("hidden");
    held.resolve({ json: [released] });
    await cancelled;
    respond(() => ({ json: [{ ...released, effective_status: "SUPERSEDED" }] }));
    await visibility("visible");
    await expect(page.getByText("Effective status: SUPERSEDED")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Released results" })).toBeFocused();
    await expect(page.getByRole("link", { name: "Appeal this released result" })).toHaveCount(0);
  } finally {
    held.resolve({ json: [released] });
  }
});

const rows = Array.from({ length: 6 }, (_, index) => ({
  ...released,
  id: "practice-" + index,
  result_version_id: "version-" + index,
}));

// Simulate the cached navigation boundary before the fresh read.
async function restore(page) {
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await expect(page.getByRole("article")).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
}

test("keyboard position survives reconnect and history return without retaining cached actions", async ({
  page,
}) => {
  await openResults(page, { rows });
  const links = page.getByRole("article").getByRole("link");
  await links.first().focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
  await expect(links.nth(3)).toBeFocused();
  await page.context().setOffline(true);
  await expect(links).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText("offline");
  await expect(page.getByRole("heading", { name: "Released results" })).toBeFocused();
  await page.context().setOffline(false);
  await expect(links.nth(3)).toBeFocused();
  // Chromium blurs the focused link before pagehide on a real cached navigation.
  await links.nth(3).blur();
  await restore(page);
  await expect(links.nth(3)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(links.nth(4)).toBeFocused();
  await expect(page.getByRole("link", { name: /appeal/i })).toHaveCount(0);
});

test("reordered results retain the exact appeal action and respect subsequent user focus", async ({
  page,
}) => {
  const respond = await openResults(page, { pilot: false, rows });
  const appeals = page.getByRole("link", { name: "Appeal this released result" });
  await appeals.nth(3).focus();
  respond(() => ({ json: [...rows].reverse() }));
  await restore(page);
  await expect(appeals.nth(2)).toBeFocused();
  await expect(appeals.nth(2)).toHaveAttribute("href", /resultVersionId=version-3$/);

  const held = Promise.withResolvers();
  respond(() => held.promise);
  try {
    await restore(page);
    const signOut = page.getByRole("button", { name: "Sign out", exact: true });
    await signOut.focus();
    held.resolve({ json: rows });
    await expect(appeals).toHaveCount(6);
    await expect(signOut).toBeFocused();
  } finally {
    held.resolve({ json: [] });
  }
});

// These changes retain a valid owner. A foreign owner requires a clean retry below.
async function expectHeadingFallback(page, change) {
  const respond = await openResults(page, { rows });
  const target = page.getByRole("article").nth(3).getByRole("link");
  await target.focus();
  const updated = rows.slice();
  if (change === "deleted") updated.splice(3, 1);
  else if (change === "new version") updated[3] = { ...rows[3], result_version_id: "replacement" };
  else if (change === "new release") updated[3] = { ...rows[3], id: "replacement" };
  else updated[3] = { ...rows[3], effective_status: change };
  respond(() => ({ json: updated }));
  await restore(page);
  await expect(page.getByRole("article")).toHaveCount(updated.length);
  await expect(page.getByRole("heading", { name: "Released results" })).toBeFocused();
}

// The journey reporter identifies each test by its source line.
test("focus falls back to the heading when the current release changes: REVOKED", async ({ page }) => {
  await expectHeadingFallback(page, "REVOKED");
});

test("focus falls back to the heading when the current release changes: SUPERSEDED", async ({ page }) => {
  await expectHeadingFallback(page, "SUPERSEDED");
});

test("focus falls back to the heading when the current release changes: BLOCKED", async ({ page }) => {
  await expectHeadingFallback(page, "BLOCKED");
});

test("focus falls back to the heading when the current release changes: deleted", async ({ page }) => {
  await expectHeadingFallback(page, "deleted");
});

test("focus falls back to the heading when the current release changes: new version", async ({ page }) => {
  await expectHeadingFallback(page, "new version");
});

test("focus falls back to the heading when the current release changes: new release", async ({ page }) => {
  await expectHeadingFallback(page, "new release");
});

test("focus falls back to the heading when the current release changes: other candidate", async ({
  page,
}) => {
  const respond = await openResults(page, { rows, pilot: false });
  await page
    .getByRole("article")
    .nth(3)
    .getByRole("link", { name: /Statement/ })
    .focus();
  const mixed = rows.slice();
  mixed[3] = { ...rows[3], candidate_user_id: "other" };
  respond(() => ({ json: mixed }));
  await restore(page);

  const alert = page.getByRole("main").getByRole("alert");
  await expect(alert.getByText("Released results are unavailable right now.", { exact: true })).toBeVisible();
  await expect(page.locator("article, a[href*='/results/releases/'], a[href*='/appeal?']")).toHaveCount(0);
  await expect(alert.getByRole("button", { name: "Retry released results" })).toBeFocused();
  respond(() => ({ json: rows }));
  await page.keyboard.press("Enter");
  await expect(alert).toHaveCount(0);
  await expect(page.getByRole("article")).toHaveCount(rows.length);
  await expect(page.getByRole("heading", { name: "Released results" })).toBeFocused();
});
