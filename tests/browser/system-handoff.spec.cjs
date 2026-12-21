const { test, expect } = require("@playwright/test");
const { login, enterPracticeGroup } = require("./support.cjs");

// Authenticated failures stay in the existing private, cleaned enrollment project.
test.use({ trace: "off", screenshot: "off", video: "off" });
test.beforeAll(enterPracticeGroup);
const systemPath = "/api/v1/platform/control-center/system";
const runbookPrefix = "https://github.com/moaltamimi-unbiasedtalent/PrufAI/blob/abdf5deee05c637100c8500fb32398e963d88726/docs/operations/";

// Real authentication and System API; only the explicitly named negative cases
// inject synthetic failures. No diagnostic payload, credential or log upload.
test("authorized System operator receives accessible read-only handoff without operational requests", async ({ page }) => {
  await login(page, "platform.admin@demo.prufai.local");
  const operations = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/v1/")) operations.push([request.method(), url.pathname]);
  });
  const snapshot = page.waitForResponse((r) => new URL(r.url()).pathname === systemPath && r.status() === 200);
  await page.goto("/control-center/system");
  await snapshot;
  const guide = page.getByRole("region", { name: "Operator handoff", exact: true });
  await expect(guide.getByRole("heading", { level: 3 })).toHaveCount(4);
  await expect(guide).toContainText("/health measures process liveness; /ready measures required dependencies");
  await expect(guide).toContainText("object-write containment: NOT_VERIFIED");
  await expect(guide).toContainText("TEST_ONLY, not live paging");
  await expect(guide).toContainText("Persisted queue counts do not prove a running worker");
  await expect(guide).toContainText("NOT_RESTRICTED_BY_V1 is not execution authorization");
  const links = guide.getByRole("link");
  await expect(links).toHaveCount(4);
  const first = links.first();
  await first.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(first).toBeFocused();
  for (let i = 0; i < 4; i += 1) {
    const link = links.nth(i);
    await expect(link).toBeFocused();
    expect((await link.getAttribute("href")).startsWith(runbookPrefix)).toBe(true);
    expect(await link.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none");
    if (i < 3) await page.keyboard.press("Tab");
  }
  await expect(guide.getByRole("button")).toHaveCount(0);
  expect(operations.filter(([method, path]) => method !== "GET" && !path.startsWith("/api/v1/auth/"))).toEqual([]);
});

test("System snapshot failures ignore opaque diagnostics and allow explicit read-only recovery", async ({ page }) => {
  await login(page, "platform.admin@demo.prufai.local");
  // Install only after login. The canary and getter counter stay in memory.
  await page.addInitScript(({ suffix }) => {
    const original = window.fetch.bind(window);
    window.__systemFailure = { active: true, reads: 0, attempts: 0 };
    window.fetch = async (...args) => {
      if (new URL(String(args[0]), location.origin).pathname === suffix) {
        window.__systemFailure.attempts += 1;
        if (window.__systemFailure.active) {
          const error = new Error();
          Object.defineProperty(error, "message", { get() {
            window.__systemFailure.reads += 1;
            return "SYNTHETIC-SYSTEM-DIAGNOSTIC-CANARY";
          } });
          throw error;
        }
      }
      return original(...args);
    };
  }, { suffix: systemPath });
  await page.goto("/control-center/system");
  const alert = page.getByRole("alert").filter({ hasText: "System status could not be verified" });
  await expect(alert).toContainText("System status could not be verified. Retry to request a new snapshot.");
  const guide = page.getByRole("region", { name: "Operator handoff", exact: true });
  await expect(guide).toContainText("No verified snapshot is available");
  expect(await page.evaluate(() => document.body.textContent.includes("SYNTHETIC-SYSTEM-DIAGNOSTIC-CANARY"))).toBe(false);
  expect(await page.evaluate(() => window.__systemFailure.reads)).toBe(0);
  await page.evaluate(() => { window.__systemFailure.active = false; });
  const recovered = page.waitForResponse((r) => new URL(r.url()).pathname === systemPath && r.status() === 200);
  const retry = page.getByRole("button", { name: "Retry loading", exact: true });
  await retry.focus();
  await page.keyboard.press("Enter");
  await recovered;
  await expect(alert).toHaveCount(0);
  await expect(guide.getByRole("heading", { level: 3 })).toHaveCount(4);
  expect(await page.evaluate(() => window.__systemFailure.reads)).toBe(0);

  // A separate authenticated tab exercises the real HTTP error boundary,
  // without the first tab's opaque network exception injection.
  const httpPage = await page.context().newPage();
  try {
    await httpPage.route(`**${systemPath}`, (route) => route.fulfill({ status: 503, json: { detail: "SYNTHETIC-HTTP-DIAGNOSTIC-CANARY" } }));
    await httpPage.goto("/control-center/system");
    await expect(httpPage.getByRole("alert").filter({ hasText: "System status could not be verified" })).toContainText("System status could not be verified");
    expect(await httpPage.evaluate(() => document.body.textContent.includes("SYNTHETIC-HTTP-DIAGNOSTIC-CANARY"))).toBe(false);
    await httpPage.unrouteAll();
    const healthy = httpPage.waitForResponse((r) => new URL(r.url()).pathname === systemPath && r.status() === 200);
    await httpPage.getByRole("button", { name: "Retry loading", exact: true }).click();
    await healthy;
    await expect(httpPage.getByRole("alert").filter({ hasText: "System status could not be verified" })).toHaveCount(0);
  } finally { await httpPage.close(); }
});

test("System handoff remains gated for tenant users and platform users without system permission", async ({ browser }) => {
  for (const limitedPlatform of [false, true]) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const identity = await login(page, limitedPlatform ? "platform.admin@demo.prufai.local" : "golden.candidate@demo.prufai.local");
      if (limitedPlatform) {
        // Reuse the profile already obtained through real UI authentication.
        // This is a UI-only denial control, not a server-side permission grant.
        // No additional credential-bearing APIRequestContext fetch is needed.
        const profile = { ...identity.profile, platform_permissions: identity.profile.platform_permissions.filter((p) => p !== "platform.system.read") };
        await page.route("**/api/v1/auth/me", (route) => route.fulfill({ status: 200, json: profile }));
      }
      let systemRequests = 0;
      page.on("request", (request) => { if (new URL(request.url()).pathname === systemPath) systemRequests += 1; });
      await page.goto("/control-center/system");
      await expect(page.getByRole("alert").filter({ hasText: limitedPlatform ? "Platform system permission is required" : "Access denied" })).toBeVisible();
      await expect(page.getByRole("region", { name: "Operator handoff" })).toHaveCount(0);
      expect(systemRequests).toBe(0);
    } finally { await context.close(); }
  }
});

async function loadedSystem(page) {
  await login(page, "platform.admin@demo.prufai.local");
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === systemPath && r.status() === 200);
  await page.goto("/control-center/system");
  const system = await (await response).json();
  await expect(page.getByRole("heading", { name: "Service status", exact: true })).toBeVisible();
  return system;
}

function watchOperationalRequests(page) {
  const mutations = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/v1/") && request.method() !== "GET" && !(request.method() === "POST" && path === "/api/v1/auth/refresh")) mutations.push([request.method(), path]);
  });
  return mutations;
}

test("System loading and held retry never claim an unavailable snapshot before failure", async ({ page }) => {
  const system = await loadedSystem(page);
  const mutations = watchOperationalRequests(page);
  let releaseInitial;
  const initialGate = new Promise((resolve) => { releaseInitial = resolve; });
  await page.route(`**${systemPath}`, async (route) => { await initialGate; await route.fulfill({ status: 200, json: system }); });
  try {
    const request = page.waitForRequest((r) => new URL(r.url()).pathname === systemPath, { timeout: 15_000 });
    await page.reload();await request;
    await expect(page.getByRole("status").filter({ hasText: "Loading system status" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Operator handoff", exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "System snapshot unavailable", exact: true })).toHaveCount(0);
  } finally { releaseInitial(); }
  await expect(page.getByRole("heading", { name: "Service status", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Operator handoff", exact: true }).getByRole("heading", { level: 3 })).toHaveCount(4);
  await page.unrouteAll();

  let attempts = 0;let releaseRetry;
  const retryGate = new Promise((resolve) => { releaseRetry = resolve; });
  await page.route(`**${systemPath}`, async (route) => {
    attempts += 1;
    if (attempts === 1) { await route.fulfill({ status: 503, json: { detail: "SYNTHETIC-PRIVATE-OUTAGE" } });return; }
    await retryGate;await route.fulfill({ status: 200, json: system });
  });
  try {
    await page.reload();
    const alert = page.getByRole("alert").filter({ hasText: "System status could not be verified" });
    await expect(alert).toBeVisible();
    await expect(page.getByRole("heading", { name: "System snapshot unavailable", exact: true })).toBeVisible();
    const retry = page.getByRole("button", { name: "Retry loading", exact: true });
    await retry.focus();
    const request = page.waitForRequest((r) => new URL(r.url()).pathname === systemPath, { timeout: 15_000 });
    await page.keyboard.press("Enter");await request;
    await expect(page.getByRole("status").filter({ hasText: "Loading system status" })).toBeVisible();
    await expect(alert).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Operator handoff", exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "System snapshot unavailable", exact: true })).toHaveCount(0);
    expect(attempts).toBe(2);
  } finally { releaseRetry(); }
  await expect(page.getByRole("heading", { name: "Service status", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "System snapshot unavailable", exact: true })).toHaveCount(0);
  expect(mutations).toEqual([]);
});

test("System readiness timestamps stay unknown when invalid and preserve valid ISO measurements", async ({ page }) => {
  const system = await loadedSystem(page);const mutations = watchOperationalRequests(page);let errors = 0;
  page.on("pageerror", () => { errors += 1; });
  const variants = [
    { value: "not-an-iso-time" }, { absent: true }, { value: null }, { value: 0 },
    { value: "2026-02-30T00:00:00Z" },
    { value: "2026-11-30T12:34:56Z", expected: "2026-11-30T12:34:56.000Z" },
    { value: "2026-11-30T12:34:56.123456+01:00", expected: "2026-11-30T11:34:56.123Z" },
  ];
  for (const variant of variants) {
    const body = structuredClone(system);
    if (variant.absent) delete body.readiness.measured_at;else body.readiness.measured_at = variant.value;
    await page.route(`**${systemPath}`, (route) => route.fulfill({ status: 200, json: body }));
    await page.reload();
    await expect(page.getByRole("heading", { name: "Service status", exact: true })).toBeVisible();
    const measurement = page.getByText("Last readiness measurement (UTC)", { exact: true }).locator("xpath=following-sibling::dd[1]");
    await expect(measurement).toHaveText(variant.expected || "NOT_VERIFIED");
    if (variant.expected) await expect(measurement.locator("time")).toHaveAttribute("datetime", variant.expected);
    else await expect(measurement.locator("time")).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Operator handoff", exact: true }).getByRole("heading", { level: 3 })).toHaveCount(4);
    expect(errors).toBe(0);
    await page.unrouteAll();
  }
  expect(mutations).toEqual([]);
});

test("System partial snapshots prioritize observed dependency outages over missing evidence", async ({ page }) => {
  const system = await loadedSystem(page);const mutations = watchOperationalRequests(page);
  for (const known of ["PostgreSQL", "Redis", "dependency readiness", "PostgreSQL, Redis"]) {
    const body = structuredClone(system);
    if (known === "PostgreSQL") { body.database.status = "UNAVAILABLE";delete body.redis;delete body.readiness; }
    if (known === "Redis") { body.redis.health = "UNAVAILABLE";delete body.database;delete body.readiness; }
    if (known === "dependency readiness") { body.readiness.status = "UNAVAILABLE";delete body.database;delete body.redis; }
    if (known === "PostgreSQL, Redis") { body.database.status = "UNAVAILABLE";body.redis.health = "UNAVAILABLE";delete body.readiness; }
    await page.route(`**${systemPath}`, (route) => route.fulfill({ status: 200, json: body }));
    await page.reload();
    const article = page.getByRole("article", { name: "Dependency recovery", exact: true });
    await expect(article).toBeVisible();
    await expect(article.locator("dd").nth(0)).toContainText("not verified (missing or unsupported state)");
    await expect(article.locator("dd").nth(1)).toContainText(`Observed unavailable signals: ${known}.`);
    await expect(article.locator("dd").nth(1)).toContainText("Keep authentication fail-closed");
    await expect(article.locator("dd").nth(1)).toContainText("Other missing or unsupported measurements remain unverified");
    await expect(article.locator("dd").nth(2)).toContainText("do not authorize infrastructure access or restart");
    await page.unrouteAll();
  }
  expect(mutations).toEqual([]);
});
