const { test, expect } = require("@playwright/test");

// Exercise the real results page without a live account, release or scoring service.
test.use({ trace: "off", screenshot: "off", video: "off" });

const released = {
  id: "practice",
  result_version_id: "version",
  classification: "PRACTICE",
  status: "RELEASED",
  effective_status: "RELEASED",
  released_at: "2026-01-03T08:30:00Z",
};

async function openResults(page, { pilot = true } = {}) {
  const profile = {
    id: "candidate",
    display_name: "Practice candidate",
    platform_permissions: [],
    v1_pilot_profile: pilot ? "BERLIN_LID_SYNTHETIC" : "DISABLED",
    memberships: [{ organisation_id: "school", status: "ACTIVE", role_keys: ["EXAMINER"], permissions: [] }],
  };
  let reply = () => ({ json: [released] });
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/v1/auth/csrf") return route.fulfill({ json: { csrf_token: "fixture" } });
    if (path === "/api/v1/auth/refresh") return route.fulfill({ json: { access_token: "fixture" } });
    if (path === "/api/v1/auth/me") return route.fulfill({ json: profile });
    if (path === "/api/v1/candidate/releases") return route.fulfill(await reply());
    return route.abort();
  });
  await page.goto("/candidate/results");
  await expect(page.getByText("Effective status: RELEASED", { exact: true })).toBeVisible();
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
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await expect(page.getByRole("article")).toHaveCount(0);
  respond(() => ({ status: 503, json: { detail: "private-fixture-detail" } }));
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  const alert = page.getByRole("main").getByRole("alert");
  await expect(alert).toContainText("Released results are unavailable");
  await expect(page.getByRole("main")).not.toContainText("private-fixture-detail");
  await expect(page.getByRole("article")).toHaveCount(0);
  respond(() => ({ json: [] }));
  await page.getByRole("button", { name: "Retry released results" }).click();
  await expect(page.getByText("No released result is available.")).toBeVisible();
  await expect(alert).toHaveCount(0);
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
    await expect(page.getByRole("link", { name: "Appeal this released result" })).toHaveCount(0);
  } finally {
    held.resolve({ json: [released] });
  }
});
