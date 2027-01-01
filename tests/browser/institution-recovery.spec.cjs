const { test, expect } = require("@playwright/test");

const marker = "PROBEONLY";
const invalid =
  "The assignment list could not be verified. Retry assignments. If this continues, contact support.";
const offline = "The connection was interrupted. Check your connection and retry assignments.";
const unavailable =
  "Assignments are temporarily unavailable. Retry in a moment. If this continues, contact support.";
const alert = (page) => page.locator("section").getByRole("alert");
const cards = (page) => page.getByRole("list", { name: "Institution exam assignments" }).getByRole("article");
const refresh = (page) => page.getByRole("button", { name: "Refresh assignments" });
const retry = (page) => page.getByRole("button", { name: "Retry assignments" });
const json = (body) => ({ json: body });
const failure = (status) => ({ status, json: { detail: marker } });
const malformed = { contentType: "application/json", body: marker };
const uid = () => crypto.randomUUID();

function assignment() {
  const result = {
    id: uid(),
    version_id: uid(),
    version_number: 1,
    status: "APPROVED",
    outcome: null,
    raw_awarded_points: "1",
    raw_maximum_points: "1",
    checksum: "a".repeat(64),
    scoring_run_id: uid(),
    review: null,
  };
  return {
    id: uid(),
    candidate_user_id: uid(),
    candidate_name: "Alex",
    exam_version_id: uid(),
    exam_name: "Practice exam",
    exam_version_label: "Version 1",
    status: "COMPLETED",
    maximum_attempts: 1,
    attempts: [{ id: uid(), attempt_number: 1, status: "SUBMITTED", result }],
  };
}

async function open(page, responses, { target = "", schools = ["first"] } = {}) {
  const reads = [];
  let unexpected = 0,
    echoed = false,
    crashed = false;
  page.on("console", (message) => {
    if (message.text().includes(marker)) echoed = true;
  });
  page.on("pageerror", () => {
    crashed = true;
  });
  const account = uid();
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/v1/auth/csrf") return route.fulfill(json({ csrf_token: "fixture" }));
    if (path === "/api/v1/auth/refresh") return route.fulfill(json({ access_token: "fixture" }));
    if (path === "/api/v1/auth/logout") return route.fulfill({ status: 204 });
    if (path === "/api/v1/auth/me")
      return route.fulfill(
        json({
          id: account,
          display_name: "Staff",
          platform_permissions: [],
          memberships: schools.map((id) => ({
            organisation_id: id,
            organisation_name: id,
            status: "ACTIVE",
            role_keys: ["INSTITUTION_ADMIN"],
            permissions: ["exam_assignment.read", "result.read", "scoring.run"],
          })),
        }),
      );
    const org = req.headers()["x-prufai-organisation-id"];
    if (
      schools.includes(org) &&
      path === "/api/v1/organisations/" + org + "/exam-assignments" &&
      req.method() === "GET"
    ) {
      reads.push(org);
      const response = await responses[reads.length - 1];
      if (response === "offline") return route.abort("failed");
      if (response) return route.fulfill(response);
    }
    unexpected++;
    return route.abort();
  });
  await page.goto("/institution/overview" + target);
  return async (expected = responses.map(() => "first")) => {
    expect(reads).toEqual(expected);
    expect(unexpected).toBe(0);
    expect(crashed).toBe(false);
    expect(echoed).toBe(false);
    await privateCheck(page);
  };
}

async function privateCheck(page) {
  const body = page.locator("body");
  expect((await body.innerText()).includes(marker)).toBe(false);
  expect((await body.ariaSnapshot()).includes(marker)).toBe(false);
}

async function problem(page, message) {
  await expect(alert(page)).toBeVisible();
  await privateCheck(page);
  await expect(alert(page).locator("p")).toHaveText(message);
  await expect(cards(page)).toHaveCount(0);
  await expect(page.getByText("No assignments are available in this institution.")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Score submitted attempt" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Inspect score/ })).toHaveCount(0);
}

test("inspection recovery replaces private parse errors with actionable guidance", async ({ page }) => {
  const row = assignment();
  const verify = await open(page, [json([row]), malformed, json([row])]);
  await expect(cards(page).getByRole("link")).toBeVisible();
  await refresh(page).press("Enter");
  await problem(page, invalid);
  await expect(page.locator("body")).not.toContainText(row.id);
  await verify(["first", "first"]);
  await retry(page).press("Enter");
  await expect(cards(page)).toContainText(row.id);
  await expect(alert(page)).toHaveCount(0);
  await expect(refresh(page)).toBeFocused();
  await verify();
});

test("inspection recovery supports interrupted initial reads and empty lists", async ({ page }) => {
  const verify = await open(page, ["offline", json([])]);
  await problem(page, offline);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await verify(["first"]);
  await retry(page).press("Space");
  await expect(page.getByRole("status")).toHaveText("No assignments are available in this institution.");
  await expect(refresh(page)).toBeFocused();
  await verify();
});

test("inspection recovery keeps a usable focus target after repeated outages", async ({ page }) => {
  const row = assignment();
  const verify = await open(page, [failure(500), failure(503), json([row])]);
  await problem(page, unavailable);
  const later = page.waitForResponse((r) => r.status() === 503);
  await retry(page).press("Enter");
  await later;
  await problem(page, unavailable);
  await expect(refresh(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(retry(page)).toBeFocused();
  await page.keyboard.press("Space");
  await expect(cards(page)).toContainText(row.id);
  await expect(refresh(page)).toBeFocused();
  await verify();
});

test("inspection recovery separates denied access from temporary outages", async ({ page }) => {
  const verify = await open(page, [failure(403)]);
  await problem(
    page,
    "Your account is not permitted to inspect these assignments. Contact your institution administrator.",
  );
  await expect(retry(page)).toHaveCount(0);
  await verify();
});

test("inspection recovery refuses HTML and non-JSON success responses", async ({ page }) => {
  const verify = await open(page, [
    { contentType: "text/html", body: "<html>" + marker + "</html>" },
    { contentType: "text/plain", body: "[]" },
    json([]),
  ]);
  await problem(page, invalid);
  const next = page.waitForResponse(
    (r) => r.headers()["content-type"]?.startsWith("text/plain") && r.url().endsWith("/exam-assignments"),
  );
  await retry(page).click();
  await next;
  await expect(refresh(page)).toBeFocused();
  await problem(page, invalid);
  await retry(page).click();
  await expect(page.getByRole("status")).toContainText("No assignments");
  await verify();
});

test("inspection recovery refuses null and non-list payloads", async ({ page }) => {
  const verify = await open(page, [json(null), json({ assignments: [], detail: marker }), json([])]);
  await problem(page, invalid);
  await retry(page).press("Enter");
  await expect(refresh(page)).toBeFocused();
  await problem(page, invalid);
  await retry(page).press("Enter");
  await expect(page.getByRole("status")).toContainText("No assignments");
  await verify();
});

test("inspection recovery rejects partial rows before showing any exam action", async ({ page }) => {
  const row = assignment();
  const attempt = row.attempts[0];
  const bad = [
    null,
    { ...row, attempts: {} },
    { ...row, attempts: [null] },
    { ...row, attempts: [{ ...attempt, result: { detail: marker } }] },
    { ...row, attempts: [{ ...attempt, id: null, result: null }] },
    {
      ...row,
      attempts: [
        {
          ...attempt,
          result: null,
          scoring_readiness: { has_speaking: true, components: [null], reasons: [] },
        },
      ],
    },
    { ...row, attempts: [{ ...attempt, result: { ...attempt.result, checksum: { detail: marker } } }] },
    { ...row, candidate_name: { detail: marker } },
  ];
  const pending = { ...assignment(), attempts: [{ ...attempt, id: uid(), result: null }] };
  const verify = await open(page, [
    json([row, pending]),
    ...bad.map((value) => json([row, pending, value])),
    json([row]),
  ]);
  await expect(cards(page)).toHaveCount(2);
  await expect(cards(page).getByRole("button", { name: "Score submitted attempt" })).toBeVisible();
  for (let i = 0; i < bad.length; i++) {
    const response = page.waitForResponse((r) => r.url().endsWith("/exam-assignments"));
    await (i ? retry(page) : refresh(page)).press("Enter");
    await response;
    await problem(page, invalid);
    await expect(page.locator("body")).not.toContainText(row.id);
  }
  await retry(page).press("Enter");
  await expect(cards(page)).toHaveCount(1);
  await verify();
});

test("inspection recovery honors deliberate focus movement during a deep-link retry", async ({ page }) => {
  const row = assignment();
  const held = Promise.withResolvers();
  try {
    const verify = await open(page, [failure(503), held.promise], {
      target: "#attempt-" + row.attempts[0].id,
    });
    await retry(page).press("Space");
    await expect(page.getByRole("status")).toContainText("Loading institution assignments");
    const away = page.getByRole("button", { name: "Sign out" });
    await away.focus();
    held.resolve(json([row]));
    await expect(cards(page)).toContainText(row.id);
    await expect(away).toBeFocused();
    await verify();
  } finally {
    held.resolve(json([]));
  }
});

test("inspection recovery preserves attempt focus and scoped result provenance", async ({ page }) => {
  const row = assignment();
  const attempt = row.attempts[0];
  const verify = await open(page, [json([row]), "offline", json([row])], {
    target: "#attempt-" + attempt.id,
  });
  const section = page.getByRole("region", { name: "Attempt 1" });
  await expect(section).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(section.locator("summary")).toBeFocused();
  await refresh(page).press("Enter");
  await problem(page, offline);
  await retry(page).press("Enter");
  await expect(section.getByRole("link")).toHaveAttribute(
    "href",
    "/institution/results/" + attempt.result.id,
  );
  await expect(refresh(page)).toBeFocused();
  await verify();
});

test("inspection recovery fits desktop, narrow and zoomed keyboard views", async ({ page }) => {
  const verify = await open(page, [failure(500), json([])]);
  await problem(page, unavailable);
  for (const [width, zoom] of [
    [1280, 1],
    [320, 1],
    [640, 2],
  ]) {
    await page.setViewportSize({ width, height: 900 });
    await page.locator("html").evaluate((h, z) => (h.style.zoom = String(z)), zoom);
    for (const element of [alert(page), retry(page)])
      expect(
        await element.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return el.scrollWidth <= el.clientWidth && r.left >= 0 && r.right <= innerWidth;
        }),
      ).toBe(true);
  }
  await retry(page).press("Enter");
  await expect(refresh(page)).toBeFocused();
  await expect(page.getByRole("status")).toContainText("No assignments");
  await verify();
});

// Hold a parsed read past the context boundary, even if the request has already finished.
async function lateRead(page, change, schools = ["first"], accountChanged = false) {
  await page.addInitScript(() => {
    const parse = Response.prototype.json;
    Response.prototype.json = async function () {
      const body = await parse.call(this);
      if (this.url.endsWith("/exam-assignments") && !window.releaseRead)
        await new Promise((resolve) => (window.releaseRead = resolve));
      return body;
    };
  });
  const old = assignment(),
    fresh = assignment();
  const verify = await open(
    page,
    [failure(503), json([old]), ...(schools.length === 2 ? [json([fresh])] : [])],
    { schools },
  );
  await retry(page).press("Enter");
  await page.waitForFunction(() => !!window.releaseRead);
  await change(fresh);
  await page.evaluate(async () => {
    window.releaseRead();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(page.locator("body")).not.toContainText(old.id);
  await expect(page.locator("body")).not.toContainText(old.attempts[0].result.id);
  await expect(retry(page)).toHaveCount(0);
  if (accountChanged) {
    await expect(alert(page)).toHaveText("The account changed in another tab. Please sign in again.");
  } else {
    await expect(alert(page)).toHaveCount(0);
  }
  await verify(["first", ...schools]);
}

test("inspection recovery ignores a pending read across institutions", async ({ page }) => {
  await lateRead(
    page,
    async (fresh) => {
      await page.getByRole("combobox", { name: "Organisation" }).selectOption("second");
      await expect(cards(page)).toContainText(fresh.id);
    },
    ["first", "second"],
  );
});

test("inspection recovery keeps pending data hidden after account change", async ({ page }) => {
  await lateRead(
    page,
    async () => {
      await page.evaluate(() =>
        window.dispatchEvent(new StorageEvent("storage", { key: "prufai_session_event" })),
      );
      await expect(page.getByRole("heading", { name: "Sign in to the platform" })).toBeVisible();
    },
    ["first"],
    true,
  );
});

test("inspection recovery keeps pending data hidden after sign out", async ({ page }) => {
  await lateRead(page, async () => {
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);
  });
});
