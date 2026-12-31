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

async function mockReleases(page) {
  let response = {
    json: [own, { ...own, id: "second", result_version_id: "requested", candidate_user_id: "other" }],
  };
  await page.route("**/api/v1/**", (route) => {
    switch (new URL(route.request().url()).pathname) {
      case "/api/v1/auth/csrf":
        return route.fulfill({ json: { csrf_token: "fixture" } });
      case "/api/v1/auth/refresh":
        return route.fulfill({ json: { access_token: "fixture" } });
      case "/api/v1/auth/me":
        return route.fulfill({
          json: {
            id: own.candidate_user_id,
            display_name: "Practice candidate",
            platform_permissions: [],
            memberships: [
              { organisation_id: "school", status: "ACTIVE", role_keys: ["EXAMINER"], permissions: [] },
            ],
          },
        });
      case "/api/v1/candidate/releases":
        return route.fulfill(response);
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
  await expect(selector).toHaveValue("");
  await expect(selector.locator("option")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Submit appeal" })).toBeDisabled();
});
