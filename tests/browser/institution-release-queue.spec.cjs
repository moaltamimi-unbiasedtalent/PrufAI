const { test, expect } = require("@playwright/test");
const id = () => crypto.randomUUID();
const privateText = "PROBEONLY-" + id();
const json = (json) => ({ json });
const failure = (status) => ({ status, json: { detail: privateText } });
const alert = (page) => page.locator("section").getByRole("alert");
const title = (page) => page.getByRole("heading", { name: "Governed result releases" });
const retry = (page) => page.getByRole("button", { name: "Retry loading releases" });
const refresh = (page) => page.getByRole("button", { name: "Refresh releases", exact: true });
const writes = (page) =>
  page.getByRole("button", { name: /Release approved result|Record governed release|Recording release/ });
const link = (page) => page.getByRole("link", { name: "Inspect release detail and artifacts" });
const select = (page) => page.getByRole("combobox", { name: /Predecessor release/ });
const emptyHistory = (page) => page.getByText("No release records are available.");
const emptyQueue = (page) => page.getByText("No inspected result is waiting for a release record.");
const invalid = /could not be verified/;
const offline = /connection was interrupted/i;
const denied = /permission.*institution administrator/i;
const unavailable = /temporarily unavailable.*support/i;
const readers = ["result.read", "exam_assignment.read"];
const staff = [...readers, "result.release"];
const timestamp = "2026-01-02T10:00:00Z";

function release() {
  const result_version_id = id(),
    result_checksum = "b".repeat(64);
  return {
    id: id(),
    candidate_user_id: id(),
    attempt_id: id(),
    assessment_result_id: id(),
    scoring_run_id: id(),
    standard_pack_version_id: id(),
    result_version_id,
    classification: "PRACTICE",
    status: "RELEASED",
    effective_status: "RELEASED",
    released_at: timestamp,
    checksum: "c".repeat(64),
    result_checksum,
  };
}
async function safe(page) {
  const body = page.locator("body");
  expect((await body.innerText()).includes(privateText)).toBe(false);
  expect((await body.ariaSnapshot()).includes(privateText)).toBe(false);
  expect((await body.innerHTML()).includes(privateText)).toBe(false);
}

function assignment(r = release(), status = "APPROVED") {
  return {
    id: id(),
    candidate_user_id: r.candidate_user_id,
    candidate_name: "Synthetic learner",
    exam_name: "Practice",
    attempts: [
      {
        id: r.attempt_id,
        result: {
          id: r.assessment_result_id,
          version_id: r.result_version_id,
          checksum: r.result_checksum,
          status,
        },
      },
    ],
  };
}
function correction() {
  const prior = { ...release(), effective_status: "BLOCKED" };
  const current = {
    ...prior,
    id: id(),
    result_version_id: id(),
    supersedes_release_id: prior.id,
    effective_status: "RELEASED",
  };
  return { prior, current, source: assignment(current) };
}
function pending() {
  let send;
  const response = new Promise((resolve) => {
    send = resolve;
  });
  return { response, send };
}

// Requests are sequenced independently. Even a failed read must never trigger a write.
async function open(
  page,
  history,
  queue,
  { permissions = staff, schools = ["first"], detail, posts = [] } = {},
) {
  const user = id(),
    reads = [],
    sources = [],
    operations = [];
  let unexpected = 0,
    faults = 0,
    returns = 0;
  page.on("pageerror", () => faults++);
  page.on("console", (m) => {
    if (m.text().includes(privateText)) faults++;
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
      base = "/api/v1/organisations/" + org;
    if (schools.includes(org)) {
      if (req.method() === "GET") {
        if (detail && path === base + "/releases/" + detail.id) {
          returns++;
          return route.fulfill(
            json({
              ...detail,
              result: {
                result_version_id: detail.result_version_id,
                result_checksum: detail.result_checksum,
              },
              statements: [],
              certificates: [],
            }),
          );
        }
        let response;
        if (path === base + "/releases") response = await history[reads.push(org) - 1];
        if (path === base + "/exam-assignments") response = await queue[sources.push(org) - 1];
        if (response === "offline") return route.abort("failed");
        if (response) return route.fulfill(response);
      }
      const post = posts[operations.length];
      if (
        post &&
        req.method() === "POST" &&
        path === base + "/result-versions/" + post.version + "/release"
      ) {
        const { operation_id, ...params } = req.postDataJSON();
        expect(params).toEqual(post.previous ? { supersedes_release_id: post.previous } : {});
        expect(typeof operation_id === "string" && operation_id.length > 0).toBe(true);
        operations.push(operation_id);
        return route.fulfill(await post.response);
      }
    }
    unexpected++;
    return route.abort();
  });
  await page.goto("/institution/releases");
  return async () => {
    expect(reads).toEqual(history.map((_, i) => schools[i] ?? "first"));
    expect(sources).toEqual(queue.map((_, i) => schools[i] ?? "first"));
    expect(returns).toBe(Number(!!detail));
    expect({ unexpected, faults }).toEqual({ unexpected: 0, faults: 0 });
    expect(operations).toHaveLength(posts.length);
    await safe(page);
    return operations;
  };
}
async function withheld(page) {
  await safe(page);
  for (const node of [writes(page), link(page), select(page), emptyHistory(page), emptyQueue(page)])
    await expect(node).toHaveCount(0);
}
async function problem(page, text) {
  await expect(alert(page)).toBeVisible({ timeout: 3000 });
  await withheld(page);
  await expect(alert(page)).toContainText(text);
  await expect(retry(page)).toBeEnabled();
}
async function reload(page) {
  await expect(refresh(page)).toBeEnabled({ timeout: 3000 });
  await refresh(page).press("Enter");
}
async function recovered(page, r) {
  await expect(link(page)).toHaveAttribute("href", "/institution/releases/" + r.id);
  await expect(alert(page)).toHaveCount(0);
}

test("release queue excludes recorded versions and displays approval state", async ({ page }) => {
  const r = release(),
    ready = assignment(),
    blocked = assignment(release(), "REVIEW_REQUIRED");
  const check = await open(page, [json([r])], [json([ready, assignment(r, "RELEASED"), blocked])]);
  await recovered(page, r);
  await expect(writes(page)).toHaveText("Release approved result");
  await expect(page.getByText(/Blocked: this result/)).toBeVisible();
  await expect(page.getByText(r.result_version_id)).toHaveCount(0);
  await check();
});

test("release queue suppresses empty claims while waiting for either source", async ({ page }) => {
  const q = pending(),
    check = await open(page, [json([])], [q.response]);
  await expect(page.getByText(/Loading release history/)).toBeVisible();
  await withheld(page);
  q.send(json([{ ...assignment(), attempts: [{ id: id(), result: null }] }]));
  await expect(emptyHistory(page)).toBeVisible();
  await expect(emptyQueue(page)).toBeVisible();
  await check();
});

test("release queue protects history outage details and restores keyboard focus", async ({ page }) => {
  const r = release(),
    q = json([assignment(r, "RELEASED")]);
  const check = await open(page, [failure(503), json([r])], [q, q]);
  await problem(page, unavailable);
  await retry(page).focus();
  await page.keyboard.press("Enter");
  await recovered(page, r);
  await expect(title(page)).toBeFocused();
  await expect(writes(page)).toHaveCount(0);
  await expect(emptyQueue(page)).toBeVisible();
  await check();
});

test("release queue keeps repeated failures private until explicit recovery", async ({ page }) => {
  const q = json([assignment()]);
  const check = await open(page, ["offline", failure(500), json([])], [q, q, q]);
  await problem(page, offline);
  await retry(page).press("Space");
  await problem(page, unavailable);
  await retry(page).press("Space");
  await expect(writes(page)).toBeEnabled();
  await expect(title(page)).toBeFocused();
  await check();
});

test("release queue drops stale actions during an interrupted refresh", async ({ page }) => {
  const q = pending(),
    r = release(),
    h = json([r]);
  const check = await open(page, [h, h, h], [json([assignment()]), q.response, json([])]);
  await expect(writes(page)).toBeEnabled();
  await reload(page);
  await expect(page.getByText(/Loading release history/)).toBeVisible();
  await withheld(page);
  q.send("offline");
  await problem(page, offline);
  await retry(page).press("Enter");
  await recovered(page, r);
  await expect(emptyQueue(page)).toBeVisible();
  await check();
});

test("release queue gives permission guidance for either denied read", async ({ page }) => {
  const check = await open(page, [failure(403), json([release()])], [json([assignment()]), failure(403)]);
  await problem(page, denied);
  await retry(page).press("Enter");
  await problem(page, denied);
  await check();
});

test("release queue retains deliberate focus movement during retry", async ({ page }) => {
  const h = pending(),
    q = json([]),
    check = await open(page, [failure(503), h.response], [q, q]);
  await problem(page, unavailable);
  await retry(page).press("Space");
  const away = page.getByRole("button", { name: "Sign out" });
  await away.focus();
  h.send(json([]));
  await expect(emptyQueue(page)).toBeVisible();
  await expect(away).toBeFocused();
  await check();
});

test("release queue separates assignment outage from empty history", async ({ page }) => {
  const check = await open(page, [json([])], [failure(503)]);
  await problem(page, unavailable);
  await check();
});

async function rejectEach(page, items, source = false) {
  const responses = [...items, json([])],
    other = responses.map(() => json(source ? [] : [assignment()]));
  const check = await open(page, ...(source ? [other, responses] : [responses, other]));
  for (const _ of items) {
    await problem(page, invalid);
    await retry(page).press("Enter");
  }
  await expect(emptyHistory(page)).toBeVisible();
  await check();
}

test("release queue rejects broken JSON and unexpected HTML privately", async ({ page }) => {
  await rejectEach(page, [
    { body: '{"detail":"' + privateText, contentType: "application/json" },
    { body: "<h1>" + privateText + "</h1>", contentType: "text/html" },
    { body: "[]", contentType: "text/html" },
    { status: 206, json: [] },
  ]);
});

test("release queue refuses incomplete or ambiguous release records", async ({ page }) => {
  const r = release();
  await rejectEach(
    page,
    [
      null,
      {},
      [null],
      [{ ...r, id: privateText }],
      [r, r],
      [r, { ...r, id: id() }],
      [{ ...r, attempt_id: null }],
      [{ ...r, assessment_result_id: 3 }],
      [{ ...r, result_version_id: "" }],
      [{ ...r, status: privateText }],
      [{ ...r, result: { result_version_id: id(), result_checksum: r.result_checksum } }],
      [{ ...r, effective_status: "REVOKED" }],
      [{ ...r, supersedes_release_id: id() }],
    ].map(json),
  );
});

test("release queue validates assignments and attempts before flattening", async ({ page }) => {
  const a = assignment(),
    t = a.attempts[0];
  await rejectEach(
    page,
    [
      null,
      {},
      [null],
      [a, a],
      [{ ...a, id: "bad" }],
      [{ ...a, attempts: null }],
      [{ ...a, attempts: [{ id: id() }] }],
      [{ ...a, attempts: [null] }],
      [{ ...a, attempts: [t, t] }],
      [{ ...a, attempts: [{ ...t, id: "bad" }] }],
      [{ ...a, candidate_name: { detail: privateText } }],
    ].map(json),
    true,
  );
});

test("release queue rejects unusable results and conflicting version ownership", async ({ page }) => {
  const a = assignment(),
    t = a.attempts[0];
  const row = (patch) => ({ ...a, attempts: [{ ...t, result: { ...t.result, ...patch } }] });
  await rejectEach(
    page,
    [
      [row({ id: null })],
      [row({ version_id: privateText })],
      [row({ status: privateText })],
      [row({ checksum: "" })],
      [a, assignment({ ...release(), result_version_id: t.result.version_id })],
    ].map(json),
    true,
  );
});

test("release queue withholds cross-source conflicts before enabling writes", async ({ page }) => {
  const r = release(),
    q = json([assignment(r, "RELEASED")]);
  const check = await open(
    page,
    [
      json([{ ...r, attempt_id: id() }]),
      json([{ ...r, candidate_user_id: id() }]),
      json([{ ...r, result_checksum: "d".repeat(64) }]),
    ],
    [q, q, q],
  );
  for (let i = 0; i < 3; i++) {
    if (i) await retry(page).press("Enter");
    await problem(page, invalid);
  }
  await check();
});

test("release queue limits history readers to their permitted endpoints", async ({ page }) => {
  const r = release(),
    check = await open(page, [json([r])], [], { permissions: ["result.read", "result.release"] });
  await recovered(page, r);
  await expect(page.getByText(/Assignment inspection is required/)).toBeVisible();
  await expect(emptyQueue(page)).toHaveCount(0);
  await expect(writes(page)).toHaveCount(0);
  await check();
});

test("release queue never grants release through inspection alone", async ({ page }) => {
  const check = await open(page, [json([])], [json([assignment()])], { permissions: readers });
  await expect(page.getByText("Your role cannot release results.")).toBeVisible();
  await expect(writes(page)).toHaveCount(0);
  await expect(emptyHistory(page)).toBeVisible();
  await check();
});

test("release queue requires result read before either request", async ({ page }) => {
  const check = await open(page, [], [], { permissions: ["exam_assignment.read", "result.release"] });
  await expect(page.getByRole("heading", { name: "Access restricted" })).toBeVisible();
  await withheld(page);
  await check();
});

test("release queue follows history detail by keyboard and returns", async ({ page }) => {
  const r = release(),
    h = json([r]),
    check = await open(page, [h, h], [], { permissions: ["result.read"], detail: r });
  await recovered(page, r);
  await link(page).press("Enter");
  await expect(page.getByRole("heading", { name: "Result release detail" })).toBeVisible();
  await page.goBack();
  await recovered(page, r);
  await check();
});

test("release queue pins successor and retains only a valid selection", async ({ page }) => {
  const { prior, current, source } = correction(),
    other = release(),
    h = json([other, prior]),
    q = json([source]);
  const check = await open(
    page,
    [h, h, json([current, { ...prior, status: "SUPERSEDED", effective_status: "SUPERSEDED" }])],
    [q, q, json([assignment(current, "RELEASED")])],
    {
      posts: [
        {
          version: current.result_version_id,
          previous: prior.id,
          response: json({ id: current.result_version_id, release_id: current.id, status: "RELEASED" }),
        },
      ],
    },
  );
  await expect(select(page).locator("option")).toHaveCount(2);
  await expect(writes(page)).toBeDisabled({ timeout: 2000 });
  await select(page).selectOption(prior.id);
  await reload(page);
  await expect(select(page)).toHaveValue(prior.id);
  await writes(page).press("Enter");
  await expect(emptyQueue(page)).toBeVisible();
  await expect(link(page)).toHaveCount(2);
  await expect(select(page)).toHaveCount(0);
  await check();
});

test("release queue drops a changed or revoked predecessor", async ({ page }) => {
  const { prior, source } = correction(),
    q = json([source]),
    replacement = { ...prior, id: id(), result_version_id: id() };
  const check = await open(
    page,
    [
      json([prior]),
      json([replacement]),
      json([{ ...replacement, status: "REVOKED", effective_status: "REVOKED" }]),
      json([prior]),
    ],
    [q, q, q, q],
  );
  await select(page).selectOption(prior.id);
  await reload(page);
  await expect(select(page)).toHaveValue("");
  await expect(writes(page)).toBeDisabled();
  await select(page).selectOption(replacement.id);
  await reload(page);
  await expect(link(page)).toBeVisible();
  await expect(select(page)).toHaveCount(0);
  await expect(writes(page)).toHaveCount(0);
  await reload(page);
  await expect(select(page)).toHaveValue("");
  await check();
});

test("release queue never reoffers a revoked version", async ({ page }) => {
  const r = { ...release(), status: "REVOKED", effective_status: "REVOKED" };
  const check = await open(page, [json([r])], [json([assignment(r, "RELEASED")])]);
  await recovered(page, r);
  await expect(emptyQueue(page)).toBeVisible();
  await expect(writes(page)).toHaveCount(0);
  await check();
});

test("release queue keeps operation identity on deliberate retry only", async ({ page }) => {
  const { prior, current, source } = correction(),
    q = json([source]),
    h = json([prior]),
    waiting = pending();
  const post = { version: current.result_version_id, previous: prior.id };
  const check = await open(page, [h, h], [q, q], {
    posts: [
      { ...post, response: waiting.response },
      { ...post, response: failure(403) },
    ],
  });
  await select(page).selectOption(prior.id);
  await writes(page).press("Space");
  await expect(writes(page)).toBeDisabled();
  await expect(select(page)).toBeDisabled({ timeout: 2000 });
  waiting.send(failure(503));
  await problem(page, /could not be confirmed/);
  await retry(page).press("Enter");
  await expect(select(page)).toHaveValue(prior.id);
  await writes(page).press("Enter");
  await problem(page, denied);
  const [first, second] = await check();
  expect(first === second).toBe(true);
});

test("release queue starts a new operation after a version replacement", async ({ page }) => {
  const r = release(),
    s = { ...r, result_version_id: id() },
    h = json([]);
  const check = await open(page, [h, h], [json([assignment(r)]), json([assignment(s)])], {
    posts: [r, s].map((x) => ({ version: x.result_version_id, response: failure(409) })),
  });
  await writes(page).press("Enter");
  await problem(page, /could not be confirmed/);
  await retry(page).press("Enter");
  await expect(page.getByText(s.result_version_id)).toBeVisible();
  await writes(page).press("Space");
  await problem(page, /could not be confirmed/);
  const [first, second] = await check();
  expect(first === second).toBe(false);
});

// Pause after transport checks so a late parsed response exercises the UI boundary.
async function lateRead(page, change, schools = ["first"]) {
  const r = release();
  await page.addInitScript(() => {
    const parse = Response.prototype.json;
    Response.prototype.json = async function () {
      const body = await parse.call(this);
      if (this.url.endsWith("/first/exam-assignments"))
        await new Promise((resolve) => (window.finishQueue = resolve));
      return body;
    };
  });
  const check = await open(
    page,
    schools.map((_, i) => (i ? failure(403) : json([r]))),
    schools.map(() => json([assignment()])),
    { schools },
  );
  await page.waitForFunction(() => !!window.finishQueue);
  await change();
  await page.evaluate(() => window.finishQueue());
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
  await expect(page.locator("body")).not.toContainText(r.candidate_user_id);
  await withheld(page);
  await check();
}
test("release queue ignores old institution reads after switching", async ({ page }) => {
  await lateRead(page, async () => {
    await page.getByRole("combobox", { name: "Organisation" }).selectOption("second");
    await expect(alert(page)).toBeVisible();
  }, ["first", "second"]);
  await problem(page, denied);
});

test("release queue ignores late reads after account changes", async ({ page }) => {
  await lateRead(page, async () => {
    await page.evaluate(() =>
      window.dispatchEvent(new StorageEvent("storage", { key: "prufai_session_event" })),
    );
    await expect(page.getByRole("heading", { name: "Sign in to the platform" })).toBeVisible();
  });
  await expect(alert(page)).toHaveText("The account changed in another tab. Please sign in again.");
});

test("release queue ignores late reads after signing out", async ({ page }) => {
  await lateRead(page, async () => {
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);
  });
});

test("release queue fits narrow view and simulated zoom during recovery", async ({ page }) => {
  const { prior, source } = correction(),
    q = json([source]);
  const check = await open(page, [failure(500), json([prior])], [q, q]);
  async function fits(elements) {
    for (const [width, zoom] of [
      [1280, 1],
      [320, 1],
      [640, 2],
    ]) {
      await page.setViewportSize({ width, height: 900 });
      await page.locator("html").evaluate((h, z) => (h.style.zoom = String(z)), zoom);
      for (const node of elements)
        expect(
          await node.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            return el.scrollWidth <= el.clientWidth + 1 && rect.left >= 0 && rect.right <= innerWidth + 1;
          }),
        ).toBe(true);
    }
  }

  await problem(page, unavailable);
  await fits([alert(page), retry(page)]);
  await retry(page).press("Enter");
  await recovered(page, prior);
  await fits([
    title(page),
    select(page),
    writes(page),
    link(page).locator(".."),
    page.getByRole("list", { name: "Result release queue" }),
  ]);
  await check();
});

test("release queue refuses a missing recorded version on refresh", async ({ page }) => {
  const r = release(),
    q = json([assignment(r, "RELEASED")]);
  const check = await open(page, [json([r]), json([])], [q, q]);
  await recovered(page, r);
  await reload(page);
  await problem(page, invalid);
  await check();
});

test("release queue cannot act without candidate identity", async ({ page }) => {
  const a = assignment();
  delete a.candidate_user_id;
  const check = await open(page, [json([])], [json([a])]);
  await problem(page, invalid);
  await check();
});

test("release queue rejects an inconsistent recording acknowledgement", async ({ page }) => {
  const r = release();
  const check = await open(page, [json([])], [json([assignment(r)])], {
    posts: [
      { version: r.result_version_id, response: json({ id: id(), release_id: id(), status: "RELEASED" }) },
    ],
  });
  await writes(page).press("Enter");
  await problem(page, /could not be confirmed/);
  await check();
});
