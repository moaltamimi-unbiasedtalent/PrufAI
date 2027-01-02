const { test, expect } = require("@playwright/test");

const id = () => crypto.randomUUID();
const privateText = "PROBEONLY-" + id();
const all = ["appeal.read", "appeal.adjudicate", "result.read", "question_bank.read"];
const json = (json) => ({ json });
const failure = (status) => ({ status, json: { detail: privateText } });
const main = (page) => page.locator("main");
const heading = (page) => page.getByRole("heading", { name: "Appeal workspace", exact: true });
const refresh = (page) => page.getByRole("button", { name: "Refresh appeal", exact: true });
const retry = (page) => page.getByRole("button", { name: "Retry challenged evidence" });
const evidenceHeading = (page) =>
  page.getByRole("heading", { name: "Challenged objective response and score" });
const start = (page) => page.getByRole("button", { name: "Start review" });
const reject = (page) => page.getByRole("button", { name: "Reject reviewed appeal" });
const item = (page) => page.getByRole("heading", { name: "Original objective item 1", exact: true });
const queue = "/institution/appeals";
const offline = /connection was interrupted/i;
const denied = /permission.*institution administrator/i;
const unavailable = /temporarily unavailable.*support/i;
const invalid = /could not be verified/i;
const soon = { timeout: 3000 };

function appeal(fields = {}) {
  return {
    id: id(),
    result_id: id(),
    category: "SCORING",
    status: "UNDER_REVIEW",
    challenged_result_version_id: id(),
    challenged_result_checksum: "a".repeat(64),
    current_version_number: 2,
    current_checksum: "b".repeat(64),
    grounds: "Authorized synthetic grounds",
    evidence_bundle_checksum: "c".repeat(64),
    ...fields,
  };
}
function evidence(a, fields = {}) {
  return {
    appeal_id: a.id,
    result_id: a.result_id,
    result_version_id: a.challenged_result_version_id,
    result_checksum: a.challenged_result_checksum,
    scoring_run_id: id(),
    scoring_run_checksum: "d".repeat(64),
    standard_pack_version_id: id(),
    exam_version_id: id(),
    pinned_evidence_bundle_checksum: a.evidence_bundle_checksum,
    evidence_bundle_checksum: a.evidence_bundle_checksum,
    matches_pinned_bundle: true,
    total_items: 1,
    supported_items: 1,
    unsupported_items: 0,
    limit: 50,
    truncated: false,
    items: [
      {
        binding_id: id(),
        item_version_id: id(),
        item_checksum: "e".repeat(64),
        response_id: id(),
        response_revision_id: id(),
        response_revision_number: 1,
        response_checksum: "f".repeat(64),
        prompt: "Synthetic objective prompt",
        options: [{ option_id: "one", display_text: "First option" }],
        response: { option_id: "one" },
        correct_option_ids: ["one"],
        scoring_policy: "OBJECTIVE_KEYED",
        awarded_points: "1.0000",
        maximum_points: "1.0000",
        status: "SCORED",
        content_truncated: false,
      },
    ],
    ...fields,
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
}
async function open(
  page,
  a,
  {
    permissions = ["appeal.read"],
    schools = ["first"],
    details = [json(a)],
    bundles = [],
    list = [],
    ids = [a.id],
    writes = [],
  } = {},
) {
  const user = id(),
    requests = [],
    sent = [];
  let unexpected = 0,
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
    if (schools.includes(org)) {
      if (req.method() === "GET") {
        for (const [kind, responses] of Object.entries({ detail: details, evidence: bundles, list })) {
          const index = requests.filter((r) => r.kind === kind).length;
          const ref = ids[index] ?? a.id;
          const expected =
            kind === "list" ? base : base + "/" + ref + (kind === "evidence" ? "/evidence" : "");
          if (path !== expected || index >= responses.length) continue;
          requests.push({ kind, org });
          const result = await responses[index];
          return result === "offline" ? route.abort("failed") : route.fulfill(result);
        }
      }
      const write = writes[sent.length];
      if (write && req.method() === "POST" && path === base + "/" + a.id + "/" + write.action) {
        sent.push(req.postData() ? req.postDataJSON() : null);
        return route.fulfill(await write.reply);
      }
    }
    unexpected++;
    return route.abort();
  });
  await page.goto(queue + "/" + a.id);
  return {
    sent,
    async check() {
      for (const [kind, replies] of Object.entries({ detail: details, evidence: bundles, list })) {
        expect(requests.filter((r) => r.kind === kind).map((r) => r.org)).toEqual(
          replies.map((_, i) => schools[i] ?? "first"),
        );
      }
      expect({ writes: sent.length, unexpected, faults }).toEqual({
        writes: writes.length,
        unexpected: 0,
        faults: 0,
      });
      await safe(page);
    },
  };
}
async function noDecision(page) {
  await expect(reject(page)).toHaveCount(0);
  await expect(item(page)).toHaveCount(0);
  await safe(page);
}
async function hidden(page) {
  await expect(page.getByRole("heading", { name: "Pinned result evidence" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Candidate grounds" })).toHaveCount(0);
  await expect(start(page)).toHaveCount(0);
  await noDecision(page);
}
async function problem(page, message, control = refresh) {
  const alert = main(page)
    .getByRole("alert")
    .filter({ has: control(page) });
  await expect(alert).toBeVisible(soon);
  await safe(page);
  await expect(alert).toContainText(message, soon);
  await expect(control(page)).toBeEnabled();
  if (control === refresh) await hidden(page);
  else await noDecision(page);
}
async function loaded(page, a) {
  const region = page.getByRole("region", { name: "Pinned result evidence" });
  await expect(region).toBeVisible();
  for (const ref of [a.id, a.challenged_result_version_id, a.challenged_result_checksum])
    await expect(region.getByText(ref, { exact: true })).toBeVisible();
  await expect(page.getByText(a.grounds, { exact: true })).toBeVisible();
  await safe(page);
}
async function challenge(page) {
  await expect(item(page)).toBeVisible();
  await expect(page.getByText("Synthetic objective prompt")).toBeVisible();
  await expect(page.getByText(/Submitted selection:.*First option/)).toBeVisible();
  await expect(reject(page)).toBeVisible();
  await expect(retry(page)).toHaveCount(0);
  await safe(page);
}
async function rejectDetails(page, a, cases) {
  const { check } = await open(page, a, { details: [...cases, json(a)] });
  for (const _ of cases) {
    await problem(page, invalid);
    await refresh(page).press("Enter");
  }
  await loaded(page, a);
  await check();
}
async function rejectBundles(page, a, cases) {
  const { check } = await open(page, a, { permissions: all, bundles: [...cases, json(evidence(a))] });
  for (const _ of cases) {
    await problem(page, invalid, retry);
    await loaded(page, a);
    await retry(page).press("Enter");
  }
  await challenge(page);
  await check();
}
function badResponses(good) {
  return [
    { body: '{"detail":"' + privateText, contentType: "application/json" },
    { body: "<p>" + privateText + "</p>", contentType: "text/html" },
    { body: JSON.stringify(good), contentType: "text/plain" },
    { status: 204 },
    { status: 206, json: good },
    { headers: { "content-range": "items 0-0/2" }, json: good },
    ...[null, [], {}, false].map(json),
  ];
}

test("appeal workspace separates waiting from an authorized historical record", async ({ page }) => {
  const a = appeal(),
    p = pending(),
    { check } = await open(page, a, { details: [p.response] });
  await expect(page.getByText("Loading appeal…")).toBeVisible();
  await hidden(page);
  p.send(json(a));
  await loaded(page, a);
  await expect(page.getByText(/permissions are required to inspect/)).toBeVisible();
  await noDecision(page);
  await check();
});
test("appeal workspace keeps a private outage out of both error surfaces", async ({ page }) => {
  const a = appeal(),
    { check } = await open(page, a, { details: [failure(503), json(a)] });
  await problem(page, unavailable);
  await refresh(page).focus();
  await expect(refresh(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await loaded(page, a);
  await expect(heading(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: /Appeals queue/ })).toBeFocused();
  await check();
});
test("appeal workspace supports deliberate retries after repeated failures", async ({ page }) => {
  const a = appeal(),
    { check } = await open(page, a, { details: ["offline", failure(500), failure(503), json(a)] });
  for (const message of [offline, unavailable, unavailable]) {
    await problem(page, message);
    await refresh(page).press("Space");
  }
  await loaded(page, a);
  await expect(heading(page)).toBeFocused();
  await check();
});
test("appeal workspace distinguishes refused and missing details", async ({ page }) => {
  const a = appeal(),
    { check } = await open(page, a, { details: [failure(403), failure(404), failure(409)] });
  for (const message of [denied, /not available.*appeals queue/i]) {
    await problem(page, message);
    await refresh(page).press("Enter");
  }
  await problem(page, /changed.*refresh/i);
  await check();
});
test("appeal workspace withholds stale detail during manual refresh", async ({ page }) => {
  const a = appeal(),
    p = pending();
  const { check } = await open(page, a, {
    permissions: all,
    details: [json(a), p.response],
    bundles: [json(evidence(a))],
  });
  await challenge(page);
  await expect(refresh(page)).toBeEnabled(soon);
  await refresh(page).press("Enter");
  await expect(page.getByText("Loading appeal…")).toBeVisible();
  await hidden(page);
  p.send("offline");
  await problem(page, offline);
  await check();
});
test("appeal workspace preserves deliberate focus movement during retry", async ({ page }) => {
  const a = appeal(),
    p = pending(),
    { check } = await open(page, a, { details: [failure(503), p.response] });
  await problem(page, unavailable);
  await refresh(page).press("Enter");
  await expect(page.getByText("Loading appeal…")).toBeVisible();
  const away = page.getByRole("button", { name: "Sign out" });
  await away.focus();
  p.send(json(a));
  await loaded(page, a);
  await expect(away).toBeFocused();
  await check();
});
test("appeal workspace refuses malformed media and partial responses", async ({ page }) => {
  const a = appeal();
  await rejectDetails(page, a, badResponses(a));
});
test("appeal workspace checks requested appeal and result identities", async ({ page }) => {
  const a = appeal();
  await rejectDetails(
    page,
    a,
    [
      { id: undefined },
      { id: id() },
      { id: privateText },
      { result_id: "bad" },
      { challenged_result_version_id: null },
      { challenged_result_version_id: "bad" },
      { challenged_result_checksum: privateText },
      { current_version_number: 0 },
      { current_checksum: null },
      { evidence_bundle_checksum: "short" },
    ].map((patch) => json({ ...a, ...patch })),
  );
});
test("appeal workspace refuses unusable decision and correction shapes", async ({ page }) => {
  const a = appeal();
  await rejectDetails(
    page,
    a,
    [
      { grounds: {} },
      { decision: privateText },
      { decision_reason: [] },
      { status: "unknown" },
      { correction: {} },
      { correction: { id: id(), type: "OBJECTIVE_RESCORING", status: privateText } },
    ].map((patch) => json({ ...a, ...patch })),
  );
});
test("appeal workspace rejects changed challenge pins and stale versions", async ({ page }) => {
  const a = appeal(),
    bad = [
      { result_id: id() },
      { challenged_result_version_id: id() },
      { challenged_result_checksum: "f".repeat(64) },
      { current_version_number: 1 },
      { current_checksum: "d".repeat(64) },
    ];
  const { check } = await open(page, a, {
    details: [json(a), ...bad.map((patch) => json({ ...a, ...patch })), json(a)],
  });
  await loaded(page, a);
  await expect(refresh(page)).toBeEnabled(soon);
  for (const _ of bad) {
    await refresh(page).press("Enter");
    await problem(page, invalid);
  }
  await refresh(page).press("Enter");
  await loaded(page, a);
  await check();
});
test("appeal workspace preserves withdrawn and completed history", async ({ page }) => {
  const a = appeal({ status: "WITHDRAWN" });
  const { check } = await open(page, a);
  await loaded(page, a);
  await expect(page.getByText("WITHDRAWN", { exact: true })).toBeVisible();
  await expect(start(page)).toHaveCount(0);
  await check();
});
test("appeal workspace retains historical decisions and correction references", async ({ page }) => {
  const a = appeal({
    status: "ADJUDICATED_UPHELD",
    decision: "UPHOLD",
    decision_reason: "Reviewed synthetic example",
    correction: {
      id: id(),
      type: "OBJECTIVE_RESCORING",
      status: "RESCORED",
      new_result_version_id: id(),
      new_scoring_run_id: id(),
    },
  });
  const { check } = await open(page, a);
  await loaded(page, a);
  await expect(page.getByText(/Reviewed synthetic example/)).toBeVisible();
  await expect(main(page)).toContainText(a.correction.new_result_version_id);
  await expect(start(page)).toHaveCount(0);
  await check();
});
test("appeal workspace never reads a detail without appeal permission", async ({ page }) => {
  const a = appeal(),
    { check } = await open(page, a, { permissions: all.slice(1), details: [] });
  await expect(page.getByRole("heading", { name: "Access restricted" })).toBeVisible();
  await hidden(page);
  await check();
});
test("appeal workspace checks all private evidence permissions", async ({ page }) => {
  for (const missing of all.slice(1)) {
    const a = appeal(),
      { check } = await open(page, a, { permissions: all.filter((p) => p !== missing) });
    await loaded(page, a);
    await expect(page.getByText(/permissions are required to inspect/)).toBeVisible();
    await noDecision(page);
    await check();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("appeal workspace loads exact authorized evidence without writes", async ({ page }) => {
  const a = appeal(),
    e = evidence(a),
    { check } = await open(page, a, { permissions: all, bundles: [json(e)] });
  await loaded(page, a);
  await challenge(page);
  await expect(reject(page)).toBeDisabled();
  await expect(page.getByText(e.scoring_run_id, { exact: true })).toBeVisible();
  await check();
});
test("appeal workspace recovers evidence separately with keyboard focus", async ({ page }) => {
  const a = appeal(),
    { check } = await open(page, a, {
      permissions: all,
      bundles: ["offline", failure(503), json(evidence(a))],
    });
  await loaded(page, a);
  await problem(page, offline, retry);
  await retry(page).press("Space");
  await problem(page, unavailable, retry);
  await retry(page).press("Enter");
  await challenge(page);
  await expect(evidenceHeading(page)).toBeFocused();
  await check();
});
test("appeal workspace keeps evidence refusal and conflict private", async ({ page }) => {
  const a = appeal(),
    { check } = await open(page, a, {
      permissions: all,
      bundles: [failure(403), failure(409), failure(500)],
    });
  await problem(page, denied, retry);
  await retry(page).press("Enter");
  await problem(page, /changed.*refresh/i, retry);
  await retry(page).press("Space");
  await problem(page, unavailable, retry);
  await check();
});
test("appeal workspace refuses incomplete evidence responses", async ({ page }) => {
  const a = appeal();
  await rejectBundles(page, a, badResponses(evidence(a)));
});
test("appeal workspace withholds mismatched result and bundle evidence", async ({ page }) => {
  const a = appeal(),
    e = evidence(a);
  e.items[0].prompt = privateText;
  await rejectBundles(
    page,
    a,
    [
      { appeal_id: id() },
      { result_id: id() },
      { result_version_id: id() },
      { result_checksum: "e".repeat(64) },
      { matches_pinned_bundle: false },
      { pinned_evidence_bundle_checksum: null },
      { evidence_bundle_checksum: "d".repeat(64) },
      { scoring_run_id: "invalid" },
      { exam_version_id: null },
      { standard_pack_version_id: null },
      { scoring_run_checksum: privateText },
    ].map((patch) => json({ ...e, ...patch })),
  );
});
test("appeal workspace refuses invalid counts and malformed item bindings", async ({ page }) => {
  const a = appeal(),
    e = evidence(a),
    r = e.items[0];
  const broken = [
    { items: null },
    { items: [null] },
    { items: [] },
    { unsupported_items: -1 },
    { total_items: 2 },
    { limit: 0 },
    { truncated: true },
    { items: [r, r], supported_items: 2, total_items: 2 },
    ...[
      { binding_id: null },
      { item_version_id: privateText },
      { item_checksum: null },
      { response_revision_id: null },
      { response_revision_number: 0 },
      { response_checksum: "bad" },
      { response: { option_ids: "one" } },
      { options: [null] },
      { correct_option_ids: {} },
      { content_truncated: 1 },
      { prompt: {} },
      { maximum_points: [] },
    ].map((change) => ({ items: [{ ...r, ...change }] })),
  ];
  await rejectBundles(
    page,
    a,
    broken.map((patch) => json({ ...e, ...patch })),
  );
});
test("appeal workspace shows supported partial evidence without adjudication", async ({ page }) => {
  const a = appeal(),
    e = evidence(a, { total_items: 2, unsupported_items: 1 });
  const { check } = await open(page, a, { permissions: all, bundles: [json(e)] });
  await expect(item(page)).toBeVisible();
  await expect(page.getByText(/Unsupported subjective or unavailable evidence items/)).toBeVisible();
  await expect(reject(page)).toHaveCount(0);
  await check();
});
test("appeal workspace preserves unanswered and truncated item boundaries", async ({ page }) => {
  const a = appeal(),
    e = evidence(a);
  Object.assign(e.items[0], {
    response_id: null,
    response_revision_id: null,
    response_revision_number: null,
    response_checksum: null,
    response: {},
    status: "UNANSWERED",
    content_truncated: true,
  });
  const { check } = await open(page, a, { permissions: all, bundles: [json(e)] });
  await expect(item(page)).toBeVisible();
  await expect(page.getByText(/No submitted selection/)).toBeVisible();
  await expect(reject(page)).toHaveCount(0);
  await check();
});
test("appeal workspace accepts only a deliberate review transition", async ({ page }) => {
  const a = appeal({ status: "SUBMITTED", current_version_number: 1 }),
    p = pending();
  const b = { ...a, status: "UNDER_REVIEW" };
  const { check, sent } = await open(page, a, {
    permissions: all.slice(0, 2),
    details: [json(a), json(b)],
    writes: [{ action: "review", reply: p.response }],
  });
  await loaded(page, a);
  expect(sent.length).toBe(0);
  await start(page).press("Enter");
  await expect(start(page)).toBeDisabled();
  p.send(json({ id: a.id, status: b.status }));
  await expect(page.getByText("UNDER_REVIEW", { exact: true })).toBeVisible();
  await expect(start(page)).toHaveCount(0);
  await noDecision(page);
  await check();
});
test("appeal workspace preserves explicit rejection identity on retry", async ({ page }) => {
  const a = appeal(),
    e = evidence(a);
  const reason = "Checked the original synthetic evidence";
  const decided = {
    ...a,
    status: "ADJUDICATED_REJECTED",
    decision: "REJECT",
    decision_reason: reason,
    current_version_number: 3,
    current_checksum: "f".repeat(64),
  };
  const { check, sent } = await open(page, a, {
    permissions: all,
    details: [json(a), json(decided)],
    bundles: [json(e), json(e)],
    writes: [
      { action: "adjudicate", reply: failure(503) },
      { action: "adjudicate", reply: json({ id: a.id, status: decided.status }) },
    ],
  });
  await challenge(page);
  expect(sent.length).toBe(0);
  await page.getByLabel("Decision reason").fill(" " + reason + " ");
  await reject(page).press("Enter");
  await expect(main(page).getByRole("alert")).toBeVisible();
  await safe(page);
  expect(sent.length).toBe(1);
  await reject(page).press("Space");
  await expect(page.getByRole("heading", { name: "Recorded human decision" })).toBeVisible();
  await expect(item(page)).toBeVisible();
  await expect(reject(page)).toHaveCount(0);
  expect(sent[0].operation_id).toBeTruthy();
  expect(sent[0]).toEqual(sent[1]);
  expect(sent[0]).toMatchObject({
    reason,
    decision: "REJECT",
    appeal_version_number: a.current_version_number,
    appeal_checksum: a.current_checksum,
    evidence_bundle_checksum: a.evidence_bundle_checksum,
  });
  await check();
});

// Resolve JSON parsing after the original account, route or organisation has gone away.
async function hold(page, a, part) {
  await page.addInitScript(
    (suffix) => {
      const parse = Response.prototype.json;
      Response.prototype.json = async function () {
        const data = await parse.call(this);
        if (this.url.endsWith(suffix))
          await new Promise((resolve) => {
            window.finishRead = resolve;
          });
        return data;
      };
    },
    "/first/appeals/" + a.id + (part === "bundle" ? "/evidence" : ""),
  );
}
async function finish(page) {
  await page.evaluate(() => window.finishRead());
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
  await safe(page);
}
test("appeal workspace ignores a delayed detail after organisation change", async ({ page }) => {
  const a = appeal({ grounds: privateText });
  await hold(page, a, "detail");
  const { check } = await open(page, a, { schools: ["first", "second"], details: [json(a), failure(403)] });
  await page.waitForFunction(() => !!window.finishRead);
  await page.getByRole("combobox", { name: "Organisation" }).selectOption("second");
  await expect(refresh(page)).toBeVisible();
  await finish(page);
  await problem(page, denied);
  await check();
});
test("appeal workspace ignores old evidence after account change", async ({ page }) => {
  const a = appeal(),
    e = evidence(a);
  e.items[0].prompt = privateText;
  await hold(page, a, "bundle");
  const { check } = await open(page, a, { permissions: all, bundles: [json(e)] });
  await page.waitForFunction(() => !!window.finishRead);
  await page.evaluate(() =>
    window.dispatchEvent(new StorageEvent("storage", { key: "prufai_session_event" })),
  );
  await expect(page.getByRole("heading", { name: "Sign in to the platform" })).toBeVisible();
  await finish(page);
  await hidden(page);
  await check();
});
test("appeal workspace ignores a pending detail after sign out", async ({ page }) => {
  const a = appeal({ grounds: privateText });
  await hold(page, a, "detail");
  const { check } = await open(page, a);
  await page.waitForFunction(() => !!window.finishRead);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await finish(page);
  await hidden(page);
  await check();
});
test("appeal workspace cancels old evidence when opening another appeal", async ({ page }) => {
  const a = appeal(),
    b = appeal({ grounds: "Second case" }),
    e = evidence(a);
  e.items[0].prompt = privateText;
  await hold(page, a, "bundle");
  const { check } = await open(page, a, {
    permissions: all,
    ids: [a.id, b.id],
    details: [json(a), json(b)],
    bundles: [json(e), json(evidence(b))],
    list: [json([a, b])],
  });
  await page.waitForFunction(() => !!window.finishRead);
  await page.getByRole("link", { name: /Appeals queue/ }).press("Enter");
  await page.getByRole("link", { name: b.id }).press("Enter");
  await loaded(page, b);
  await challenge(page);
  await finish(page);
  await expect(main(page)).not.toContainText(a.id);
  await loaded(page, b);
  await check();
});
test("appeal workspace returns to the queue with native Back", async ({ page }) => {
  const a = appeal(),
    b = appeal({ status: "CLOSED" });
  const { check } = await open(page, a, {
    ids: [a.id, b.id],
    details: [json(a), json(b)],
    list: [json([a, b]), json([a, b])],
  });
  await loaded(page, a);
  await page.getByRole("link", { name: /Appeals queue/ }).press("Enter");
  await page.getByRole("link", { name: b.id }).press("Enter");
  await loaded(page, b);
  await page.goBack();
  await expect(page.getByRole("link", { name: a.id })).toBeVisible();
  await expect(page.getByRole("link", { name: b.id })).toBeVisible();
  await check();
});
test("appeal workspace ignores superseded evidence during a new detail read", async ({ page }) => {
  const a = appeal(),
    p = pending(),
    e = evidence(a);
  e.items[0].prompt = privateText;
  await hold(page, a, "bundle");
  const { check } = await open(page, a, {
    permissions: all,
    details: [json(a), p.response],
    bundles: [json(e)],
  });
  await page.waitForFunction(() => !!window.finishRead);
  await expect(page.getByText("Loading original objective response and score evidence…")).toBeVisible();
  await expect(refresh(page)).toBeEnabled(soon);
  await refresh(page).press("Enter");
  await expect(page.getByText("Loading appeal…")).toBeVisible();
  await finish(page);
  p.send(failure(403));
  await problem(page, denied);
  await check();
});
async function display(page, width, zoom) {
  await page.setViewportSize({ width, height: 900 });
  const a = appeal(),
    e = evidence(a);
  const { check } = await open(page, a, {
    permissions: all,
    details: [failure(503), json(a)],
    bundles: [json(e)],
  });
  await page.locator("html").evaluate((el, z) => {
    el.style.zoom = String(z);
  }, zoom);
  await problem(page, unavailable);
  await refresh(page).press("Space");
  await challenge(page);
  await expect(heading(page)).toBeFocused();
  const region = page.getByRole("region", { name: "Pinned result evidence" });
  for (const ref of [a.id, a.challenged_result_version_id, a.challenged_result_checksum]) {
    const exact = region.getByText(ref, { exact: true });
    const ok = await exact.evaluate((el, text) => {
      const selection = getSelection(),
        range = document.createRange();
      selection.removeAllRanges();
      range.selectNodeContents(el);
      selection.addRange(range);
      const fits =
        selection.toString() === text &&
        getComputedStyle(el).userSelect !== "none" &&
        [...range.getClientRects()].every((r) => r.left >= 0 && r.right <= innerWidth + 1);
      selection.removeAllRanges();
      return fits;
    }, ref);
    expect(ok).toBe(true);
  }
  for (const control of [main(page), page.getByLabel("Decision reason"), reject(page)]) {
    expect(
      await control.evaluate(
        (el) => el.getBoundingClientRect().right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1,
      ),
    ).toBe(true);
  }
  await check();
}
test("appeal workspace preserves exact selectable desktop evidence", async ({ page }) => {
  await display(page, 1280, 1);
});
test("appeal workspace fits narrow evidence and controls", async ({ page }) => {
  await display(page, 320, 1);
});
test("appeal workspace supports simulated double zoom recovery", async ({ page }) => {
  await display(page, 640, 2);
});
