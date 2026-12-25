const { execFileSync } = require("node:child_process");
const {
  watchReplay,
  confirmReplay,
  readReplayRequest,
  readReplayResponse,
  replayEqual,
} = require("./lid-replay-diagnostics.cjs");
const { checkTitleControls } = require("./candidate-title-controls.cjs");
const { watchCandidateTitle } = require("./candidate-title.cjs");
const { randomUUID } = require("node:crypto");
const { candidateMutationHeaders } = require("./writer-fixture.cjs");
const { test, expect } = require("@playwright/test");
const { actor, clickResponse, headers } = require("./evaluation-fixture.cjs");
const {
  apiResponse,
  login,
  logout,
  restartOwnedApi,
  enterPracticeGroup,
} = require("./support.cjs");

test.use({ trace: "off", screenshot: "off", video: "off" });
test.beforeAll(enterPracticeGroup);

// Audit output is deliberately minimized: never retain axe HTML, selectors,
// accessible names, answer text, URLs, credentials or private identifiers.
async function accessibilitySnapshot(page) {
  await page.addScriptTag({ path: require.resolve("axe-core/axe.min.js") });
  return page.evaluate(async () => {
    const result = await window.axe.run(document, {
      runOnly: {
        type: "tag",
        values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
      },
    });
    const ids = [...document.querySelectorAll("[id]")].map((node) => node.id);
    const references = [
      ...document.querySelectorAll("[aria-labelledby], [aria-describedby]"),
    ].flatMap((node) =>
      ["aria-labelledby", "aria-describedby"].flatMap((name) =>
        (node.getAttribute(name) || "").split(/\s+/).filter(Boolean),
      ),
    );
    return {
      violations: result.violations.map(({ id, impact, nodes }) => ({
        rule: id,
        impact,
        count: nodes.length,
      })),
      incomplete: result.incomplete.map(({ id, nodes }) => ({
        rule: id,
        count: nodes.length,
      })),
      duplicateIds: ids.length - new Set(ids).size,
      unresolvedReferences: references.filter(
        (id) => ids.filter((value) => value === id).length !== 1,
      ).length,
    };
  });
}

function recordControl(description) {
  test.info().annotations.push({ type: "prufai-control", description });
}

async function auditPracticeState(page, state) {
  await test.step(`E05B accessibility: ${state}`, async () => {
    const result = await accessibilitySnapshot(page);
    expect(result.violations, "Accessibility rule failures (redacted)").toEqual(
      [],
    );
    expect(
      result.incomplete.filter((item) => item.rule === "aria-prohibited-attr"),
      "Unsupported ARIA attributes require a supported semantic role",
    ).toEqual([]);
    expect(result.duplicateIds, "Duplicate DOM ID count").toBe(0);
    expect(
      result.unresolvedReferences,
      "Missing or ambiguous ARIA references",
    ).toBe(0);
    // Incomplete checks require human review; they are not reported as passes.
    const manual = !result.incomplete.length
      ? "none"
      : result.incomplete.every((item) => item.rule === "color-contrast")
        ? "color-contrast"
        : "review-required";
    test.info().annotations.push({
      type: "prufai-audit",
      description: state + " " + manual,
    });
  });
}

const standards = "/api/v1/platform/standards";
const lid = `${standards}/lid`;
const packs = "/api/v1/platform/standard-pack-versions";
const candidate = "/api/v1/candidate";
const platformEmail = "platform.admin@demo.prufai.local";
const adminEmail = "admin@demo.prufai.local";
const candidateEmail = "candidate@demo.prufai.local";
const title = "Leben in Deutschland — Practice";
const interactive = "bamf-lid-interactive";

async function openLid(page, email) {
  const identity = await login(page, email);
  await page
    .getByRole("link", { name: "Standards & packs", exact: true })
    .click();
  const sources = apiResponse(page, `${lid}/sources`);
  await page
    .getByRole("link", { name: "Leben in Deutschland blueprint", exact: true })
    .click();
  await expect(
    page.getByRole("heading", {
      name: "Leben in Deutschland blueprint",
      exact: true,
    }),
  ).toBeVisible();
  const response = await sources;
  expect(response.status()).toBe(200);
  return { identity, sources: await response.json() };
}

async function privateRequest(page, method, path, options) {
  try {
    const { writerContext = true, ...requestOptions } = options ?? {};
    const writerHeaders = writerContext
      ? await candidateMutationHeaders(
          page,
          method,
          path,
          requestOptions.headers,
        )
      : {};
    return await page.request.fetch(path, {
      ...requestOptions,
      headers: { ...requestOptions.headers, ...writerHeaders },
      method,
      failOnStatusCode: false,
      maxRedirects: 0,
      timeout: 10000,
    });
  } catch {
    throw new Error("The LiD API probe did not return an HTTP status.");
  }
}

async function callUpstream(route) {
  try {
    return await route.fetch({ timeout: 6000, maxRedirects: 0 });
  } catch {
    await route.abort("failed");
    throw new Error("The intercepted LiD write did not reach the test server.");
  }
}

function scoped(identity, orgId) {
  return { ...headers(identity), "X-PrufAI-Organisation-ID": orgId };
}

function demoOrganisation(identity) {
  const membership = identity.profile.memberships.find(
    (item) => item.organisation_slug === "prufai-demo-academy-v2",
  );
  expect(membership?.organisation_id).toBeTruthy();
  return membership.organisation_id;
}

function expectSplit(preview) {
  expect(preview).toMatchObject({
    official_outcome: "UNDETERMINED",
    administrative_recognition: "NOT_ESTABLISHED",
  });
  expect(preview.contexts).toHaveLength(2);
  expect(preview.contexts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        purpose: "ORIENTATION_COURSE_CONTEXT",
        threshold: 15,
        numerical_outcome: "THRESHOLD_MET",
      }),
      expect.objectContaining({
        purpose: "NATURALIZATION_KNOWLEDGE_CONTEXT",
        threshold: 17,
        numerical_outcome: "BELOW_THRESHOLD",
      }),
    ]),
  );
  for (const context of preview.contexts) {
    expect(context.rule_version_id).toBeTruthy();
    expect(context.rule_checksum).toMatch(/^[a-f0-9]{64}$/);
    expect(context.legal_effective_from).toBeTruthy();
    expect(context.citations.length).toBeGreaterThan(0);
    expect(
      context.citations.every(
        (citation) =>
          citation.source_version_id &&
          /^[a-f0-9]{64}$/.test(citation.source_metadata_checksum),
      ),
    ).toBe(true);
  }
}

test("LiD Standards, institution and candidate run the real Berlin practice journey with separate thresholds", async ({
  page,
}) => {
  let draft;
  let fixture;
  let orgId;
  let assignmentId;
  let attemptId;
  let scoringRun;
  let resultVersion;
  let releaseId;

  await test.step("record exact bibliographic sources and independent rights decisions", async () => {
    const { identity: author, sources } = await openLid(page, platformEmail);
    expect(sources.map((source) => source.key).sort()).toEqual([
      "bamf-lid-catalogue",
      interactive,
      "einbtestv-2024-211",
      "inttestv-2026-306",
      "intv-2026-218",
    ]);
    await page
      .getByRole("combobox", { name: "LiD source", exact: true })
      .selectOption(interactive);
    const metadata = page.getByRole("article", { name: "LiD source metadata" });
    await expect(
      metadata.getByRole("link", { name: "Official source" }),
    ).toHaveAttribute("href", /^https:\/\/oet\.bamf\.de\//);
    const selected = sources.find((source) => source.key === interactive);
    if (!selected.registered) {
      const created = await clickResponse(
        page,
        "Register LiD source metadata",
        `${lid}/sources/${interactive}/register`,
        "POST",
        200,
      );
      selected.registered = created.registered;
    }
    for (const source of sources.filter((row) => !row.registered)) {
      const response = await privateRequest(
        page,
        "POST",
        `${lid}/sources/${source.key}/register`,
        {
          headers: headers(author),
        },
      );
      expect(response.status(), source.key).toBe(200);
      source.registered = (await response.json()).registered;
    }
    await logout(page);

    const reviewer = await login(page, actor("reviewer"));
    expect(reviewer.profile.id).not.toBe(author.profile.id);
    for (const source of sources.filter((row) => !row.registered.reviewed)) {
      const response = await privateRequest(
        page,
        "POST",
        `${standards}/versions/${source.registered.id}/rights-review`,
        {
          headers: headers(reviewer),
          data: {
            expected_metadata_checksum: source.registered.metadata_checksum,
            decision: "METADATA_ONLY",
            rights_holder: source.rights_holder,
            licence_type: "REFERENCE_ONLY",
            basis_reference: "s3:official-source-metadata-only",
            retention_policy: "s3:source-catalogue-retention",
          },
        },
      );
      expect(response.status(), source.key).toBe(200);
      expect(await response.json()).toMatchObject({
        legal_review_status: "APPROVED",
        usage_rights: "BIBLIOGRAPHIC_REFERENCE_ONLY",
        ingestion_allowed: false,
        redistribution_allowed: false,
      });
    }
    await logout(page);
  });

  await test.step("inspect persisted LiD claims, state mapping and numerical previews; deny draft publication", async () => {
    const { sources } = await openLid(page, platformEmail);
    expect(sources.every((source) => source.registered?.reviewed)).toBe(true);
    const selected = sources.find((source) => source.key === interactive);
    await page
      .getByRole("combobox", { name: "LiD source", exact: true })
      .selectOption(interactive);
    const exact = await clickResponse(
      page,
      "Inspect exact LiD source version",
      `${standards}/versions/${selected.registered.id}`,
      "GET",
      200,
    );
    expect(exact).toMatchObject({
      id: selected.registered.id,
      metadata_checksum: selected.registered.metadata_checksum,
      content_mode: "METADATA_ONLY",
      usage_rights: "BIBLIOGRAPHIC_REFERENCE_ONLY",
      sha256: null,
    });
    await expect(
      page.getByRole("region", { name: "Exact LiD source rights" }),
    ).toContainText("BIBLIOGRAPHIC_REFERENCE_ONLY");

    draft = await clickResponse(
      page,
      "Create or inspect LiD draft",
      `${lid}/blueprints`,
      "POST",
      201,
    );
    expect(draft).toMatchObject({
      status: "DRAFT",
      assessment_family: "INTEGRATION_KNOWLEDGE",
      exam_family: "LEBEN_IN_DEUTSCHLAND",
      language: "de",
      cefr_level: null,
      allowed_classifications: ["PRACTICE"],
      structure: {
        general_items: 30,
        state_items: 3,
        total_items: 33,
        options_per_item: 4,
        time_limit_seconds: 3600,
      },
    });
    expect(draft.jurisdictions).toHaveLength(16);
    expect(draft.claim_ledger.length).toBeGreaterThan(5);
    await expect(
      page.getByRole("region", { name: "LiD practice form" }),
    ).toContainText(/33 questions.*30 general.*3 selected-state/);
    await page.getByText("Bundesland mapping (16)", { exact: true }).click();
    await expect(
      page.getByRole("list", { name: "Bundesland codes" }),
    ).toContainText("DE-BE");
    const claims = page.getByRole("region", { name: "LiD legal claim ledger" });
    await claims
      .locator("summary")
      .filter({ hasText: /LID_ORIENTATION.*THRESHOLD/ })
      .click();
    await expect(
      claims.getByRole("link", { name: /§ 10/ }).first(),
    ).toBeVisible();
    await page
      .getByLabel("Synthetic correct count", { exact: true })
      .fill("15");
    await page
      .getByLabel("Legal as-of date", { exact: true })
      .fill("2026-11-06");
    const preview = await clickResponse(
      page,
      "Run LiD numerical preview",
      `${lid}/blueprints/${draft.id}/preview`,
      "POST",
      200,
    );
    expectSplit(preview);
    const visible = page.getByRole("status", {
      name: "LiD numerical preview result",
    });
    await expect(visible).toContainText(/15\/33.*Numerical threshold met/);
    await expect(visible).toContainText(/17\/33.*Below numerical threshold/);

    const pack = await clickResponse(
      page,
      "Open exact LiD Standard Pack version",
      `${packs}/${draft.id}`,
      "GET",
      200,
    );
    expect(pack).toMatchObject({
      id: draft.id,
      status: "DRAFT",
      checksum: draft.checksum,
    });
    const denied = await clickResponse(
      page,
      "Request LiD pack publication",
      `${packs}/${draft.id}/publish`,
      "POST",
      409,
    );
    expect(denied.detail).toBe("LID_DRAFT_PUBLICATION_BLOCKED");
    await expect(
      page
        .getByRole("article", { name: "Exact LiD blueprint version" })
        .getByRole("alert"),
    ).toHaveText("LID_DRAFT_PUBLICATION_BLOCKED");
    await expect(
      page.getByRole("region", { name: "LiD publication blockers" }),
    ).toContainText("LID_EXPERT_VALIDATION_REQUIRED");
    const history = await clickResponse(
      page,
      `Inspect LiD version ${draft.version_label}`,
      `${lid}/blueprints/${draft.id}`,
      "GET",
      200,
    );
    expect(history).toMatchObject({
      id: draft.id,
      status: "DRAFT",
      checksum: draft.checksum,
    });
    await logout(page);

    // The CLI verifies the same explicitly disposable PostgreSQL target as the
    // guarded browser runner. It seeds test questions and a deliverable
    // practice exam through real services, after the governed draft exists.
    const output = execFileSync(
      "python3",
      [
        "-m",
        "app.scripts.seed_lid_practice",
        "--blueprint-version-id",
        draft.id,
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    fixture = JSON.parse(output.trim().split("\n").at(-1));
    expect(fixture).toMatchObject({
      exam_version_id: expect.any(String),
      bundesland: "DE-BE",
    });
  });

  await test.step("Control Centre distinguishes the installed TEST ONLY fixture from the draft", async () => {
    await openLid(page, platformEmail);
    const detail = await clickResponse(
      page,
      `Inspect LiD version ${draft.version_label}`,
      `${lid}/blueprints/${draft.id}`,
      "GET",
      200,
    );
    expect(detail).toMatchObject({
      status: "DRAFT",
      official_provider_authorization: false,
      synthetic_fixture_jurisdictions: [{ code: "DE-BE", name: "Berlin" }],
    });
    await expect(
      page.getByRole("region", { name: "LiD practice form" }),
    ).toContainText("TEST ONLY practice fixture coverage: Berlin (DE-BE)");
    const sourcePicker = page.getByRole("combobox", {
      name: "LiD source",
      exact: true,
    });
    await sourcePicker.selectOption(interactive);
    for (const width of [320, 375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
      const button = page.getByRole("button", {
        name: "Inspect exact LiD source version",
      });
      await sourcePicker.focus();
      await page.keyboard.press("Tab");
      await expect(
        page.getByRole("button", {
          name: "Refresh exact sources and versions",
        }),
      ).toBeFocused();
      expect(
        await button.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          return bounds.left >= 0 && bounds.right <= window.innerWidth;
        }),
      ).toBe(true);
    }
    await logout(page);
  });

  await test.step("institution assigns an eligible synthetic practice version", async () => {
    const admin = await login(page, adminEmail);
    orgId = demoOrganisation(admin);
    await page
      .getByRole("link", { name: "Assign practice assessment", exact: true })
      .click();
    const candidateOption = page
      .getByRole("combobox", { name: "Candidate", exact: true })
      .locator("option")
      .filter({ hasText: /^Demo Candidate$/ });
    await expect(candidateOption).toHaveCount(1);
    await page
      .getByRole("combobox", { name: "Candidate", exact: true })
      .selectOption(await candidateOption.getAttribute("value"));
    await page
      .getByRole("combobox", { name: "Practice exam version", exact: true })
      .selectOption(fixture.exam_version_id);
    await expect(
      page.getByText(/The candidate selects the practice Bundesland/),
    ).toBeVisible();
    const created = await clickResponse(
      page,
      "Assign assessment",
      `/api/v1/organisations/${orgId}/exam-assignments`,
      "POST",
      201,
    );
    assignmentId = created.id;
    await logout(page);
  });

  await test.step("candidate explicitly pins Berlin, resumes and submits an original 30 + 3 form", async () => {
    const owner = await login(page, candidateEmail);
    const assignment = page.getByRole("article", { name: title });
    await assignment.getByRole("link", { name: /Prepare exam/ }).click();
    const state = page.getByRole("combobox", {
      name: "Bundesland für die Übung",
      exact: true,
    });
    await expect(state.locator("option[value^='DE-']")).toHaveCount(16);
    await expect(state.locator("option[value='DE-BY']")).toHaveJSProperty(
      "disabled",
      true,
    );
    await expect(
      page.getByRole("button", { name: "Übung vorbereiten", exact: true }),
    ).toBeDisabled();
    const unavailable = await privateRequest(
      page,
      "POST",
      `${candidate}/exam-assignments/${assignmentId}/attempts`,
      {
        headers: scoped(owner, orgId),
        data: { bundesland: "DE-BY" },
      },
    );
    expect(unavailable.status()).toBe(400);
    expect(await unavailable.json()).toMatchObject({
      detail: "CONTENT_UNAVAILABLE",
    });
    await state.selectOption("DE-BE");
    const prepared = await clickResponse(
      page,
      "Übung vorbereiten",
      `${candidate}/exam-assignments/${assignmentId}/attempts`,
      "POST",
      201,
    );
    attemptId = prepared.id;
    await expect(page).toHaveURL(
      new RegExp(`/candidate/exams/de-${attemptId}$`),
    );
    await expect(page.getByText(/Gewähltes Bundesland: Berlin/)).toBeVisible();
    await expect(
      page.getByText("Bearbeitungszeit: 60 Minuten", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("radio")).toHaveCount(0);
    const started = await clickResponse(
      page,
      "Übung starten",
      `${candidate}/exam-attempts/${attemptId}/start`,
      "POST",
      200,
    );
    expect(started).toMatchObject({
      attempt_id: attemptId,
      status: "IN_PROGRESS",
      runtime_plan: {
        duration_seconds: 3600,
        lid_practice: {
          bundesland: "DE-BE",
          general_count: 30,
          state_count: 3,
          attempt_id: attemptId,
        },
      },
    });
    expect(
      Date.parse(started.deadline_at) - Date.parse(started.started_at),
    ).toBe(3_600_000);
    const changeState = await privateRequest(
      page,
      "POST",
      `${candidate}/exam-assignments/${assignmentId}/attempts`,
      { headers: scoped(owner, orgId), data: { bundesland: "DE-BY" } },
    );
    expect(changeState.status()).toBe(400);
    expect(await changeState.json()).toMatchObject({
      detail: "CONTENT_UNAVAILABLE",
    });
    const items = started.runtime_plan.modules.flatMap((module) =>
      module.sections.flatMap((section) =>
        section.tasks.flatMap((task) => task.items),
      ),
    );
    expect(items).toHaveLength(33);
    expect(new Set(items.map((item) => item.item_version_id)).size).toBe(33);
    expect(
      items.filter((item) => item.lid_pool_scope === "GENERAL_DE"),
    ).toHaveLength(30);
    expect(
      items.filter((item) => item.lid_pool_scope === "BUNDESLAND_SPECIFIC"),
    ).toHaveLength(3);
    expect(JSON.stringify(started.runtime_plan)).not.toMatch(
      /answer_key|correct_option|scoring_key|legal_notes/,
    );
    await expect(
      page.getByRole("heading", { name: title, exact: true }),
    ).toBeVisible();
    await expect(
      page
        .getByText(
          /ORIGINAL SYNTHETIC TEST CONTENT.*NOT AN OFFICIAL BAMF QUESTION/,
        )
        .first(),
    ).toBeVisible();

    // Control the display clock while intentionally dropping heartbeat requests.
    // A normal reload restores the deadline from the real server afterwards.
    await page.route("**/heartbeat", (route) => route.abort());
    await page.clock.install();
    const clock = page.locator("time[datetime]");
    const seconds = Number(
      (await clock.getAttribute("datetime")).match(/^PT(\d+)S$/)[1],
    );
    await page.clock.fastForward((seconds - 304) * 1000);
    await expect(clock).toHaveAttribute("datetime", /PT30[1-5]S/);
    await page.clock.fastForward(7000);
    const live = page
      .getByRole("region", { name: "Verbleibende Zeit" })
      .locator("[aria-live=polite]");
    await expect(live).toHaveText("Noch 5 Minuten");
    await auditPracticeState(page, "timer-milestone");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(live).toHaveText("Noch 5 Minuten");
    await page.unroute("**/heartbeat");
    await page.reload();
    await expect(clock).toHaveAttribute("datetime", /PT(35\d\d|3600)S/);

    for (const [index, item] of items.entries()) {
      await expect(
        page.getByText(`Aktuelle Frage ${index + 1}`, { exact: true }),
      ).toBeVisible();
      const radios = page.getByRole("radio");
      await expect(radios).toHaveCount(4);
      const fixtureNumber = Number(
        /^original-synthetic-(\d+)-v1$/.exec(item.version_label)?.[1],
      );
      expect(fixtureNumber).toBeGreaterThan(0);
      // The disposable fixture rotates the keyed position by original item
      // number. Use that external test contract, never a candidate API key.
      const optionNumber =
        ((fixtureNumber - 1 + (index >= 15 ? 1 : 0)) % 4) + 1;
      const choice = item.content.options.find(
        (option) => option.option_id === `option-${optionNumber}`,
      );
      expect(choice?.display_text).toBeTruthy();
      const saved = apiResponse(page, `/responses/${item.binding_id}`, "PUT");
      await page
        .getByRole("radio", { name: choice.display_text, exact: true })
        .check();
      expect((await saved).status()).toBe(200);
      await expect(
        page.getByText("Gespeicherte Antwortversion: 1", { exact: true }),
      ).toBeVisible();
      if (index === 2) {
        await restartOwnedApi();
        await page.reload();
        await expect(
          page.getByText("Gewähltes Bundesland: Berlin", {
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          page.getByRole("combobox", {
            name: "Bundesland für die Übung",
            exact: true,
          }),
        ).toHaveCount(0);
        await expect(
          page.getByRole("radio", { name: choice.display_text, exact: true }),
        ).toBeChecked();
      }
      if (index < items.length - 1)
        await page
          .getByRole("button", { name: "Nächste Frage", exact: true })
          .click();
    }
    const trigger = page.getByRole("button", {
      name: "Übung abgeben",
      exact: true,
    });
    await trigger.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", {
      name: "Möchten Sie die Übung abgeben?",
    });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAccessibleDescription(
      /können Sie Ihre Antworten nicht mehr ändern/,
    );
    await expect(dialog).toContainText("0 von 33 Fragen sind unbeantwortet.");
    await expect(
      dialog.getByRole("button", { name: "Weiter bearbeiten" }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      dialog.getByRole("button", { name: "Endgültig abgeben" }),
    ).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(
      dialog.getByRole("button", { name: "Weiter bearbeiten" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await expect(trigger).toBeFocused();
    await expect(page.getByRole("radio").first()).toBeEnabled();
    await trigger.click();
    const submitted = await clickResponse(
      page,
      "Endgültig abgeben",
      `${candidate}/exam-attempts/${attemptId}/submit`,
      "POST",
      200,
    );
    expect(submitted).toMatchObject({ id: attemptId, status: "SUBMITTED" });
    await expect(
      page.getByText("Der Server hat die Abgabe bestätigt.", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(
        /The practice result will appear after your institution reviews and releases it/,
      ),
    ).toBeVisible();
    await expect(page.getByRole("radio").first()).toBeDisabled();
    await expect(
      page.getByText("Fragenübersicht", { exact: true }),
    ).toHaveCount(0);
    const unreleased = await privateRequest(
      page,
      "GET",
      `${candidate}/releases`,
      {
        headers: scoped(owner, orgId),
      },
    );
    expect(unreleased.status()).toBe(200);
    expect(
      (await unreleased.json()).some(
        (release) => release.attempt_id === attemptId,
      ),
    ).toBe(false);
    await logout(page);
  });

  await test.step("canonical scorer persists the result and the exact practice release rejects certificate issuance", async () => {
    const admin = await login(page, adminEmail);
    const attempt = page.locator(`#attempt-${attemptId}`);
    const score = apiResponse(
      page,
      `/exam-attempts/${attemptId}/score`,
      "POST",
    );
    await attempt
      .getByRole("button", { name: "Score submitted attempt", exact: true })
      .click();
    const scoreResponse = await score;
    expect(scoreResponse.status()).toBe(200);
    scoringRun = await scoreResponse.json();
    expect(scoringRun.status).toBe("COMPLETED");
    await expect(
      attempt.getByText(/Raw score: 15(?:\.0+)? \/ 33(?:\.0+)?/),
    ).toBeVisible();
    await attempt
      .getByRole("link", {
        name: "Inspect score, review and release →",
        exact: true,
      })
      .click();
    await expect(page).toHaveURL(/\/institution\/results\/[^/]+$/);
    const resultId = new URL(page.url()).pathname.split("/").at(-1);
    const versions = await privateRequest(
      page,
      "GET",
      `/api/v1/organisations/${orgId}/results/${resultId}/versions`,
      {
        headers: scoped(admin, orgId),
      },
    );
    expect(versions.status()).toBe(200);
    [resultVersion] = await versions.json();
    expect(resultVersion).toMatchObject({
      attempt_id: attemptId,
      scoring_run_id: scoringRun.id,
      outcome: "UNDETERMINED",
    });
    const versionRoute = `/api/v1/organisations/${orgId}/result-versions/${resultVersion.result_version_id}`;
    await clickResponse(
      page,
      "Request human result review",
      `${versionRoute}/request-review`,
      "POST",
      200,
    );
    await clickResponse(
      page,
      "Approve reviewed result",
      `${versionRoute}/approve`,
      "POST",
      200,
    );
    const candidatePage = await page.context().browser().newPage({
      baseURL: process.env.PRUFAI_E2E_BASE_URL,
    });
    try {
      await login(candidatePage, candidateEmail);
      const submittedLink = candidatePage
        .getByRole("article", { name: title })
        .getByRole("link", { name: /View submitted state/ });
      const checkTitle = await watchCandidateTitle(
        candidatePage,
        submittedLink,
        { attemptId },
      );
      const pending = apiResponse(
        candidatePage,
        `/exam-attempts/${attemptId}/lid-practice-result`,
      );
      await submittedLink.click();
      expect((await pending).status()).toBe(404);
      const result = candidatePage.getByRole("region", {
        name: "LiD practice result",
        exact: true,
      });
      await expect(result).toContainText(
        "The practice result will appear after your institution reviews and releases it.",
      );
      await expect(result).not.toContainText("answers correct");
      await auditPracticeState(candidatePage, "result-withheld");
      await checkTitle();
      await logout(candidatePage);
    } finally {
      await candidatePage.close();
    }
    const released = await clickResponse(
      page,
      "Release approved result",
      `${versionRoute}/release`,
      "POST",
      200,
    );
    releaseId = released.release_id;
    expect(releaseId).toBeTruthy();
    const releaseRoute = `/api/v1/organisations/${orgId}/releases/${releaseId}`;
    const denied = await privateRequest(
      page,
      "POST",
      `${releaseRoute}/certificate?authorization_id=${randomUUID()}`,
      {
        headers: scoped(admin, orgId),
        data: { operation_id: randomUUID() },
      },
    );
    expect(denied.status()).toBe(409);
    expect(await denied.json()).toMatchObject({
      detail: "CERTIFICATION.NOT_AUTHORIZED",
    });
    const release = await privateRequest(page, "GET", releaseRoute, {
      headers: scoped(admin, orgId),
    });
    expect(release.status()).toBe(200);
    expect(await release.json()).toMatchObject({
      id: releaseId,
      attempt_id: attemptId,
      classification: "PRACTICE",
      certificates: [],
    });
    await logout(page);

    const operator = await login(page, platformEmail);
    const prohibited = await privateRequest(
      page,
      "POST",
      `/api/v1/organisations/${orgId}/certification-authorizations`,
      {
        headers: scoped(operator, orgId),
        data: {
          assessment_scope: "OFFICIAL_CERTIFICATION",
          provider_scope: draft.code,
          standard_pack_version_id: draft.id,
          evidence_reference: "synthetic:unauthorized-lid-browser-negative",
          effective_from: "2026-11-06T00:00:00Z",
          operation_id: randomUUID(),
        },
      },
    );
    expect(prohibited.status()).toBe(409);
    expect(await prohibited.json()).toMatchObject({
      detail: "CERTIFICATION.NOT_AUTHORIZED",
    });
    await logout(page);
  });

  await test.step("candidate sees exact 15/33 practice evidence without an official outcome or credential", async () => {
    const owner = await login(page, candidateEmail);
    const released = await privateRequest(
      page,
      "GET",
      `${candidate}/releases/${releaseId}`,
      {
        headers: scoped(owner, orgId),
      },
    );
    expect(released.status()).toBe(200);
    expect(await released.json()).toMatchObject({
      attempt_id: attemptId,
      classification: "PRACTICE",
    });
    const submittedLink = page
      .getByRole("article", { name: title })
      .getByRole("link", { name: /View submitted state/ });
    const checkTitle = await watchCandidateTitle(page, submittedLink, {
      attemptId,
    });
    const preview = apiResponse(
      page,
      `/exam-attempts/${attemptId}/lid-practice-result`,
    );
    await submittedLink.click();
    const response = await preview;
    expect(response.status()).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({
      raw_correct: 15,
      total_items: 33,
      scoring_run_id: scoringRun.id,
      result_version_id: resultVersion.result_version_id,
      certification: "NOT_CERTIFIED",
    });
    expectSplit(result);
    expect(JSON.stringify(result)).not.toMatch(
      /rights_decision|rights_status|rights_review|private_source|answer_key/,
    );
    const section = page.getByRole("region", {
      name: "LiD practice result",
      exact: true,
    });
    await expect(section).toContainText("15 of 33 answers correct");
    await expect(section).toHaveAttribute("lang", "en");
    await auditPracticeState(page, "result-available");
    await checkTitle();
    const resultPath = `${candidate}/exam-attempts/${attemptId}/lid-practice-result`;
    const resultRoute = (url) => url.pathname === resultPath;
    await page.route(resultRoute, (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ detail: "SERVICE_UNAVAILABLE" }),
      }),
    );
    try {
      await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
      await expect(section.getByRole("alert")).toHaveAttribute("lang", "de");
      await expect(section).not.toContainText("answers correct");
      await auditPracticeState(page, "result-error");
    } finally {
      await page.unroute(resultRoute);
    }
    const recovered = apiResponse(page, resultPath);
    await section
      .getByRole("button", { name: "Refresh practice result" })
      .click();
    expect((await recovered).status()).toBe(200);
    await expect(section).toContainText("15 of 33 answers correct");
    await auditPracticeState(page, "result-recovered");

    await expect(section).toContainText("Practice jurisdiction: Berlin");
    await expect(section).toContainText("Classification: PRACTICE");
    await expect(section).toContainText(
      "Administrative recognition: Not established.",
    );
    await expect(section).toContainText("15/33 · Numerical threshold met");
    await expect(section).toContainText("17/33 · Below numerical threshold");
    await expect(section).toContainText("NOT OFFICIAL · NOT CERTIFIED");
  });

  await test.step("revocation removes the candidate score and a separate expired attempt remains read-only", async () => {
    await logout(page);
    const admin = await login(page, adminEmail);
    const adminRoot = `/api/v1/organisations/${orgId}`;
    const revoke = await privateRequest(
      page,
      "POST",
      `${adminRoot}/releases/${releaseId}/revoke`,
      {
        headers: scoped(admin, orgId),
        data: {
          operation_id: randomUUID(),
          reason: "TEST ONLY LiD revocation proof",
        },
      },
    );
    expect(revoke.status()).toBe(200);
    const ownerProfile = await privateRequest(
      page,
      "GET",
      `${adminRoot}/exam-assignments`,
      {
        headers: scoped(admin, orgId),
      },
    );
    expect(ownerProfile.status()).toBe(200);
    const ownerId = (await ownerProfile.json()).find(
      (row) => row.id === assignmentId,
    ).candidate_user_id;
    const added = await privateRequest(
      page,
      "POST",
      `${adminRoot}/exam-assignments`,
      {
        headers: scoped(admin, orgId),
        data: {
          candidate_user_id: ownerId,
          exam_version_id: fixture.exam_version_id,
        },
      },
    );
    expect(added.status()).toBe(201);
    const expiryAssignment = (await added.json()).id;
    await logout(page);
    const owner = await login(page, candidateEmail);
    await page.goto(`/candidate/exams/${attemptId}`);
    await expect(
      page.getByRole("status").filter({ hasText: /reviews and releases/ }),
    ).toBeVisible();
    await expect(page.getByText("15 of 33 answers correct")).toHaveCount(0);
    const withheld = await privateRequest(
      page,
      "GET",
      `${candidate}/releases/${releaseId}`,
      {
        headers: scoped(owner, orgId),
      },
    );
    expect(withheld.status()).toBe(200);
    expect(await withheld.json()).not.toHaveProperty("result");

    await page.goto(`/candidate/exams/assignment-${expiryAssignment}`);
    await page
      .getByRole("combobox", { name: "Bundesland für die Übung" })
      .selectOption("DE-BE");
    const prepared = await clickResponse(
      page,
      "Übung vorbereiten",
      `${candidate}/exam-assignments/${expiryAssignment}/attempts`,
      "POST",
      201,
    );
    const started = await clickResponse(
      page,
      "Übung starten",
      `${candidate}/exam-attempts/${prepared.id}/start`,
      "POST",
      200,
    );
    const first = started.runtime_plan.modules[0].sections[0].tasks[0].items[0];
    const saved = apiResponse(page, `/responses/${first.binding_id}`, "PUT");
    await page.getByRole("radio").first().check();
    const acknowledgement = await saved;
    expect(acknowledgement.status()).toBe(200);
    const acknowledged = await acknowledgement.json();
    expect(acknowledged.revision).toBe(1);
    const scope = await practiceBarrierScope(page, owner);
    await practiceAuthoritativeReady(page, scope, started);
    const root = `${candidate}/exam-attempts/${prepared.id}`;
    let writerHeaders;
    let confirmedResponses;
    let confirmedBinding;
    const barrier = await holdPracticeBarrier(page, scope, prepared.id);
    try {
      expect(barrier.outboxCount).toBe(0);
      expect(barrier.fencePresent).toBe(false);
      const authorityResponse = await privateRequest(
        page,
        "GET",
        root + "/writer",
        {
          headers: {
            ...scoped(owner, orgId),
            "X-PrufAI-Writer-ID": barrier.writerId,
          },
        },
      );
      expect(authorityResponse.status()).toBe(200);
      const authority = await authorityResponse.json();
      expect({
        owned: authority.owned,
        status: authority.status,
        generation: authority.generation,
      }).toEqual({
        owned: true,
        status: "IN_PROGRESS",
        generation: started.writer.generation,
      });
      writerHeaders = {
        ...scoped(owner, orgId),
        "X-PrufAI-Writer-ID": barrier.writerId,
        "X-PrufAI-Writer-Generation": String(authority.generation),
      };
      const response = await privateRequest(page, "GET", root + "/runtime", {
        headers: scoped(owner, orgId),
      });
      expect(response.status()).toBe(200);
      const state = await response.json();
      expect(state.status).toBe("IN_PROGRESS");
      const answer = state.responses.find(
        (response) => response.binding_id === first.binding_id,
      );
      expect(answer?.revision).toBe(acknowledged.revision);
      // Boolean diagnostics never print the answer-bearing payload.
      expect(
        JSON.stringify(answer?.payload) ===
          JSON.stringify(acknowledged.payload),
      ).toBe(true);
      confirmedResponses = JSON.stringify(state.responses);
      confirmedBinding = state.session.current_binding_id;
    } finally {
      await releasePracticeBarrier(page);
    }

    // Hold status responses, not application guards. This forces the backend
    // rejection to precede UI reconciliation instead of racing the 2s poll.
    let holdStatus = false;
    let heldReads = 0;
    let releaseStatus;
    const statusGate = new Promise((resolve) => {
      releaseStatus = resolve;
    });
    const inFlight = new Set();
    const statusHandlers = new Set();
    const statusRoute = (url) =>
      [root + "/writer", root + "/runtime", root + "/heartbeat"].includes(
        url.pathname,
      );
    await page.route(statusRoute, async (route) => {
      let handled;
      const handler = new Promise((resolve) => {
        handled = resolve;
      });
      statusHandlers.add(handler);
      if (holdStatus) {
        heldReads += 1;
        await statusGate;
      }
      let completed;
      const completion = new Promise((resolve) => {
        completed = resolve;
      });
      inFlight.add(completion);
      try {
        const upstream = await callUpstream(route);
        await route.fulfill({ response: upstream });
      } finally {
        inFlight.delete(completion);
        completed();
        statusHandlers.delete(handler);
        handled();
      }
    });
    const browserMutations = [];
    const observeMutation = (request) => {
      const path = new URL(request.url()).pathname;
      if (
        (request.method() === "POST" &&
          ["/writer", "/navigate", "/submit", "/start"].some(
            (suffix) => path === root + suffix,
          )) ||
        (request.method() === "PUT" && path.startsWith(root + "/responses/"))
      )
        browserMutations.push(path);
    };
    page.on("request", observeMutation);
    async function expectExpiredNavigationRejection() {
      const denied = await privateRequest(
        page,
        "POST",
        `${root}/navigate?binding_id=${encodeURIComponent(first.binding_id)}`,
        {
          writerContext: false,
          headers: writerHeaders,
        },
      );
      expect(denied.status()).toBe(409);
      expect((await denied.json()).detail).toBe("RUNTIME.ATTEMPT_EXPIRED");
      const verified = await privateRequest(page, "GET", root + "/runtime", {
        headers: scoped(owner, orgId),
      });
      expect(verified.status()).toBe(200);
      const state = await verified.json();
      expect(state.status).toBe("EXPIRED");
      expect(state.writer.generation).toBe(
        Number(writerHeaders["X-PrufAI-Writer-Generation"]),
      );
      expect(JSON.stringify(state.responses) === confirmedResponses).toBe(true);
      expect(state.session.current_binding_id).toBe(confirmedBinding);
    }
    try {
      holdStatus = true;
      await Promise.all([...inFlight]);
      const held = page.waitForRequest(
        (request) =>
          request.method() === "GET" &&
          new URL(request.url()).pathname === root + "/writer",
      );
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await held;
      await expect.poll(() => heldReads).toBeGreaterThan(0);
      execFileSync(
        "python3",
        ["tests/browser/expire-lid-attempt.py", prepared.id],
        { timeout: 30000 },
      );
      await test.step("backend expiry rejection precedes UI reconciliation", async () => {
        await expectExpiredNavigationRejection();
        await expect(
          page.getByRole("region", { name: "Prüfungszeit abgelaufen" }),
        ).toHaveCount(0);
        expect(browserMutations).toHaveLength(0);
      });
      holdStatus = false;
      releaseStatus();
      await expect(
        page.getByRole("region", { name: "Prüfungszeit abgelaufen" }),
      ).toBeVisible();
      await test.step("UI reconciliation precedes another backend navigation attempt", async () => {
        await expect(
          page.getByRole("button", { name: "Nächste Frage" }),
        ).toBeDisabled();
        await expect(
          page.getByRole("button", { name: "Übung abgeben" }),
        ).toBeDisabled();
        await expect(page.getByRole("radio").first()).toBeDisabled();
        await expectExpiredNavigationRejection();
        expect(browserMutations).toHaveLength(0);
      });
    } finally {
      holdStatus = false;
      releaseStatus();
      await Promise.all([...statusHandlers]);
      await page.unroute(statusRoute);
    }
    for (const afterReload of [false, true]) {
      if (afterReload) await page.reload();
      const notice = page.getByRole("region", {
        name: "Prüfungszeit abgelaufen",
      });
      await expect(notice).toHaveAttribute("lang", "de");
      await expect(notice.getByRole("alert")).toContainText("EXPIRED");
      await expect(
        notice.getByRole("link", { name: "Zurück zu meinen Prüfungen" }),
      ).toBeVisible();
      await expect(page.getByRole("radio").first()).toBeChecked();
      await expect(page.getByRole("radio").first()).toBeDisabled();
      await expect(
        page.getByRole("button", { name: "Nächste Frage" }),
      ).toBeDisabled();
      await expect(
        page.getByRole("button", { name: "Übung abgeben" }),
      ).toBeDisabled();
    }
    const reloaded = await privateRequest(page, "GET", root + "/runtime", {
      headers: scoped(owner, orgId),
    });
    expect(reloaded.status()).toBe(200);
    const finalState = await reloaded.json();
    expect(finalState.status).toBe("EXPIRED");
    expect(JSON.stringify(finalState.responses) === confirmedResponses).toBe(
      true,
    );
    expect(browserMutations).toHaveLength(0);
    page.off("request", observeMutation);
    recordControl(
      "LID_EXPIRY_ORDER_CHECK = PASS (2 authenticated expiry rejections, both event orders, 0 browser mutations, saved revision preserved, reload read-only)",
    );
  });
});

async function createPracticeAssignment(page) {
  const operator = await login(page, adminEmail);
  const org = demoOrganisation(operator);
  const collection = `/api/v1/organisations/${org}/exam-assignments`;
  const listed = await privateRequest(page, "GET", collection, {
    headers: scoped(operator, org),
  });
  expect(listed.status()).toBe(200);
  const rows = await listed.json();
  const existing = rows.find(
    (row) =>
      row.exam_name === title &&
      row.exam_version_label === "original-synthetic-v1" &&
      row.candidate_name === "Demo Candidate",
  );
  let candidateId = existing?.candidate_user_id;
  let versionId = existing?.exam_version_id;
  if (!versionId) {
    const output = execFileSync(
      "python3",
      ["-m", "app.scripts.seed_lid_practice", "--prepare-demo"],
      {
        env: {
          ...process.env,
          PRUFAI_DEMO_PASSWORD:
            process.env.PRUFAI_DEMO_PASSWORD || "Demo-PrufAI-2026!",
        },
        timeout: 30_000,
      },
    )
      .toString()
      .trim()
      .split("\n")
      .at(-1);
    const fixture = JSON.parse(output);
    versionId = fixture.exam_version_id;
    const created = await privateRequest(page, "GET", collection, {
      headers: scoped(operator, org),
    });
    expect(created.status()).toBe(200);
    candidateId = (await created.json()).find(
      (row) => row.id === fixture.candidate_assignment_id,
    )?.candidate_user_id;
  }
  expect(Boolean(candidateId && versionId)).toBe(true);
  const assigned = await privateRequest(page, "POST", collection, {
    headers: scoped(operator, org),
    data: { candidate_user_id: candidateId, exam_version_id: versionId },
  });
  expect(assigned.status()).toBe(201);
  const { id } = await assigned.json();
  await logout(page);
  return { org, id };
}

// Deliberately withhold presentation refresh to exercise handler guards against
// a truly stale tab. The shared IndexedDB and Web Lock implementations stay real.
async function holdPracticeObserver(tab) {
  await tab.addInitScript(() => {
    class SilentChannel {
      onmessage = null;
      postMessage() {}
      close() {}
    }
    Object.defineProperty(window, "BroadcastChannel", {
      value: SilentChannel,
    });
    const interval = window.setInterval.bind(window);
    window.setInterval = (handler, delay, ...args) =>
      delay === 2000 ? 0 : interval(handler, delay, ...args);
    const listen = window.addEventListener.bind(window);
    window.addEventListener = (name, ...args) => {
      if (name !== "focus") listen(name, ...args);
    };
  });
}

async function tabTo(page, target, max = 32, key = "Tab") {
  const focused = () =>
    target.evaluate((element) => document.activeElement === element);
  for (let step = 0; step < max && !(await focused()); step += 1)
    await page.keyboard.press(key);
  await expect(target).toBeFocused();
}

async function keyboardCandidateLogin(page) {
  await page.goto("/anmelden");
  const email = page.getByLabel("E-Mail-Adresse", { exact: true });
  const password = page.getByLabel("Passwort", { exact: true });
  await expect(email).toBeEnabled();
  await tabTo(page, email);
  await page.keyboard.insertText(candidateEmail);
  await page.keyboard.press("Tab");
  await expect(password).toBeFocused();
  // The field is filled through the keyboard. The private project keeps form
  // snapshots out of uploads, and insertText errors must never print the value.
  try {
    await page.keyboard.insertText(
      process.env.PRUFAI_DEMO_PASSWORD || "Demo-PrufAI-2026!",
    );
  } catch {
    throw new Error("The private sign-in field could not be filled.");
  }
  const response = apiResponse(page, "/api/v1/auth/login", "POST");
  await page.keyboard.press("Enter");
  const reply = await response;
  expect(reply.status()).toBe(200);
  const { readSignInToken } = require("./enrollment-probes.cjs");
  const token = await readSignInToken(reply);
  await expect(page).toHaveURL(/\/candidate$/);
  return { token };
}

async function startFromKeyboard(page, id, nearDeadline) {
  await page.goto(`/candidate/exams/assignment-${id}`);
  const state = page.getByRole("combobox", {
    name: "Bundesland für die Übung",
  });
  await tabTo(page, state);
  await page.keyboard.press("b");
  await expect(state).toHaveValue("DE-BE");
  await tabTo(page, page.getByRole("button", { name: "Übung vorbereiten" }));
  const created = apiResponse(page, `/exam-assignments/${id}/attempts`, "POST");
  const writerClaim = page.waitForResponse(
    (reply) =>
      reply.request().method() === "POST" &&
      /\/exam-attempts\/[^/]+\/writer$/.test(new URL(reply.url()).pathname) &&
      reply.status() === 200,
  );
  await page.keyboard.press("Enter");
  const prepared = await created;
  expect(prepared.status()).toBe(201);
  const {
    id: attempt,
    started_at: startedAt,
    deadline_at: deadlineAt,
  } = await prepared.json();
  expect(startedAt).toBeNull();
  expect(deadlineAt).toBeNull();
  await expect(page.locator("time")).toHaveCount(0);
  await expect(page.getByRole("radio")).toHaveCount(0);
  const claimed = await writerClaim;
  expect(new URL(claimed.url()).pathname).toBe(
    `${candidate}/exam-attempts/${attempt}/writer`,
  );
  await expect(
    page.getByRole("button", { name: "Übung starten", exact: true }),
  ).toBeEnabled();
  if (nearDeadline) {
    execFileSync(
      "python3",
      ["tests/browser/expire-lid-attempt.py", attempt, String(nearDeadline)],
      {
        timeout: 30_000,
        env: {
          ...process.env,
          PRUFAI_E2E_WRITER_ID: claimed.request().postDataJSON().client_id,
        },
      },
    );
    await page.reload();
    return { attempt_id: attempt };
  }
  await expect(
    page.getByRole("button", { name: "Übung starten", exact: true }),
  ).toBeEnabled();
  await tabTo(page, page.getByRole("button", { name: "Übung starten" }));
  const started = apiResponse(page, `/exam-attempts/${attempt}/start`, "POST");
  await page.keyboard.press("Enter");
  const reply = await started;
  expect(reply.status()).toBe(200);
  const runtime = await reply.json();
  expect(Date.parse(runtime.deadline_at) - Date.parse(runtime.started_at)).toBe(
    3600000,
  );
  await expect(
    page.getByRole("heading", { name: "Frage 1 von 33" }),
  ).toBeFocused();
  return runtime;
}

test("Berlin practice overview shows saved answers and supports direct keyboard navigation", async ({
  page,
  context,
}) => {
  const { id } = await createPracticeAssignment(page);
  await page.setViewportSize({ width: 320, height: 830 });
  await keyboardCandidateLogin(page);
  const runtime = await startFromKeyboard(page, id);
  const root = `${candidate}/exam-attempts/${runtime.attempt_id}`;
  const items = runtime.runtime_plan.modules[0].sections[0].tasks[0].items;
  const overview = page
    .locator("details")
    .filter({ hasText: "Fragenübersicht" });
  const summary = overview.locator("summary");
  const current = (name) => page.getByRole("heading", { name, exact: true });
  const question = (number, status) =>
    overview.getByRole("button", {
      name: `Frage ${number} ${status}`,
      exact: true,
    });
  const submit = page.getByRole("button", { name: "Übung abgeben" });

  await expect(
    page.getByRole("status").filter({
      hasText: "Alle Änderungen sind vom Server bestätigt.",
    }),
  ).toBeVisible();
  await tabTo(page, summary);
  await page.keyboard.press("Enter");
  await expect(overview.getByRole("button")).toHaveCount(33);
  for (let position = 1; position <= 33; position += 1)
    await expect(question(position, "Offen")).toBeVisible();
  await expect(question(1, "Offen")).toHaveAttribute("aria-current", "step");
  await expect(overview).toContainText("0 von 33 Antworten gespeichert");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  const firstAnswer = page.getByRole("radio").first();
  await expect(firstAnswer).toBeEnabled();

  const answerPath = `${root}/responses/${items[0].binding_id}`;
  let releaseSave;
  const holdSave = new Promise((resolve) => {
    releaseSave = resolve;
  });
  await page.route(`**${answerPath}`, async (route) => {
    await holdSave;
    await route.continue();
  });
  try {
    const requested = page.waitForRequest(
      (request) =>
        request.method() === "PUT" &&
        new URL(request.url()).pathname === answerPath,
      { timeout: 10_000 },
    );
    const response = apiResponse(page, answerPath, "PUT");
    await firstAnswer.focus();
    await expect(firstAnswer).toBeFocused();
    await page.keyboard.press("Space");
    await requested;
    await expect(question(5, "Offen")).toBeDisabled();
    await expect(submit).toBeDisabled();
    await expect(question(1, "Nicht bestätigt")).toBeVisible();
    await expect(question(1, "Gespeichert")).toHaveCount(0);
    releaseSave();
    expect((await response).status()).toBe(200);
    await expect(question(1, "Gespeichert")).toBeVisible();
  } finally {
    releaseSave();
    await page.unroute(`**${answerPath}`);
  }
  await expect(overview).toContainText("1 von 33 Antworten gespeichert");

  await context.setOffline(true);
  try {
    await expect(question(5, "Offen")).toBeDisabled();
  } finally {
    await context.setOffline(false);
  }
  await expect(question(5, "Offen")).toBeEnabled();
  const fifth = question(5, "Offen");
  await tabTo(page, fifth);
  expect(
    await fifth.evaluate(
      (button) =>
        button.matches(":focus-visible") &&
        getComputedStyle(button).outlineStyle === "solid",
    ),
  ).toBe(true);
  const navPath = `${root}/navigate`;
  const navRoute = (url) => url.pathname === navPath;
  let releaseNavigation;
  const holdNavigation = new Promise((resolve) => {
    releaseNavigation = resolve;
  });
  let navigationRequests = 0;
  await page.route(navRoute, async (route) => {
    navigationRequests += 1;
    await holdNavigation;
    await route.continue();
  });
  try {
    const requested = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === navPath,
      { timeout: 10_000 },
    );
    const navigated = apiResponse(page, navPath, "POST");
    await page.keyboard.press("Enter");
    await requested;
    await expect(fifth).toBeDisabled();
    await expect(question(33, "Offen")).toBeDisabled();
    await fifth.evaluate((button) => button.click());
    await question(33, "Offen").evaluate((button) => button.click());
    releaseNavigation();
    const reply = await navigated;
    expect(reply.status()).toBe(200);
    expect((await reply.json()).current_binding_id).toBe(items[4].binding_id);
    expect(navigationRequests).toBe(1);
  } finally {
    releaseNavigation();
    await page.unroute(navRoute);
  }
  await expect(current("Frage 5 von 33")).toBeFocused();
  await expect(question(5, "Offen")).toHaveAttribute("aria-current", "step");

  await page.reload();
  await expect(current("Frage 5 von 33")).toBeVisible();
  await summary.click();
  await expect(question(5, "Offen")).toHaveAttribute("aria-current", "step");
  await expect(question(1, "Gespeichert")).toBeEnabled();
  await question(1, "Gespeichert").click();
  await expect(current("Frage 1 von 33")).toBeFocused();
  await expect(page.getByRole("radio").first()).toBeChecked();
  await question(33, "Offen").click();
  await expect(current("Frage 33 von 33")).toBeFocused();
});

test("Berlin keyboard bypass reaches the German submission dialog without closing the overview", async ({
  page,
}) => {
  const { id } = await createPracticeAssignment(page);
  await page.setViewportSize({ width: 320, height: 830 });
  await keyboardCandidateLogin(page);
  const runtime = await startFromKeyboard(page, id);
  const main = page.locator("main[lang=de]");
  const overview = main
    .locator("details")
    .filter({ hasText: "Fragenübersicht" });
  const summary = overview.locator("summary");
  const bypass = overview.getByRole("link", {
    name: "Fragenliste überspringen und zur Abgabe",
  });
  const submission = main.getByRole("heading", { name: "Abgabe", exact: true });
  const submit = main.getByRole("button", {
    name: "Übung abgeben",
    exact: true,
  });
  const dialog = main.getByRole("dialog", {
    name: "Möchten Sie die Übung abgeben?",
  });
  const cancel = dialog.getByRole("button", { name: "Weiter bearbeiten" });
  const next = main.getByRole("button", { name: "Nächste Frage" });
  const mutations = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (
      request.method() === "POST" &&
      path.endsWith(`/${runtime.attempt_id}/submit`)
    )
      mutations.push(path);
  });

  const saveStatus = main.getByRole("status").filter({
    hasText: "Alle Änderungen sind vom Server bestätigt.",
  });
  await expect(saveStatus).toHaveAttribute("lang", "de");
  await expect(saveStatus).toHaveAttribute("aria-atomic", "true");
  await expect(
    main.getByRole("region", { name: "Verbleibende Zeit" }),
  ).toHaveAttribute("lang", "de");
  await expect(
    main.getByRole("navigation", { name: "Navigation zwischen den Fragen" }),
  ).toBeVisible();
  await expect(
    main.getByRole("button", { name: "Vorherige Frage" }),
  ).toBeDisabled();
  await expect(
    main.getByRole("group", { name: "Wählen Sie eine Antwort" }),
  ).toBeVisible();

  await tabTo(page, next);
  await page.keyboard.press("Tab");
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(overview.getByRole("button")).toHaveCount(33);
  await expect(
    overview.getByRole("button", { name: "Frage 1 Offen" }),
  ).toHaveAttribute("aria-current", "step");
  await page.keyboard.press("Tab");
  await expect(bypass).toBeFocused();
  await expect(bypass).toHaveCSS("outline-style", "solid");
  await expect(bypass).toHaveCSS("outline-width", "3px");
  await page.keyboard.press("Tab");
  await expect(
    overview.getByRole("button", { name: "Frage 2 Offen" }),
  ).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(bypass).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(submission).toBeFocused();
  await expect(overview).toHaveJSProperty("open", true);
  await page.keyboard.press("Tab");
  await expect(submit).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveAccessibleDescription(
    /Nach der Abgabe können Sie Ihre Antworten nicht mehr ändern/,
  );
  await expect(dialog).toContainText("33 von 33 Fragen sind unbeantwortet.");
  await expect(cancel).toBeFocused();
  await expect(cancel).toHaveCSS("outline-style", "solid");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(submit).toBeFocused();

  // Chromium CSS zoom tests reflow at twice the original size in a wider viewport.
  await page.setViewportSize({ width: 640, height: 900 });
  await main.evaluate((element) => {
    element.style.zoom = "2";
  });
  await page.keyboard.press("Enter");
  await expect(cancel).toBeFocused();
  for (const control of [
    dialog,
    cancel,
    dialog.getByRole("button", { name: "Endgültig abgeben" }),
    dialog.getByRole("button", { name: "Erste unbeantwortete Frage" }),
  ]) {
    const bounds = await control.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(640);
  }
  await page.keyboard.press("Enter");
  await expect(dialog).not.toBeVisible();
  await expect(submit).toBeFocused();

  const fifth = overview.getByRole("button", { name: "Frage 5 Offen" });
  await tabTo(page, fifth, 32, "Shift+Tab");
  await page.keyboard.press("Enter");
  await expect(
    main.getByRole("heading", { name: "Frage 5 von 33" }),
  ).toBeFocused();
  await expect(fifth).toHaveAttribute("aria-current", "step");
  await tabTo(page, bypass);
  await page.keyboard.press("Enter");
  await expect(submission).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(cancel).toBeFocused();
  await tabTo(
    page,
    dialog.getByRole("button", { name: "Erste unbeantwortete Frage" }),
  );
  await page.keyboard.press("Enter");
  await expect(
    main.getByRole("heading", { name: "Frage 1 von 33" }),
  ).toBeFocused();
  expect(mutations).toEqual([]);
});

test("Berlin late submission close respects keyboard movement after cancellation", async ({
  page,
}) => {
  const { id } = await createPracticeAssignment(page);
  await keyboardCandidateLogin(page);
  const runtime = await startFromKeyboard(page, id);
  const main = page.locator("main[lang=de]");
  const overview = main.locator("details");
  const submit = main.getByRole("button", {
    name: "Übung abgeben",
    exact: true,
  });
  const dialog = main
    .locator("dialog")
    .filter({ hasText: "Weiter bearbeiten" });
  const cancel = dialog.getByRole("button", { name: "Weiter bearbeiten" });
  let submissions = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname.endsWith(`/${runtime.attempt_id}/submit`)
    )
      submissions += 1;
  });
  await expect(submit).toBeEnabled();
  await tabTo(page, overview.locator("summary"));
  await page.keyboard.press("Enter");
  await tabTo(page, overview.getByRole("link"));
  await page.keyboard.press("Enter");
  await tabTo(page, submit);
  await page.keyboard.press("Enter");
  await expect(cancel).toBeFocused();
  // Finish native cancellation before simulating a late close notification.
  const closed = await dialog.evaluateHandle((element) => ({
    done: new Promise((resolve) =>
      element.addEventListener("close", () => resolve(), { once: true }),
    ),
  }));
  await page.keyboard.press("Enter");
  await closed.evaluate(({ done }) => done);
  await expect(submit).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  const last = overview.getByRole("button", { name: "Frage 33 Offen" });
  await expect(last).toBeFocused();
  await dialog.dispatchEvent("close", { bubbles: false });
  await expect(last).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(
    overview.getByRole("button", { name: "Frage 32 Offen" }),
  ).toBeFocused();

  // With no remaining focus, the fallback must still restore the trigger.
  await page.evaluate(() => document.activeElement.blur());
  await expect(page.locator("body")).toBeFocused();
  await dialog.dispatchEvent("close", { bubbles: false });
  await expect(submit).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(cancel).toBeFocused();
  await dialog.dispatchEvent("close", { bubbles: false });
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(submit).toBeFocused();
  await expect(overview).toHaveJSProperty("open", true);
  expect(submissions).toBe(0);
});

test("Berlin overview tracks the failed save binding after another tab navigates", async ({
  page,
  context,
}) => {
  const { id, org } = await createPracticeAssignment(page);
  const owner = await keyboardCandidateLogin(page);
  const initial = await startFromKeyboard(page, id);
  const attempt = initial.attempt_id;
  const root = `${candidate}/exam-attempts/${attempt}`;
  const [first, , , , fifth] =
    initial.runtime_plan.modules[0].sections[0].tasks[0].items;
  const savePath = `${root}/responses/${first.binding_id}`;
  const routePattern = `**${savePath}`;
  const confirmed = page
    .getByRole("status")
    .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." });
  const failed = page
    .getByRole("status")
    .filter({ hasText: "Speicherung nicht bestätigt" });
  const firstOption = page.getByRole("radio").first();
  await expect(confirmed).toBeVisible();
  const firstSave = apiResponse(page, savePath, "PUT");
  await firstOption.focus();
  await page.keyboard.press("Space");
  const original = await firstSave;
  expect(original.status()).toBe(200);
  expect((await original.json()).revision).toBe(1);
  await expect(confirmed).toBeVisible();

  const other = await context.newPage();
  try {
    await other.goto(`/candidate/exams/${attempt}`);
    await expect(
      other.getByRole("heading", { name: "Frage 1 von 33" }),
    ).toBeVisible();
    await other
      .locator("summary")
      .filter({ hasText: "Fragenübersicht" })
      .click();
    const navigation = apiResponse(other, `${root}/navigate`, "POST");
    await other
      .getByRole("button", { name: "Frage 5 Offen", exact: true })
      .click();
    const reply = await navigation;
    expect(reply.status()).toBe(200);
    expect((await reply.json()).current_binding_id).toBe(fifth.binding_id);
    await expect(
      other.getByRole("heading", { name: "Frage 5 von 33" }),
    ).toBeFocused();
  } finally {
    await other.close();
  }
  await page.bringToFront();
  await expect(
    page.getByRole("heading", { name: "Frage 1 von 33" }),
  ).toBeVisible();

  const writes = [];
  let allowSave = false;
  await page.route(routePattern, async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    writes.push(route.request().postDataJSON());
    if (allowSave) return route.continue();
    await route.abort("connectionfailed");
  });
  try {
    await firstOption.focus();
    await page.keyboard.press("ArrowDown");
    await expect(failed).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Frage 5 von 33" }),
    ).toBeVisible();
    await expect(failed).toBeVisible();
    expect(writes).toHaveLength(2);
    expect(writes[0].expected_revision).toBe(1);
    expect(writes[1]).toEqual(writes[0]);

    const overview = page
      .locator("details")
      .filter({ hasText: "Fragenübersicht" });
    const row = (label) =>
      overview.getByRole("button", { name: label, exact: true });
    const submit = page.getByRole("button", {
      name: "Übung abgeben",
      exact: true,
    });
    await overview.locator("summary").click();
    await expect(row("Frage 1 Nicht bestätigt")).toBeVisible();
    await expect(row("Frage 1 Gespeichert")).toHaveCount(0);
    await expect(row("Frage 5 Offen")).toHaveAttribute("aria-current", "step");
    await expect(overview).toContainText("0 von 33 Antworten gespeichert");
    await expect(row("Frage 1 Nicht bestätigt")).toBeDisabled();
    await expect(submit).toBeDisabled();

    allowSave = true;
    const replay = apiResponse(page, savePath, "PUT");
    await page
      .getByRole("button", {
        name: "Speicherung erneut versuchen",
        exact: true,
      })
      .click();
    const recovered = await replay;
    expect(recovered.status()).toBe(200);
    expect((await recovered.json()).revision).toBe(2);
    await expect(confirmed).toBeVisible();
    expect(writes).toEqual([writes[0], writes[0], writes[0]]);
    await expect(row("Frage 1 Gespeichert")).toBeVisible();
    await expect(row("Frage 5 Offen")).toHaveAttribute("aria-current", "step");
    await expect(overview).toContainText("1 von 33 Antworten gespeichert");
    await expect(submit).toBeEnabled();

    const stored = await privateRequest(page, "GET", root + "/runtime", {
      headers: scoped(owner, org),
    });
    expect(stored.status()).toBe(200);
    expect((await stored.json()).responses).toEqual([
      { binding_id: first.binding_id, revision: 2, payload: writes[0].payload },
    ]);
  } finally {
    await page.unroute(routePattern);
  }
});

test("Berlin shared outbox blocks stale-tab navigation and submission without reload until one exact retry", async ({
  page,
  context,
}) => {
  const { id, org } = await createPracticeAssignment(page);
  const owner = await keyboardCandidateLogin(page);
  const runtime = await startFromKeyboard(page, id);
  const attempt = runtime.attempt_id;
  const root = `${candidate}/exam-attempts/${attempt}`;
  const [first] = runtime.runtime_plan.modules[0].sections[0].tasks[0].items;
  const savePath = `${root}/responses/${first.binding_id}`;
  const confirmed = (tab) =>
    tab.getByRole("status").filter({
      hasText: "Alle Änderungen sind vom Server bestätigt.",
    });
  const overview = (tab) =>
    tab.locator("details").filter({ hasText: "Fragenübersicht" });
  const submit = (tab) =>
    tab.getByRole("button", { name: "Übung abgeben", exact: true });
  await expect(confirmed(page)).toBeVisible();
  const originalSave = apiResponse(page, savePath, "PUT");
  await page.getByRole("radio").first().focus();
  await page.keyboard.press("Space");
  expect((await originalSave).status()).toBe(200);
  await expect(confirmed(page)).toBeVisible();

  const other = await context.newPage();
  const transitions = [];
  other.on("request", (request) => {
    if (
      request.method() === "POST" &&
      [root + "/navigate", root + "/submit"].includes(
        new URL(request.url()).pathname,
      )
    )
      transitions.push(new URL(request.url()).pathname);
  });
  const writes = [];
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  let forward = false;
  await page.route(`**${savePath}`, async (route) => {
    writes.push(route.request().postDataJSON());
    if (forward) return route.continue();
    await held;
    await route.abort("connectionfailed");
  });
  try {
    await other.goto(`/candidate/exams/de-${attempt}`);
    await expect(confirmed(other)).toBeVisible();
    await overview(other).locator("summary").click();
    const navigate = apiResponse(other, root + "/navigate", "POST");
    await overview(other)
      .getByRole("button", { name: "Frage 5 Offen" })
      .click();
    expect((await navigate).status()).toBe(200);
    await expect(
      other.getByRole("heading", { name: "Frage 5 von 33" }),
    ).toBeFocused();
    transitions.length = 0;

    // Keep a third tab's UI stale to prove the action handler and shared lock,
    // even when notification and polling updates have not reached that tab.
    const stale = await context.newPage();
    const staleNavigation = await context.newPage();
    const staleFailed = await context.newPage();
    await holdPracticeObserver(stale);
    try {
      await stale.goto(`/candidate/exams/de-${attempt}`);
      await expect(confirmed(stale)).toBeVisible();
      // Open the modal before the replacement so final submission invokes its
      // own barrier instead of relying on the trigger's disabled appearance.
      await submit(stale).click();
      stale.on("request", (request) => {
        if (
          request.method() === "POST" &&
          [root + "/navigate", root + "/submit"].includes(
            new URL(request.url()).pathname,
          )
        )
          transitions.push(new URL(request.url()).pathname);
      });
      for (const tab of [staleNavigation, staleFailed]) {
        await holdPracticeObserver(tab);
        await tab.goto(`/candidate/exams/de-${attempt}`);
        await expect(confirmed(tab)).toBeVisible();
        tab.on("request", (request) => {
          if (
            request.method() === "POST" &&
            [root + "/navigate", root + "/submit"].includes(
              new URL(request.url()).pathname,
            )
          )
            transitions.push(new URL(request.url()).pathname);
        });
      }
      await submit(staleFailed).click();
      await page.bringToFront();
      const staged = page.waitForRequest(
        (request) =>
          request.method() === "PUT" &&
          new URL(request.url()).pathname === savePath,
      );
      await page.getByRole("radio").first().focus();
      await page.keyboard.press("ArrowDown");
      const operation = (await staged).postDataJSON();
      expect(operation.expected_revision).toBe(1);
      expect(operation.client_operation_id).toMatch(/^[a-f0-9-]{36}$/);
      await expect(rowFor(other, "Frage 1 Nicht bestätigt")).toBeVisible();
      await expect(rowFor(other, "Frage 5 Offen")).toHaveAttribute(
        "aria-current",
        "step",
      );
      await expect(overview(other)).toContainText(
        "0 von 33 Antworten gespeichert",
      );
      await expect(confirmed(other)).toHaveCount(0);
      await expect(submit(other)).toBeDisabled();
      await expect(
        other.getByRole("button", { name: "Nächste Frage" }),
      ).toBeDisabled();
      await stale.getByRole("button", { name: "Endgültig abgeben" }).click();
      await expect(stale.locator("main").getByRole("alert")).toHaveText(
        "Synchronisieren Sie Ihre Antworten vor der Abgabe.",
      );
      await expect(confirmed(stale)).toHaveCount(0);
      await expect(submit(stale)).toBeDisabled();
      await staleNavigation
        .getByRole("button", { name: "Nächste Frage" })
        .click();
      await expect(
        staleNavigation.locator("main").getByRole("alert"),
      ).toContainText("bevor Sie die Frage wechseln");
      await expect(confirmed(staleNavigation)).toHaveCount(0);
      await expect(submit(staleNavigation)).toBeDisabled();
      expect(transitions).toEqual([]);

      release();
      await expect(
        page
          .getByRole("status")
          .filter({ hasText: "Speicherung nicht bestätigt" }),
      ).toBeVisible();
      await expect(submit(other)).toBeDisabled();
      // On failure the stale tab can acquire the lock, but IDB still denies it.
      await staleFailed
        .getByRole("button", { name: "Endgültig abgeben" })
        .click();
      await expect(staleFailed.locator("main").getByRole("alert")).toHaveText(
        "Synchronisieren Sie Ihre Antworten vor der Abgabe.",
      );
      await expect(confirmed(staleFailed)).toHaveCount(0);
      await expect(submit(staleFailed)).toBeDisabled();
      expect(transitions).toEqual([]);
      expect(writes).toEqual([operation]);
      const beforeRetry = writes.length;
      forward = true;
      const retry = apiResponse(page, savePath, "PUT");
      await page
        .getByRole("button", {
          name: "Speicherung erneut versuchen",
          exact: true,
        })
        .click();
      const response = await retry;
      expect(response.status()).toBe(200);
      expect((await response.json()).revision).toBe(2);
      await expect(confirmed(page)).toBeVisible();
      expect(writes).toHaveLength(beforeRetry + 1);
      expect(writes.at(-1)).toEqual(operation);
      await expect(rowFor(other, "Frage 1 Gespeichert")).toBeVisible();
      await expect(rowFor(other, "Frage 5 Offen")).toHaveAttribute(
        "aria-current",
        "step",
      );
      await expect(overview(other)).toContainText(
        "1 von 33 Antworten gespeichert",
      );
      await expect(submit(other)).toBeEnabled();
      const stored = await privateRequest(other, "GET", root + "/runtime", {
        headers: scoped(owner, org),
      });
      expect((await stored.json()).responses).toEqual([
        {
          binding_id: first.binding_id,
          revision: 2,
          payload: operation.payload,
        },
      ]);
      let releaseSubmission;
      const submissionHeld = new Promise((resolve) => {
        releaseSubmission = resolve;
      });
      await other.route(`**${root}/submit`, async (route) => {
        await submissionHeld;
        await route.continue();
      });
      const submitting = other.waitForRequest(
        (request) =>
          request.method() === "POST" &&
          new URL(request.url()).pathname === root + "/submit",
      );
      const submitted = apiResponse(other, root + "/submit", "POST");
      try {
        await submit(other).click();
        await other.getByRole("button", { name: "Endgültig abgeben" }).click();
        await submitting;
        await expect(page.getByRole("radio").first()).toHaveAttribute(
          "aria-disabled",
          "true",
        );
        await page
          .getByRole("radio")
          .first()
          .evaluate((radio) => radio.click());
        await expect(page.getByRole("radio").first()).not.toBeChecked();
        expect(writes).toHaveLength(2);
      } finally {
        releaseSubmission();
      }
      expect((await submitted).status()).toBe(200);
      await expect(
        other.getByRole("heading", { name: "Übung abgegeben" }),
      ).toBeFocused();
      expect(transitions).toEqual([root + "/submit"]);
      await page.bringToFront();
      await expect(page.getByRole("radio").first()).toBeDisabled();
    } finally {
      await stale.close();
      await staleNavigation.close();
      await staleFailed.close();
    }
  } finally {
    release();
    await page.unroute(`**${savePath}`);
    await context.setOffline(false);
    await other.close();
  }

  function rowFor(tab, label) {
    return overview(tab).getByRole("button", { name: label, exact: true });
  }
});

test("narrow keyboard Berlin practice recovers lost acknowledgements and resolves a stale revision safely", async ({
  page,
  context,
}) => {
  const deadline = performance.now() + test.info().timeout;
  const { id, org } = await createPracticeAssignment(page);
  await page.setViewportSize({ width: 320, height: 830 });
  await expect(page.locator("body")).toBeVisible();
  const owner = await keyboardCandidateLogin(page);
  const runtime = await startFromKeyboard(page, id);
  const attempt = runtime.attempt_id;
  const root = `${candidate}/exam-attempts/${attempt}`;
  const [first, second] =
    runtime.runtime_plan.modules[0].sections[0].tasks[0].items;
  const mobileWidth = () =>
    page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  expect(await mobileWidth()).toBe(true);
  const answers = page.getByRole("radio");
  const retry = page.getByRole("button", {
    name: "Speicherung erneut versuchen",
  });
  const revision = (value) =>
    page.getByText(`Gespeicherte Antwortversion: ${value}`, { exact: true });
  const saveMessage = (text) =>
    page.getByRole("status").filter({ hasText: text });
  const confirmed = "Alle Änderungen sind vom Server bestätigt.";
  const saving = "Antwort wird gespeichert.";
  const saved = () => expect(saveMessage(confirmed)).toBeVisible();
  const wait = { timeout: 10_000 };
  await saved();

  const responsePath = `${root}/responses/${first.binding_id}`;
  const path = `**${responsePath}`;
  const answerWrite = (request) =>
    request.method() === "PUT" &&
    new URL(request.url()).pathname === responsePath;
  const matchesOperation = (operation) => (request) =>
    answerWrite(request) &&
    readReplayRequest(request).client_operation_id ===
      operation.client_operation_id;
  const observeWriteResult = (operation) =>
    page.waitForResponse(
      (response) => matchesOperation(operation)(response.request()),
      wait,
    );
  const observeWriteFailure = (operation) =>
    page.waitForEvent("requestfailed", {
      predicate: matchesOperation(operation),
      ...wait,
    });

  const generation = (request) =>
    request.headers()["x-prufai-writer-generation"];
  const witness = {};
  let originalGeneration;
  let original;
  let committed;
  let commitStatus;
  await page.route(path, async (route) => {
    original = readReplayRequest(route.request());
    originalGeneration = generation(route.request());
    const response = await callUpstream(route);
    committed = await readReplayResponse(response);
    commitStatus = response.status();
    await route.abort("connectionfailed");
  });
  await tabTo(page, answers.first());
  await page.keyboard.press("Space");
  await expect.poll(() => commitStatus, wait).toBe(200);
  expect(
    typeof original.client_operation_id === "string" &&
      original.client_operation_id.length > 0,
  ).toBe(true);
  expect(original.expected_revision === 0).toBe(true);
  expect(committed.revision === 1).toBe(true);
  await expect(retry).toBeEnabled();
  await expect(saveMessage("Speicherung nicht bestätigt")).toBeVisible();
  await expect(revision(0)).toBeVisible();
  await page.unroute(path);

  // Observe the first status at reload, even before Playwright can query the page.
  await page.addInitScript(
    ({ confirmed, saving }) => {
      const observer = new MutationObserver(() => {
        for (const status of document.querySelectorAll('[role="status"]')) {
          const label = status.textContent.trim();
          if (label === confirmed || label === saving) {
            window.firstPracticeSaveStatus = label;
            observer.disconnect();
            return;
          }
        }
      });
      observer.observe(document, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    },
    { confirmed, saving },
  );

  await page.addInitScript(watchReplay, {
    attempt,
    operation: original.client_operation_id,
    root,
    responsePath,
  });
  let releaseReplay;
  const replayHeld = new Promise((resolve) => {
    releaseReplay = resolve;
  });
  await page.route(path, async (route) => {
    await replayHeld;
    await route.continue();
  });
  try {
    // Register both witnesses before reload. Hold the actual PUT until the UI
    // has shown that outbox recovery is still pending.
    const replayRequest = page.waitForRequest(matchesOperation(original), wait);
    const replayResponse = observeWriteResult(original);
    const pendingProbe = Promise.all([replayRequest, page.reload()]).then(
      async () => {
        await expect(saveMessage(saving)).toBeVisible();
        await expect(saveMessage(confirmed)).toHaveCount(0);
        await expect(
          page.getByRole("button", { name: "Übung abgeben" }),
        ).toBeDisabled();
        expect(await page.evaluate(() => window.firstPracticeSaveStatus)).toBe(
          saving,
        );
        releaseReplay();
      },
    );
    const [request, response] = await Promise.all([
      replayRequest,
      replayResponse,
      pendingProbe,
    ]);
    const body = readReplayRequest(request);
    witness.operationEqual =
      body.client_operation_id === original.client_operation_id;
    witness.revisionEqual =
      body.expected_revision === original.expected_revision;
    witness.bodyEqual = replayEqual(body, original);
    if (originalGeneration && generation(request))
      witness.generationEqual = generation(request) === originalGeneration;
    witness.http = response.status();
    expect(witness.bodyEqual).toBe(true);
    expect(witness.generationEqual).toBe(true);
    expect(witness.http).toBe(200);
    expect(replayEqual(await readReplayResponse(response), committed)).toBe(
      true,
    );
  } finally {
    releaseReplay();
    await page.unroute(path);
  }
  await expect.poll(() => page.url().endsWith(attempt)).toBe(true);
  await confirmReplay(saved, page, witness, undefined, deadline);
  await expect(revision(1)).toBeVisible();
  await expect(answers.first()).toBeChecked();

  // The acknowledged operation is removed from the outbox. After the next
  // reload and completed reconciliation, the answer remains at revision one.
  let cleanReloadWrites = 0;
  const recordWrite = (request) => {
    if (answerWrite(request)) cleanReloadWrites += 1;
  };
  page.on("request", recordWrite);
  try {
    await page.reload();
    await saved();
    expect(await page.evaluate(() => window.firstPracticeSaveStatus)).toBe(
      saving,
    );
    expect(cleanReloadWrites).toBe(0);
  } finally {
    page.off("request", recordWrite);
  }
  const persisted = await privateRequest(page, "GET", root + "/runtime", {
    headers: scoped(owner, org),
  });
  expect(persisted.status()).toBe(200);
  expect(
    replayEqual((await readReplayResponse(persisted)).responses, [
      { binding_id: first.binding_id, revision: 1, payload: committed.payload },
    ]),
  ).toBe(true);
  await expect(revision(1)).toBeVisible();
  await expect(answers.first()).toBeChecked();

  // Drop the next write and its automatic replay before they reach the server.
  // A keyboard retry must still send the original operation and revision.
  let dropped;
  let forward = false;
  await page.route(path, async (route) => {
    if (!forward) {
      dropped ??= readReplayRequest(route.request());
      await route.abort("connectionfailed");
    } else {
      await route.continue();
    }
  });
  try {
    await answers.first().focus();
    await page.keyboard.press("ArrowDown");
    await expect(retry).toBeEnabled();
    expect(dropped.expected_revision === 1).toBe(true);
    const [failedReplay] = await Promise.all([
      observeWriteFailure(dropped),
      page.reload(),
    ]);
    expect(replayEqual(readReplayRequest(failedReplay), dropped)).toBe(true);
    await expect(saveMessage("Speicherung nicht bestätigt")).toBeVisible();
    await expect(saveMessage(confirmed)).toHaveCount(0);
    await expect(revision(1)).toBeVisible();
    const overview = page
      .locator("details")
      .filter({ hasText: "Fragenübersicht" });
    const summary = overview.locator("summary");
    await summary.click();
    await expect(
      overview.getByRole("button", { name: "Frage 1 Nicht bestätigt" }),
    ).toBeVisible();
    await expect(
      overview.getByRole("button", { name: "Frage 1 Gespeichert" }),
    ).toHaveCount(0);
    await expect(
      overview.getByRole("button", { name: "Frage 2 Offen" }),
    ).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Übung abgeben" }),
    ).toBeDisabled();
    await summary.click();
    await tabTo(page, retry);
    forward = true;
    const [manualResponse] = await Promise.all([
      observeWriteResult(dropped),
      page.keyboard.press("Enter"),
    ]);
    expect(
      replayEqual(readReplayRequest(manualResponse.request()), dropped),
    ).toBe(true);
    expect(manualResponse.status()).toBe(200);
    expect((await readReplayResponse(manualResponse)).revision === 2).toBe(
      true,
    );
    await saved();
    await expect(revision(2)).toBeVisible();
    await expect(answers.nth(1)).toBeChecked();
    await summary.click();
    await expect(
      overview.getByRole("button", { name: "Frage 1 Gespeichert" }),
    ).toBeVisible();
    await summary.click();
  } finally {
    await page.unroute(path);
  }

  // Hold the observer stale at revision 2 to preserve the real server's
  // revision-conflict rejection when another tab creates revision 3.
  const secondTab = await context.newPage();
  await holdPracticeObserver(secondTab);
  await secondTab.goto(`/candidate/exams/${attempt}`);
  const tabAnswers = secondTab.getByRole("radio");
  await expect(tabAnswers.nth(1)).toBeChecked();
  await expect(
    secondTab.getByText("Gespeicherte Antwortversion: 2"),
  ).toBeVisible();
  await expect(tabAnswers.nth(1)).toBeEnabled();
  await page.bringToFront();
  await answers.nth(1).focus();
  await page.keyboard.press("ArrowDown");
  await expect(revision(3)).toBeVisible();
  await tabAnswers.nth(1).focus();
  await secondTab.keyboard.press("ArrowUp");
  const serverAnswer = secondTab.getByRole("button", {
    name: "Bestätigte Antwort laden",
  });
  await expect(serverAnswer).toBeEnabled();
  await expect(
    secondTab
      .getByRole("status")
      .filter({ hasText: "Eine neuere Antwort liegt auf dem Server" }),
  ).toBeVisible();
  await tabTo(secondTab, serverAnswer);
  await secondTab.keyboard.press("Enter");
  await expect(tabAnswers.nth(2)).toBeChecked();
  await expect(
    secondTab.getByText("Gespeicherte Antwortversion: 3"),
  ).toBeVisible();
  await secondTab.close();
  await page.bringToFront();

  const trigger = page.getByRole("button", { name: "Übung abgeben" });
  await expect(trigger).toBeEnabled();
  await tabTo(page, trigger);
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", {
    name: "Möchten Sie die Übung abgeben?",
  });
  await expect(
    dialog.getByRole("button", { name: "Weiter bearbeiten" }),
  ).toBeFocused();
  expect(await mobileWidth()).toBe(true);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await tabTo(
    page,
    dialog.getByRole("button", { name: "Erste unbeantwortete Frage" }),
  );
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Frage 2 von 33" }),
  ).toBeFocused();

  // Queue a response while genuinely offline. No successful API response is mocked.
  await saved();
  await context.setOffline(true);
  await expect(
    page.getByRole("status").filter({ hasText: "Verbindung unterbrochen" }),
  ).toBeVisible();
  await tabTo(page, answers.first());
  await page.keyboard.press("Space");
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Offline. Diese Antwort wartet" }),
  ).toBeVisible();
  await expect(trigger).toBeDisabled();
  await context.setOffline(false);
  await expect(revision(1)).toBeVisible();
  await saved();
  await expect(page.getByRole("radio").first()).toBeChecked();
  await restartOwnedApi();
  await page.close();
  page = await context.newPage();
  await page.setViewportSize({ width: 320, height: 830 });
  await page.goto(`/candidate/exams/${attempt}`);
  await expect(
    page.getByRole("heading", { name: "Frage 2 von 33" }),
  ).toBeVisible();
  await expect(page.getByRole("radio").first()).toBeChecked();
  await saved();

  // Withhold the acknowledgement after the real API commits, until the
  // candidate's bounded request times out. The subsequent GET must recover it.
  let releaseRoute;
  const waiting = new Promise((resolve) => {
    releaseRoute = resolve;
  });
  let posted;
  const submission = new Promise((resolve) => {
    posted = resolve;
  });
  await page.route("**/submit", async (route) => {
    const response = await callUpstream(route);
    posted(response.status());
    await waiting;
    await route.abort("timedout").catch(() => undefined);
  });
  try {
    await tabTo(page, page.getByRole("button", { name: "Übung abgeben" }));
    await page.keyboard.press("Enter");
    await tabTo(
      page,
      page
        .getByRole("dialog")
        .getByRole("button", { name: "Endgültig abgeben" }),
    );
    await page.keyboard.press("Enter");
    expect(await submission).toBe(200);
    const confirmation = page.getByRole("heading", {
      name: "Übung abgegeben",
    });
    await expect(confirmation).toBeFocused({ timeout: 15_000 });
  } finally {
    releaseRoute();
    await page.unroute("**/submit");
  }
  const headers = scoped(owner, org);
  const repeated = await privateRequest(page, "POST", root + "/submit", {
    headers,
  });
  expect(repeated.status()).toBe(200);
  const submitted = await readReplayResponse(repeated);
  expect(submitted.status === "SUBMITTED" && submitted.id === attempt).toBe(
    true,
  );
  const ending = await privateRequest(page, "GET", root + "/runtime", {
    headers,
  });
  expect(ending.status()).toBe(200);
  const responses = (await readReplayResponse(ending)).responses;
  expect(Array.isArray(responses) && responses.length === 2).toBe(true);
  expect(
    responses.find((answer) => answer.binding_id === second.binding_id)
      ?.revision === 1,
  ).toBe(true);
  const result = await privateRequest(
    page,
    "GET",
    root + "/lid-practice-result",
    { headers },
  );
  expect(result.status()).toBe(404);
  await expect(
    page.getByRole("status").filter({ hasText: "reviews and releases" }),
  ).toBeVisible();
  await tabTo(
    page,
    page.getByRole("link", { name: "Zurück zu meinen Prüfungen" }),
  );
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/candidate$/);
  const signOut = page.getByRole("button", { name: /Abmelden|Sign out/ });
  await tabTo(page, signOut);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/(anmelden|login)$/);
});

test("server deadline rejects a queued Berlin answer reconnected after time expires", async ({
  page,
  context,
}) => {
  const { id, org } = await createPracticeAssignment(page);
  const owner = await keyboardCandidateLogin(page);
  const { attempt_id: attempt } = await startFromKeyboard(page, id, 20);
  const clock = page.locator("time[datetime]");
  await expect(clock).toHaveAttribute("datetime", /^PT(?:[1-9]|1\d|20)S$/);
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
  ).toBeVisible();
  const root = `${candidate}/exam-attempts/${attempt}`;
  const current = await privateRequest(page, "GET", root + "/runtime", {
    headers: scoped(owner, org),
  });
  expect(current.status()).toBe(200);
  const runtime = await current.json();
  const first = runtime.runtime_plan.modules[0].sections[0].tasks[0].items[0];
  await context.setOffline(true);
  await tabTo(page, page.getByRole("radio").first());
  await page.keyboard.press("Space");
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Offline. Diese Antwort wartet" }),
  ).toBeVisible();
  // Let the actual persisted deadline pass while the browser is offline.
  // The offline timer must never turn an unconfirmed answer into a saved one.
  await expect(clock).toHaveAttribute("datetime", "PT0S", { timeout: 25_000 });
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Offline. Diese Antwort wartet" }),
  ).toBeVisible();
  const rejected = apiResponse(page, `/responses/${first.binding_id}`, "PUT");
  await context.setOffline(false);
  expect((await rejected).status()).toBe(409);
  await expect(
    page.getByRole("region", { name: "Prüfungszeit abgelaufen" }),
  ).toBeVisible();
  await expect(page.getByRole("radio").first()).not.toBeChecked();
  await expect(page.getByRole("radio").first()).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Übung abgeben" }),
  ).toBeDisabled();
  const state = await privateRequest(page, "GET", root + "/runtime", {
    headers: scoped(owner, org),
  });
  expect(state.status()).toBe(200);
  const final = await state.json();
  expect(final.status).toBe("EXPIRED");
  expect(final.responses.length).toBe(0);

  // Prepare another attempt in the same private Berlin fixture and submit
  // before its actual deadline. The server records the final timestamp.
  await page.getByRole("link", { name: "Zurück zu meinen Prüfungen" }).click();
  await expect(page).toHaveURL(/\/candidate$/);
  const logoutResponse = apiResponse(page, "/api/v1/auth/logout", "POST");
  await page.getByRole("button", { name: /Abmelden|Sign out/ }).click();
  expect((await logoutResponse).status()).toBe(204);
  const next = await createPracticeAssignment(page);
  await keyboardCandidateLogin(page);
  const started = await startFromKeyboard(page, next.id, 20);
  await expect(clock).toHaveAttribute("datetime", /^PT(?:[1-9]|1\d|20)S$/);
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
  ).toBeVisible();
  const submit = apiResponse(
    page,
    `/exam-attempts/${started.attempt_id}/submit`,
    "POST",
  );
  await page.getByRole("button", { name: "Übung abgeben" }).click();
  await page.getByRole("button", { name: "Endgültig abgeben" }).click();
  const reply = await submit;
  expect(reply.status()).toBe(200);
  const confirmed = await reply.json();
  const timeLeft =
    Date.parse(confirmed.deadline_at) - Date.parse(confirmed.submitted_at);
  expect(timeLeft > 0 && timeLeft <= 20_000).toBe(true);
});

test("Berlin pilot restricts role workspaces and withdraws exact results despite stale responses", async ({
  page,
  browser,
}) => {
  const { org, id } = await createPracticeAssignment(page);
  const institution = `/api/v1/organisations/${org}`;
  const unrestricted = await login(page, adminEmail);
  expect(unrestricted.profile.v1_pilot_profile).toBe("DISABLED");
  const options = await privateRequest(
    page,
    "GET",
    `${institution}/exam-assignment-options`,
    {
      headers: scoped(unrestricted, org),
    },
  );
  expect(options.status()).toBe(200);
  const original = await options.json();
  const other = original.exam_versions.find((version) => !version.lid_practice);
  const candidateId = original.candidates.find(
    (row) => row.display_name === "Demo Candidate",
  )?.id;
  expect(Boolean(other && candidateId)).toBe(true);
  await logout(page);

  const operatorPage = await browser.newPage({
    baseURL: process.env.PRUFAI_E2E_BASE_URL,
  });
  const outsiderPage = await browser.newPage({
    baseURL: process.env.PRUFAI_E2E_BASE_URL,
  });
  const scorePage = await browser.newPage({
    baseURL: process.env.PRUFAI_E2E_BASE_URL,
  });
  try {
    await restartOwnedApi("BERLIN_LID_SYNTHETIC");
    const platform = await login(page, platformEmail);
    expect(platform.profile.v1_pilot_profile).toBe("BERLIN_LID_SYNTHETIC");
    await expect(
      page.getByRole("link", { name: "Berlin LiD blueprint", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "AI operations" })).toHaveCount(
      0,
    );
    await page
      .getByRole("link", { name: "Berlin LiD blueprint", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Leben in Deutschland blueprint" }),
    ).toBeVisible();
    await page.goto("/control-center/ai-operations");
    await expect(
      page.getByRole("heading", { name: "Access restricted" }),
    ).toBeVisible();
    const denied = await privateRequest(
      page,
      "POST",
      `/api/v1/platform/ai/workflow-versions/${randomUUID()}/run`,
      {
        headers: headers(platform),
        data: { request_id: randomUUID() },
      },
    );
    expect(denied.status()).toBe(403);
    expect(await denied.json()).toEqual({ detail: "PILOT_SCOPE_DENIED" });
    const classified = await privateRequest(
      page,
      "POST",
      `/api/v1/platform/exams/${other.exam_id}/versions`,
      {
        headers: scoped(platform, org),
        data: { classification: "OFFICIAL_CERTIFICATION" },
      },
    );
    expect(classified.status()).toBe(403);
    expect(await classified.json()).toEqual({ detail: "PILOT_SCOPE_DENIED" });
    await logout(page);

    const operator = await login(operatorPage, adminEmail);
    await expect(
      operatorPage.getByRole("link", { name: "Writing review" }),
    ).toHaveCount(0);
    await operatorPage.goto("/institution/speaking-reviews");
    await expect(
      operatorPage.getByRole("heading", { name: "Access restricted" }),
    ).toBeVisible();
    const forbidden = await privateRequest(
      operatorPage,
      "POST",
      `${institution}/exam-assignments`,
      {
        headers: scoped(operator, org),
        data: { candidate_user_id: candidateId, exam_version_id: other.id },
      },
    );
    expect(forbidden.status()).toBe(403);
    expect(await forbidden.json()).toEqual({ detail: "PILOT_SCOPE_DENIED" });
    const available = await privateRequest(
      operatorPage,
      "GET",
      `${institution}/exam-assignment-options`,
      { headers: scoped(operator, org) },
    );
    const offered = (await available.json()).exam_versions;
    expect(
      offered.length > 0 && offered.every((exam) => exam.lid_practice),
    ).toBe(true);

    const owner = await login(page, candidateEmail);
    const choice = await privateRequest(
      page,
      "POST",
      `${candidate}/exam-assignments/${id}/attempts`,
      {
        headers: scoped(owner, org),
        data: { bundesland: "DE-BY" },
      },
    );
    expect(choice.status()).toBe(403);
    expect(await choice.json()).toEqual({ detail: "PILOT_SCOPE_DENIED" });
    const runtime = await startFromKeyboard(page, id);
    const attempt = runtime.attempt_id;
    const attemptPath = `${candidate}/exam-attempts/${attempt}`;
    const first = runtime.runtime_plan.modules[0].sections[0].tasks[0].items[0];
    const audio = await privateRequest(
      page,
      "POST",
      `${candidate}/attempts/${attempt}/items/${first.binding_id}/audio-recordings`,
      { headers: scoped(owner, org) },
    );
    expect(audio.status()).toBe(403);
    expect(await audio.json()).toEqual({ detail: "PILOT_SCOPE_DENIED" });
    const answered = await privateRequest(
      page,
      "PUT",
      `${attemptPath}/responses/${first.binding_id}`,
      {
        headers: scoped(owner, org),
        data: {
          client_operation_id: randomUUID(),
          expected_revision: 0,
          payload: { option_id: first.content.options[0].option_id },
        },
      },
    );
    expect(answered.status()).toBe(200);
    expect(
      (
        await privateRequest(page, "POST", `${attemptPath}/submit`, {
          headers: scoped(owner, org),
        })
      ).status(),
    ).toBe(200);
    const scored = await privateRequest(
      operatorPage,
      "POST",
      `${institution}/exam-attempts/${attempt}/score`,
      { headers: scoped(operator, org) },
    );
    expect(scored.status()).toBe(200);
    const scoringRun = await scored.json();
    expect(scoringRun.status).toBe("COMPLETED");
    const rows = await privateRequest(
      operatorPage,
      "GET",
      `${institution}/exam-assignments`,
      { headers: scoped(operator, org) },
    );
    const assignment = (await rows.json()).find((row) => row.id === id);
    const result = assignment.attempts.find((row) => row.id === attempt).result;
    const canonicalVersions = await privateRequest(
      operatorPage,
      "GET",
      `${institution}/results/${result.id}/versions`,
      { headers: scoped(operator, org) },
    );
    expect(canonicalVersions.status()).toBe(200);
    const version = (await canonicalVersions.json()).find(
      (row) => row.result_version_id === result.version_id,
    );
    expect(version).toMatchObject({
      attempt_id: attempt,
      scoring_run_id: scoringRun.id,
      status: "REVIEW_REQUIRED",
      outcome: "UNDETERMINED",
      review: null,
      checksum: result.checksum,
      response_set_checksum: scoringRun.response_set_checksum,
      scoring_run_checksum: scoringRun.checksum,
    });
    expect(result.scoring_run_id).toBe(scoringRun.id);
    const legacy = `${candidate}/results/${result.id}`;
    const releaseAction = `${institution}/result-versions/${result.version_id}`;
    const ownerRequest = (method, path, data) =>
      privateRequest(page, method, path, { headers: scoped(owner, org), data });
    const staff = (method, path, data) =>
      privateRequest(operatorPage, method, path, {
        headers: scoped(operator, org),
        data,
      });
    expect((await ownerRequest("GET", legacy)).status()).toBe(404);
    expect(
      (
        await ownerRequest("GET", `${attemptPath}/lid-practice-result/status`)
      ).status(),
    ).toBe(404);
    expect(
      (await ownerRequest("POST", `${releaseAction}/approve`)).status(),
    ).toBe(403);
    expect(
      (
        await ownerRequest("POST", `${releaseAction}/release`, {
          operation_id: randomUUID(),
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await staff("POST", `${releaseAction}/release`, {
          operation_id: randomUUID(),
        })
      ).status(),
    ).toBe(409);
    const afterDenial = await staff(
      "GET",
      `${institution}/results/${result.id}/versions`,
    );
    expect(afterDenial.status()).toBe(200);
    expect(
      (await afterDenial.json()).find(
        (row) => row.result_version_id === result.version_id,
      ),
    ).toEqual(version);
    expect(
      (await staff("POST", `${releaseAction}/request-review`)).status(),
    ).toBe(200);
    expect((await staff("POST", `${releaseAction}/approve`)).status()).toBe(
      200,
    );
    const releaseInput = { operation_id: randomUUID() };
    const released = await staff(
      "POST",
      `${releaseAction}/release`,
      releaseInput,
    );
    expect(released.status()).toBe(200);
    const { release_id: releaseId } = await released.json();
    expect(
      (
        await (
          await staff("POST", `${releaseAction}/release`, releaseInput)
        ).json()
      ).release_id,
    ).toBe(releaseId);
    expect(
      (
        await staff(
          "POST",
          `${institution}/releases/${releaseId}/certificate?authorization_id=${randomUUID()}`,
          { operation_id: randomUUID() },
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await staff("POST", `${institution}/releases/${releaseId}/statement`, {
          operation_id: randomUUID(),
        })
      ).status(),
    ).toBe(200);
    expect((await ownerRequest("GET", legacy)).status()).toBe(200);

    const outsider = await login(
      outsiderPage,
      "speaking.outsider@demo.prufai.local",
    );
    const outside = outsider.profile.memberships[0].organisation_id;
    expect(outside).not.toBe(org);
    await outsiderPage.goto(`/candidate/results/releases/${releaseId}`);
    await expect(
      outsiderPage.getByText("release not found", { exact: true }),
    ).toBeVisible();
    for (const path of [
      legacy,
      `${candidate}/releases/${releaseId}/statement`,
    ]) {
      expect(
        (
          await privateRequest(outsiderPage, "GET", path, {
            headers: scoped(outsider, outside),
          })
        ).status(),
      ).toBe(404);
    }

    await page.goto(`/candidate/exams/${attempt}`);
    const preview = page.getByRole("region", { name: "LiD practice result" });
    await expect(preview).toContainText("answers correct");
    await login(scorePage, candidateEmail);
    const releasePage = `/candidate/results/releases/${releaseId}`;
    await scorePage.goto(releasePage);
    await expect(
      scorePage.getByRole("heading", { name: "Released score" }),
    ).toBeVisible();
    await expect(
      scorePage.getByText("Statement issued:", { exact: false }),
    ).toBeVisible();
    await scorePage.context().setOffline(true);
    await expect(
      scorePage.getByRole("heading", { name: "Released score" }),
    ).toHaveCount(0);
    await expect(
      scorePage.getByText("Statement issued:", { exact: false }),
    ).toHaveCount(0);

    // Keep the existing authenticated tab open across the deployment stop.
    await restartOwnedApi("BERLIN_LID_LOCKED");
    await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
    await expect(preview).not.toContainText("answers correct");
    expect((await ownerRequest("GET", legacy)).status()).toBe(404);

    await restartOwnedApi("BERLIN_LID_SYNTHETIC");
    await page.reload();
    await expect(preview).toContainText("answers correct");

    // Hold an actual authorized API response across revocation. The browser
    // must check the current release before it renders the delayed outcome.
    let resume;
    const gate = new Promise((resolve) => {
      resume = resolve;
    });
    let captured = false;
    await page.route(`**${attemptPath}/lid-practice-result`, async (route) => {
      const snapshot = await callUpstream(route);
      captured = snapshot.status() === 200;
      await gate;
      await route.fulfill({ response: snapshot });
    });
    try {
      await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
      await expect.poll(() => captured).toBe(true);
      await expect(preview).not.toContainText("answers correct");
      const revoke = {
        reason: "Synthetic confidentiality regression",
        operation_id: randomUUID(),
      };
      const action = `${institution}/releases/${releaseId}/revoke`;
      const [revoked, repeated] = [
        await staff("POST", action, revoke),
        await staff("POST", action, revoke),
      ];
      expect(revoked.status()).toBe(200);
      expect(repeated.status()).toBe(200);
      expect(await revoked.json()).toEqual(await repeated.json());
    } finally {
      resume();
    }
    await expect(preview).toContainText("bestätigter Freigabe");
    await expect(preview).not.toContainText("answers correct");
    const stale = await ownerRequest("GET", legacy);
    expect(stale.status()).toBe(404);
    expect(stale.headers()["cache-control"]).toContain("no-store");
    expect(
      (
        await ownerRequest(
          "GET",
          `${candidate}/releases/${releaseId}/statement`,
        )
      ).status(),
    ).toBe(404);
    await scorePage.context().setOffline(false);
    await scorePage.reload();
    await expect(
      scorePage.locator("p").filter({ hasText: /^Effective status: REVOKED$/ }),
    ).toContainText("REVOKED");
    await expect(
      scorePage.getByRole("heading", { name: "Released score" }),
    ).toHaveCount(0);
    await expect(
      scorePage.getByText("Statement issued:", { exact: false }),
    ).toHaveCount(0);
    await page.unroute(`**${attemptPath}/lid-practice-result`);
    await page.reload();
    await expect(preview).toContainText("reviews and releases");
    await expect(preview).not.toContainText("answers correct");
    await logout(page);
    await login(page, "history@demo.prufai.local");
    await page.goto(`/candidate/exams/${attempt}`);
    await expect(
      page.getByRole("region", { name: "LiD practice result" }),
    ).toHaveCount(0);
    await expect(page.getByText("answers correct")).toHaveCount(0);
  } finally {
    await Promise.all([
      operatorPage.close(),
      outsiderPage.close(),
      scorePage.close(),
    ]);
    await restartOwnedApi();
  }
});

test("Berlin localized routes announce German loading and recover from the initial runtime outage", async ({
  page,
}) => {
  const { id } = await createPracticeAssignment(page);
  await keyboardCandidateLogin(page);
  const runtime = await startFromKeyboard(page, id);
  const root = `${candidate}/exam-attempts/${runtime.attempt_id}`;
  const pattern = `**${root}/runtime`;
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const called = page.waitForRequest(
    (request) => new URL(request.url()).pathname === root + "/runtime",
  );
  const failed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === root + "/runtime" &&
      response.status() === 503,
  );
  // Keep the dependency unavailable through the assertion. A single-use route
  // can be consumed by an earlier view's in-flight reconciliation request.
  await page.route(pattern, async (route) => {
    await pending;
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ detail: "SERVICE_UNAVAILABLE" }),
    });
  });
  try {
    await page.goto(`/candidate/exams/de-${runtime.attempt_id}`, {
      waitUntil: "domcontentloaded",
    });
    await called;
    const loading = page
      .getByRole("status")
      .filter({ hasText: "Übung wird geladen…" });
    await expect(loading).toBeVisible();
    await expect(page.locator("main")).toHaveAttribute("lang", "de");
    await auditPracticeState(page, "initial-loading");
    await expect(page.getByText("Loading exam…", { exact: true })).toHaveCount(
      0,
    );
  } finally {
    release();
  }
  await failed;
  await expect(
    page.getByRole("heading", { name: "Übung nicht verfügbar" }),
  ).toBeVisible();
  await expect(page.locator("main").getByRole("alert")).toHaveAttribute(
    "lang",
    "de",
  );
  await expect(page.locator("main").getByRole("alert")).toHaveText(
    "Die Übung ist vorübergehend nicht erreichbar. Prüfen Sie die Verbindung und versuchen Sie es erneut.",
  );
  await expect(
    page.getByRole("link", { name: "Zurück zu meinen Prüfungen" }),
  ).toBeVisible();
  await auditPracticeState(page, "runtime-outage");
  await page.unroute(pattern);
  await page.getByRole("button", { name: "Erneut versuchen" }).click();
  await expect(
    page.getByRole("heading", { name: "Frage 1 von 33" }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
  ).toBeVisible();
});

async function practiceBarrierScope(page, identity) {
  const response = await privateRequest(page, "GET", "/api/v1/auth/me", {
    headers: headers(identity),
  });
  expect(response.status()).toBe(200);
  const profile = await response.json();
  return {
    userId: profile.id,
    organisationId: demoOrganisation({ profile }),
    identity,
  };
}

async function holdPracticeBarrier(page, scope, attemptId) {
  return page.evaluate(
    async ({ userId, organisationId, attemptId }) => {
      if (!navigator.locks || window.practiceTestBarrier)
        throw new Error("Synthetic attempt barrier is unavailable.");
      const name = `prufai-candidate-runtime-v2:${encodeURIComponent(userId)}:${encodeURIComponent(organisationId)}`;
      const state = { release: null, completion: null };
      window.practiceTestBarrier = state;
      let ready, failed;
      const acquired = new Promise((resolve, reject) => {
        ready = resolve;
        failed = reject;
      });
      state.completion = navigator.locks.request(
        `${name}:attempt:${encodeURIComponent(attemptId)}`,
        { signal: AbortSignal.timeout(10_000) },
        async () => {
          // Queue behind real reconciliation, then inspect only this account's
          // existing v5 database. Never create, upgrade or rewrite test data.
          const existing = (await indexedDB.databases()).find(
            (database) => database.name === name,
          );
          if (existing?.version !== 5)
            throw new Error("Synthetic scoped outbox was not initialized.");
          const database = await new Promise((resolve, reject) => {
            const request = indexedDB.open(name, 5);
            request.onupgradeneeded = () => request.transaction.abort();
            request.onerror = () =>
              reject(new Error("Synthetic outbox read failed."));
            request.onsuccess = () => resolve(request.result);
          });
          let observation;
          try {
            const transaction = database.transaction(
              ["response-outbox", "submission-fences", "writer-identities"],
              "readonly",
            );
            const read = (store, method, key) =>
              new Promise((resolve, reject) => {
                const request =
                  key === undefined
                    ? transaction.objectStore(store)[method]()
                    : transaction.objectStore(store)[method](key);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () =>
                  reject(new Error("Synthetic barrier read failed."));
              });
            const [operations, fenceKey, writerId] = await Promise.all([
              read("response-outbox", "getAll"),
              read("submission-fences", "getKey", attemptId),
              read("writer-identities", "get", attemptId),
            ]);
            observation = {
              outboxCount: operations.filter(
                (operation) => operation.attemptId === attemptId,
              ).length,
              fencePresent: fenceKey !== undefined,
              writerId,
            };
          } finally {
            database.close();
          }
          await new Promise((release) => {
            state.release = release;
            ready(observation);
          });
        },
      );
      // Keep transport/storage exceptions out of the test's diagnostics.
      state.completion.catch(() =>
        failed(new Error("Synthetic attempt barrier did not become ready.")),
      );
      return acquired;
    },
    { userId: scope.userId, organisationId: scope.organisationId, attemptId },
  );
}

async function releasePracticeBarrier(page) {
  if (page.isClosed()) return;
  await page.evaluate(async () => {
    const state = window.practiceTestBarrier;
    if (!state) return;
    state.release?.();
    try {
      await state.completion;
    } finally {
      if (window.practiceTestBarrier === state)
        delete window.practiceTestBarrier;
    }
  });
}

async function practiceAuthoritativeReady(page, scope, runtime) {
  await practiceConfirmed(page);
  await expect(
    page.getByRole("status").filter({
      hasText: "Die Bearbeitung ist für diesen Browser freigegeben.",
    }),
  ).toBeVisible();
  const barrier = await holdPracticeBarrier(page, scope, runtime.attempt_id);
  try {
    expect(barrier.outboxCount).toBe(0);
    expect(barrier.fencePresent).toBe(false);
    expect(
      typeof barrier.writerId === "string" && Boolean(barrier.writerId),
    ).toBe(true);
    const root = `${candidate}/exam-attempts/${runtime.attempt_id}`;
    const writer = await privateRequest(page, "GET", root + "/writer", {
      headers: {
        ...scoped(scope.identity, scope.organisationId),
        "X-PrufAI-Writer-ID": barrier.writerId,
      },
    });
    expect(writer.status()).toBe(200);
    const authority = await writer.json();
    expect({
      owned: authority.owned,
      status: authority.status,
      generation: authority.generation,
    }).toEqual({
      owned: true,
      status: "IN_PROGRESS",
      generation: runtime.writer.generation,
    });
    const response = await privateRequest(page, "GET", root + "/runtime", {
      headers: scoped(scope.identity, scope.organisationId),
    });
    expect(response.status()).toBe(200);
    const verified = await response.json();
    expect(verified.attempt_id).toBe(runtime.attempt_id);
    expect(verified.status).toBe("IN_PROGRESS");
    expect(verified.writer.generation).toBe(authority.generation);
    expect(verified.runtime_plan_checksum).toBe(runtime.runtime_plan_checksum);
  } finally {
    await releasePracticeBarrier(page);
  }
  await practiceConfirmed(page);
}

test("Berlin transition barriers fail closed on shared-storage reads and unavailable locks", async ({
  page,
  context,
}) => {
  const { id } = await createPracticeAssignment(page);
  const identity = await keyboardCandidateLogin(page);
  const runtime = await startFromKeyboard(page, id);
  const scope = await practiceBarrierScope(page, identity);
  // The setup runtime is unnecessary after preparation. Question focus alone
  // does not imply that its locked outbox reconciliation has finished.
  // The original 15-second confirmed-state timeout remains unexplained;
  // isolating this fixture does not retrospectively establish its cause.
  await practiceAuthoritativeReady(page, scope, runtime);
  await page.close();
  const root = `${candidate}/exam-attempts/${runtime.attempt_id}`;
  const blocked = [];
  const tab = await context.newPage();
  await tab.addInitScript(() => {
    const read = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (...args) {
      if (window.rejectOutboxRead && this.name === "response-outbox")
        throw new DOMException(
          "Synthetic storage failure",
          "InvalidStateError",
        );
      return read.apply(this, args);
    };
  });
  tab.on("request", (request) => {
    if (
      request.method() === "POST" &&
      [root + "/navigate", root + "/submit"].includes(
        new URL(request.url()).pathname,
      )
    )
      blocked.push(new URL(request.url()).pathname);
  });
  try {
    await tab.goto(`/candidate/exams/de-${runtime.attempt_id}`);
    await practiceAuthoritativeReady(tab, scope, runtime);
    await expect(
      tab
        .getByRole("status")
        .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
    ).toBeVisible();
    // The modal is already open when the shared read becomes unavailable.
    await tab.getByRole("button", { name: "Übung abgeben" }).click();
    await tab.evaluate(() => {
      window.rejectOutboxRead = true;
    });
    await tab.getByRole("button", { name: "Endgültig abgeben" }).click();
    await expect(tab.locator("main").getByRole("alert")).toHaveText(
      "Synchronisieren Sie Ihre Antworten vor der Abgabe.",
    );
    await expect(
      tab.getByRole("button", { name: "Übung abgeben" }),
    ).toBeDisabled();
    await expect(
      tab
        .getByRole("status")
        .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
    ).toHaveCount(0);
    expect(blocked).toEqual([]);
    await tab.evaluate(() => {
      window.rejectOutboxRead = false;
    });
    await expect(
      tab.getByRole("button", { name: "Übung abgeben" }),
    ).toBeEnabled();

    const requested = tab.waitForRequest(
      (request) => new URL(request.url()).pathname === root + "/runtime",
    );
    await tab.route(
      `**${root}/runtime`,
      async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    await tab.reload();
    await requested;
    await expect(
      tab
        .getByRole("status")
        .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
    ).toBeVisible();
    await tab.evaluate(() => {
      window.rejectOutboxRead = true;
    });
    await tab.getByRole("button", { name: "Nächste Frage" }).click();
    await expect(tab.locator("main").getByRole("alert")).toContainText(
      "bevor Sie die Frage wechseln",
    );
    expect(blocked).toEqual([]);
  } finally {
    await tab.close();
  }
  const unsupported = await context.newPage();
  try {
    await unsupported.addInitScript(() => {
      Object.defineProperty(navigator, "locks", { value: undefined });
    });
    await unsupported.goto(`/candidate/exams/de-${runtime.attempt_id}`);
    await expect(
      unsupported.getByRole("button", { name: "Übung abgeben" }),
    ).toBeDisabled();
    await expect(unsupported.getByRole("radio").first()).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await expect(
      unsupported
        .getByRole("status")
        .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
    ).toHaveCount(0);
  } finally {
    await unsupported.close();
  }
});

test("Berlin held attempt lock keeps startup read-only until explicit recovery", async ({
  page,
  context,
}) => {
  const { id } = await createPracticeAssignment(page);
  const identity = await keyboardCandidateLogin(page);
  const runtime = await startFromKeyboard(page, id);
  const scope = await practiceBarrierScope(page, identity);
  await practiceAuthoritativeReady(page, scope, runtime);
  const root = `${candidate}/exam-attempts/${runtime.attempt_id}`;
  const held = await holdPracticeBarrier(page, scope, runtime.attempt_id);
  expect(held.outboxCount).toBe(0);
  expect(held.fencePresent).toBe(false);
  const tab = await context.newPage();
  const transitions = [];
  const claims = [];
  tab.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (
      request.method() === "POST" &&
      [root + "/navigate", root + "/submit"].includes(path)
    )
      transitions.push(path);
    if (request.method() === "POST" && path === root + "/writer")
      claims.push(path);
  });
  try {
    const loading = apiResponse(tab, root + "/runtime");
    await tab.goto(`/candidate/exams/de-${runtime.attempt_id}`);
    const response = await loading;
    expect(response.status()).toBe(200);
    const loaded = await response.json();
    expect(loaded.status).toBe("IN_PROGRESS");
    expect(loaded.writer.generation).toBe(runtime.writer.generation);
    const retry = tab.getByRole("button", {
      name: "Bearbeitungsstatus erneut prüfen",
    });
    await expect(retry).toBeVisible();
    await expect(
      tab.getByRole("button", { name: "Übung abgeben", exact: true }),
    ).toBeDisabled();
    await expect(
      tab.getByRole("button", { name: "Nächste Frage" }),
    ).toBeDisabled();
    await expect(tab.getByRole("radio").first()).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await expect(
      tab
        .getByRole("status")
        .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
    ).toHaveCount(0);
    expect(transitions).toEqual([]);
    expect(claims).toEqual([]);

    // Verify the lock is actually held, not merely inferred from the UI.
    expect(
      await tab.evaluate(
        async ({ userId, organisationId, attemptId }) => {
          const name = `prufai-candidate-runtime-v2:${encodeURIComponent(userId)}:${encodeURIComponent(organisationId)}:attempt:${encodeURIComponent(attemptId)}`;
          return navigator.locks.request(name, { ifAvailable: true }, (lock) =>
            Boolean(lock),
          );
        },
        {
          userId: scope.userId,
          organisationId: scope.organisationId,
          attemptId: runtime.attempt_id,
        },
      ),
    ).toBe(false);

    await releasePracticeBarrier(page);
    const claimed = apiResponse(tab, root + "/writer", "POST");
    await retry.click();
    const recovered = await claimed;
    expect(recovered.status()).toBe(200);
    expect((await recovered.json()).generation).toBe(runtime.writer.generation);
    expect(recovered.request().postDataJSON().acknowledge_takeover).toBe(false);
    expect(recovered.request().postDataJSON().expected_generation).toBe(
      runtime.writer.generation,
    );
    expect(recovered.request().postDataJSON().client_id === held.writerId).toBe(
      true,
    );
    await practiceAuthoritativeReady(tab, scope, runtime);
    await expect(
      tab.getByRole("button", { name: "Übung abgeben", exact: true }),
    ).toBeEnabled();
    expect(transitions).toEqual([]);
    expect(claims).toHaveLength(1);
    recordControl(
      "BARRIER_LOCK_STARTUP = PASS (authenticated runtime; held lock prevents claims and transitions; explicit same-generation recovery; empty unfenced outbox)",
    );
  } finally {
    await releasePracticeBarrier(page);
    await tab.close();
  }
});

async function submissionFence(page, attemptId, replacement) {
  return page.evaluate(
    async ({ attemptId, replacement }) => {
      const databases = await indexedDB.databases();
      const named = databases.find((database) =>
        database.name.startsWith("prufai-candidate-runtime-v2:"),
      );
      if (!named)
        throw new Error("The synthetic candidate outbox is unavailable.");
      return new Promise((resolve, reject) => {
        const opened = indexedDB.open(named.name);
        opened.onerror = () =>
          reject(
            new Error("The synthetic candidate outbox could not be opened."),
          );
        opened.onsuccess = () => {
          const db = opened.result;
          const transaction = db.transaction(
            "submission-fences",
            replacement === undefined ? "readonly" : "readwrite",
          );
          const store = transaction.objectStore("submission-fences");
          if (replacement !== undefined) store.put(replacement, attemptId);
          const row = store.get(attemptId);
          transaction.oncomplete = () => {
            db.close();
            resolve(row.result ?? null);
          };
          transaction.onerror = () => {
            db.close();
            reject(
              new Error("The synthetic submission fence could not be read."),
            );
          };
        };
      });
    },
    { attemptId, replacement },
  );
}

test("Berlin definitive router rejection releases its own fence and restores editing after reload", async ({
  page,
  context,
}) => {
  const { id, org } = await createPracticeAssignment(page);
  const owner = await keyboardCandidateLogin(page);
  const state = await startFromKeyboard(page, id);
  const root = `${candidate}/exam-attempts/${state.attempt_id}`;
  const first = state.runtime_plan.modules[0].sections[0].tasks[0].items[0];
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
  ).toBeVisible();
  const peer = await context.newPage();
  try {
    await peer.goto(`/candidate/exams/de-${state.attempt_id}`);
    await expect(
      peer
        .getByRole("status")
        .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
    ).toBeVisible();
    await page.route(`**${root}/submit`, (route) =>
      route.continue({ method: "PATCH" }),
    );
    const rejected = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === root + "/submit" &&
        response.status() === 405,
    );
    await page
      .getByRole("button", { name: "Übung abgeben", exact: true })
      .click();
    await page.getByRole("button", { name: "Endgültig abgeben" }).click();
    expect((await rejected).headers().allow).toContain("POST");
    await expect(page.locator("main").getByRole("alert")).toContainText(
      "Die Abgabe wurde abgelehnt",
    );
    const live = await privateRequest(page, "GET", root + "/runtime", {
      headers: scoped(owner, org),
    });
    expect((await live.json()).status).toBe("IN_PROGRESS");
    expect(await submissionFence(page, state.attempt_id)).toBeNull();
    await expect(peer.getByRole("radio").first()).toBeEnabled();
    const saved = apiResponse(
      page,
      root + "/responses/" + first.binding_id,
      "PUT",
    );
    await page.getByRole("radio").first().check();
    expect((await saved).status()).toBe(200);
    const navigate = apiResponse(page, root + "/navigate", "POST");
    await page.getByRole("button", { name: "Nächste Frage" }).click();
    expect((await navigate).status()).toBe(200);
    await page.reload();
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
    ).toBeVisible();
    await expect(page.getByRole("radio").first()).toBeEnabled();
    await expect(
      page.getByRole("button", { name: "Vorherige Frage" }),
    ).toBeEnabled();
    await page.unroute(`**${root}/submit`);
    let successes = 0;
    page.on("response", (response) => {
      if (
        new URL(response.url()).pathname === root + "/submit" &&
        response.status() === 200
      )
        successes += 1;
    });
    const submitted = apiResponse(page, root + "/submit", "POST");
    await page
      .getByRole("button", { name: "Übung abgeben", exact: true })
      .click();
    await page.getByRole("button", { name: "Endgültig abgeben" }).click();
    expect((await submitted).status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "Übung abgegeben" }),
    ).toBeFocused();
    expect(successes).toBe(1);
  } finally {
    await peer.close();
  }
});

test("Berlin ambiguous submission stays fenced through reload and a definite rejected retry", async ({
  page,
  context,
}) => {
  const { id } = await createPracticeAssignment(page);
  await keyboardCandidateLogin(page);
  const state = await startFromKeyboard(page, id);
  const root = `${candidate}/exam-attempts/${state.attempt_id}`;
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
  ).toBeVisible();
  const peer = await context.newPage();
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  try {
    await peer.goto(`/candidate/exams/de-${state.attempt_id}`);
    await expect(
      peer
        .getByRole("status")
        .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
    ).toBeVisible();
    const writes = [];
    peer.on("request", (request) => {
      if (
        request.method() === "PUT" &&
        new URL(request.url()).pathname.startsWith(root + "/responses/")
      )
        writes.push(request);
    });
    await page.route(`**${root}/submit`, async (route) => {
      await held;
      await route.abort("connectionfailed");
    });
    const sent = page.waitForRequest(
      (request) => new URL(request.url()).pathname === root + "/submit",
    );
    await page
      .getByRole("button", { name: "Übung abgeben", exact: true })
      .click();
    await page.getByRole("button", { name: "Endgültig abgeben" }).click();
    await sent;
    const initial = await submissionFence(page, state.attempt_id);
    expect(initial.recoverable).toBe(true);
    expect(initial.submissionId).toMatch(/^[a-f0-9-]{36}$/);
    await expect(peer.getByRole("radio").first()).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await peer
      .getByRole("radio")
      .first()
      .evaluate((radio) => radio.click());
    expect(writes).toEqual([]);
    release();
    await expect(page.locator("main").getByRole("alert")).toContainText(
      "Die Abgabe ist noch nicht bestätigt",
    );
    await page.unroute(`**${root}/submit`);
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Abgabe erneut versuchen" }),
    ).toBeEnabled();
    expect(await submissionFence(page, state.attempt_id)).toEqual(initial);
    await page.route(`**${root}/submit`, (route) =>
      route.continue({ method: "PATCH" }),
    );
    await page.getByRole("button", { name: "Abgabe erneut versuchen" }).click();
    await page.getByRole("button", { name: "Endgültig abgeben" }).click();
    await expect(page.locator("main").getByRole("alert")).toContainText(
      "Die Abgabe ist noch nicht bestätigt",
    );
    const retried = await submissionFence(page, state.attempt_id);
    expect(retried.submissionId).not.toBe(initial.submissionId);
    expect(retried.recoverable).toBe(false);
    await expect(page.getByRole("radio").first()).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await page.getByRole("button", { name: "Abgabe erneut versuchen" }).click();
    await page.getByRole("button", { name: "Weiter bearbeiten" }).click();
    expect(await submissionFence(page, state.attempt_id)).toEqual(retried);
    await page.unroute(`**${root}/submit`);
    const submitted = apiResponse(page, root + "/submit", "POST");
    await page.getByRole("button", { name: "Abgabe erneut versuchen" }).click();
    await page.getByRole("button", { name: "Endgültig abgeben" }).click();
    expect((await submitted).status()).toBe(200);
  } finally {
    release();
    await peer.close();
  }
});

test("Berlin rejection recovery preserves newer and legacy fences and fails closed on verification errors", async ({
  page,
}) => {
  for (const scenario of [
    "newer",
    "legacy",
    "runtime-failure",
    "storage-failure",
    "submitted",
    "expired",
  ]) {
    const { id, org } = await createPracticeAssignment(page);
    const owner = await keyboardCandidateLogin(page);
    const state = await startFromKeyboard(page, id);
    const root = `${candidate}/exam-attempts/${state.attempt_id}`;
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
    ).toBeVisible();
    if (scenario === "legacy") {
      await submissionFence(page, state.attempt_id, true);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(
        page.getByRole("button", { name: "Abgabe erneut versuchen" }),
      ).toBeVisible();
    }
    await page.route(`**${root}/submit`, (route) =>
      route.continue({ method: "PATCH" }),
    );
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const verifying = page.waitForRequest(
      (request) => new URL(request.url()).pathname === root + "/runtime",
    );
    await page.route(`**${root}/runtime`, async (route) => {
      await held;
      if (scenario === "runtime-failure")
        return route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ detail: "SERVICE_UNAVAILABLE" }),
        });
      return route.continue();
    });
    await page
      .getByRole("button", {
        name:
          scenario === "legacy" ? "Abgabe erneut versuchen" : "Übung abgeben",
        exact: true,
      })
      .click();
    await page.getByRole("button", { name: "Endgültig abgeben" }).click();
    await verifying;
    let newer;
    try {
      if (scenario === "newer") {
        newer = { submissionId: randomUUID(), recoverable: true };
        await submissionFence(page, state.attempt_id, newer);
      } else if (scenario === "storage-failure") {
        await page.evaluate(() => {
          const original = IDBObjectStore.prototype.getAll;
          window.restoreRecoveryReads = () => {
            IDBObjectStore.prototype.getAll = original;
          };
          IDBObjectStore.prototype.getAll = function (...args) {
            if (this.name === "response-outbox")
              throw new DOMException(
                "Synthetic recovery read failure",
                "InvalidStateError",
              );
            return original.apply(this, args);
          };
        });
      } else if (scenario === "submitted") {
        const submitted = await privateRequest(page, "POST", root + "/submit", {
          headers: scoped(owner, org),
        });
        expect(submitted.status()).toBe(200);
      } else if (scenario === "expired") {
        execFileSync(
          "python3",
          ["tests/browser/expire-lid-attempt.py", state.attempt_id],
          { timeout: 30000 },
        );
      }
    } finally {
      release();
    }
    if (["submitted", "expired"].includes(scenario)) {
      await expect(
        page.getByRole("heading", {
          name:
            scenario === "submitted"
              ? "Übung abgegeben"
              : "Prüfungszeit abgelaufen",
        }),
      ).toBeVisible();
      await expect(page.getByRole("radio").first()).toBeDisabled();
    } else {
      await expect(page.locator("main").getByRole("alert")).toContainText(
        "Die Abgabe ist noch nicht bestätigt",
      );
      await expect(page.getByRole("radio").first()).toHaveAttribute(
        "aria-disabled",
        "true",
      );
    }
    const fence = await submissionFence(page, state.attempt_id);
    expect(fence).toBeTruthy();
    if (newer) expect(fence).toEqual(newer);
    if (scenario === "legacy") expect(fence.recoverable).toBe(false);
    if (scenario === "storage-failure")
      await page.evaluate(() => window.restoreRecoveryReads());
    await page.unroute(`**${root}/submit`);
    await page.unroute(`**${root}/runtime`);
    recordControl(`REJECTION_RECOVERY_BOUNDARY = PASS (${scenario})`);
    await logout(page);
  }
});

async function takeOverPractice(tab) {
  await tab
    .getByRole("button", { name: "In diesem Browser übernehmen", exact: true })
    .click();
  const dialog = tab.getByRole("dialog", {
    name: "Übung in diesem Browser fortsetzen?",
  });
  await expect(
    dialog.getByRole("button", { name: "Abbrechen", exact: true }),
  ).toBeFocused();
  const confirm = dialog.getByRole("button", {
    name: "Übernehmen und Antworten prüfen",
    exact: true,
  });
  await expect(confirm).toBeDisabled();
  await expect(dialog).toContainText("Noch nicht übertragene Antworten");
  await dialog.getByRole("checkbox").check();
  const reply = tab.waitForResponse(
    (r) =>
      new URL(r.url()).pathname.endsWith("/writer") &&
      r.request().postDataJSON()?.acknowledge_takeover === true,
  );
  await confirm.click();
  const response = await reply;
  expect(response.status()).toBe(200);
  await expect(
    tab.getByRole("status").filter({
      hasText: "Die Bearbeitung ist für diesen Browser freigegeben.",
    }),
  ).toBeVisible();
  return {
    clientId: response.request().postDataJSON().client_id,
    generation: (await response.json()).generation,
  };
}

function practiceConfirmed(tab) {
  return expect(
    tab
      .getByRole("status")
      .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
  ).toBeVisible();
}

async function rawWriterMutation(tab, path, identity, org, writer) {
  return privateRequest(tab, "POST", path, {
    writerContext: false,
    headers: {
      ...scoped(identity, org),
      ...(writer
        ? {
            "X-PrufAI-Writer-ID": writer.clientId,
            "X-PrufAI-Writer-Generation": String(writer.generation),
          }
        : {}),
    },
  });
}

test("Berlin cross-partition writer authority blocks silent submission and retains the original pending operation", async ({
  page,
  browser,
}) => {
  const { id, org } = await createPracticeAssignment(page),
    owner = await keyboardCandidateLogin(page),
    state = await startFromKeyboard(page, id);
  const root = `${candidate}/exam-attempts/${state.attempt_id}`,
    item = state.runtime_plan.modules[0].sections[0].tasks[0].items[0];
  await practiceConfirmed(page);
  const first = apiResponse(
    page,
    root + "/responses/" + item.binding_id,
    "PUT",
  );
  await page.getByRole("radio").first().check();
  expect((await first).status()).toBe(200);
  await practiceConfirmed(page);
  const separate = await browser.newContext();
  const other = await separate.newPage();
  try {
    const otherOwner = await keyboardCandidateLogin(other);
    expect(otherOwner.token === owner.token).toBe(false);
    await other.goto(`/candidate/exams/de-${state.attempt_id}`);
    await expect(
      other.getByRole("button", {
        name: "In diesem Browser übernehmen",
        exact: true,
      }),
    ).toBeVisible();
    const legacy = await rawWriterMutation(
      other,
      root + "/submit",
      otherOwner,
      org,
    );
    expect(legacy.status()).toBe(409);
    expect((await legacy.json()).detail).toBe(
      "RUNTIME.WRITER_CONTEXT_REQUIRED",
    );
    const transition = [];
    other.on("request", (r) => {
      if (
        ["/submit", "/navigate"].some(
          (p) => new URL(r.url()).pathname === root + p,
        )
      )
        transition.push(r.url());
    });
    await other
      .getByRole("button", { name: "Übung abgeben", exact: true })
      .evaluate((el) => el.click());
    expect(transition).toEqual([]);
    await expect(
      other
        .getByRole("status")
        .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
    ).toHaveCount(0);
    let failed;
    const writes = [];
    let retry = false;
    await page.route(
      `**${root}/responses/${item.binding_id}`,
      async (route) => {
        const op = route.request().postDataJSON();
        writes.push(op);
        failed ??= op;
        if (!retry) return route.abort("connectionfailed");
        return route.continue();
      },
    );
    await page.getByRole("radio").nth(1).check();
    await expect(
      page.getByRole("button", { name: "Speicherung erneut versuchen" }),
    ).toBeEnabled();
    expect(failed.expected_revision).toBe(1);
    // Cancelling the explicit takeover never transfers server authority.
    await other
      .getByRole("button", { name: "In diesem Browser übernehmen" })
      .click();
    await other.keyboard.press("Escape");
    const before = await privateRequest(page, "GET", root + "/runtime", {
      headers: scoped(owner, org),
    });
    expect((await before.json()).writer.generation).toBe(1);
    const second = await takeOverPractice(other);
    expect(second.generation).toBe(2);
    await practiceConfirmed(other);
    await expect(
      page.getByRole("button", { name: "In diesem Browser übernehmen" }),
    ).toBeVisible();
    const stored = await page.evaluate(async (attempt) => {
      const info = (await indexedDB.databases()).find((d) =>
        d.name.startsWith("prufai-candidate-runtime-v2:"),
      );
      return new Promise((resolve, reject) => {
        const r = indexedDB.open(info.name);
        r.onerror = () => reject(new Error("Private outbox unavailable"));
        r.onsuccess = () => {
          const db = r.result,
            q = db
              .transaction("response-outbox")
              .objectStore("response-outbox")
              .getAll();
          q.onsuccess = () => {
            db.close();
            resolve(q.result.filter((row) => row.attemptId === attempt));
          };
        };
      });
    }, state.attempt_id);
    expect(stored).toHaveLength(1);
    expect(stored[0].operationId).toBe(failed.client_operation_id);
    expect(stored[0].expectedRevision).toBe(1);
    expect(stored[0].payload).toEqual(failed.payload);
    retry = true;
    const committed = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === root + "/responses/" + item.binding_id &&
        r.request().postDataJSON().client_operation_id ===
          failed.client_operation_id &&
        r.status() === 200,
    );
    const third = await takeOverPractice(page);
    expect(third.generation).toBe(3);
    expect((await (await committed).json()).revision).toBe(2);
    await practiceConfirmed(page);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(failed);
    const stale = await rawWriterMutation(
      other,
      root + "/submit",
      otherOwner,
      org,
      second,
    );
    expect(stale.status()).toBe(409);
    expect((await stale.json()).detail).toBe("RUNTIME.WRITER_CHANGED");
    const live = await privateRequest(page, "GET", root + "/runtime", {
      headers: scoped(owner, org),
    });
    expect((await live.json()).responses).toEqual([
      { binding_id: item.binding_id, revision: 2, payload: failed.payload },
    ]);
    const submitted = apiResponse(page, root + "/submit", "POST");
    await page
      .getByRole("button", { name: "Übung abgeben", exact: true })
      .click();
    await page.getByRole("button", { name: "Endgültig abgeben" }).click();
    expect((await submitted).status()).toBe(200);
    recordControl(
      "WRITER_CROSS_PARTITION = PASS (separate authenticated sessions and IndexedDB; silent submit denied; explicit generations 1 -> 2 -> 3; original operation/revision retained)",
    );
  } finally {
    await page.unroute(`**${root}/responses/${item.binding_id}`);
    await separate.close();
  }
});

test("Berlin writer fencing persists through API restart and recovers an in-flight submission after explicit takeover", async ({
  page,
  browser,
}) => {
  const { id, org } = await createPracticeAssignment(page),
    owner = await keyboardCandidateLogin(page),
    state = await startFromKeyboard(page, id),
    root = `${candidate}/exam-attempts/${state.attempt_id}`;
  await practiceConfirmed(page);
  await restartOwnedApi();
  await page.reload();
  await practiceConfirmed(page);
  const live = await privateRequest(page, "GET", root + "/runtime", {
    headers: scoped(owner, org),
  });
  expect((await live.json()).writer.generation).toBe(1);
  const separate = await browser.newContext(),
    other = await separate.newPage();
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  try {
    await keyboardCandidateLogin(other);
    await other.goto(`/candidate/exams/de-${state.attempt_id}`);
    await expect(
      other.getByRole("button", { name: "In diesem Browser übernehmen" }),
    ).toBeVisible();
    await page.route(`**${root}/submit`, async (route) => {
      await held;
      await route.continue();
    });
    const sent = page.waitForRequest(
      (r) => new URL(r.url()).pathname === root + "/submit",
    );
    await page
      .getByRole("button", { name: "Übung abgeben", exact: true })
      .click();
    await page.getByRole("button", { name: "Endgültig abgeben" }).click();
    await sent;
    expect(
      (await submissionFence(page, state.attempt_id)).generationCeiling,
    ).toBe(1);
    expect((await takeOverPractice(other)).generation).toBe(2);
    const denied = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === root + "/submit" && r.status() === 409,
    );
    release();
    await denied;
    await page.unroute(`**${root}/submit`);
    await expect(
      page.getByRole("button", { name: "In diesem Browser übernehmen" }),
    ).toBeVisible();
    expect(await submissionFence(page, state.attempt_id)).toBeTruthy();
    expect((await takeOverPractice(page)).generation).toBe(3);
    await practiceConfirmed(page);
    expect(await submissionFence(page, state.attempt_id)).toBeNull();
    await expect(page.getByRole("radio").first()).toBeEnabled();
    let successes = 0;
    page.on("response", (r) => {
      if (new URL(r.url()).pathname === root + "/submit" && r.status() === 200)
        successes += 1;
    });
    const final = apiResponse(page, root + "/submit", "POST");
    await page
      .getByRole("button", { name: "Übung abgeben", exact: true })
      .click();
    await page.getByRole("button", { name: "Endgültig abgeben" }).click();
    expect((await final).status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "Übung abgegeben" }),
    ).toBeFocused();
    expect(successes).toBe(1);
    recordControl(
      "WRITER_RESTART_AND_SUBMISSION = PASS (API restart retained owner; old in-flight generation denied; higher-generation recovery; one final submission)",
    );
  } finally {
    release();
    await page.unroute(`**${root}/submit`);
    await separate.close();
  }
});

for (const legacyVersion of [3, 4]) {
  test(`Berlin writer upgrade retains version-${legacyVersion} queued answers and legacy fences until explicit recovery`, {
    annotation: { type: "prufai-storage-version", description: String(legacyVersion) },
  }, async ({
    page,
  }) => {
    const { id, org } = await createPracticeAssignment(page),
      owner = await keyboardCandidateLogin(page),
      state = await startFromKeyboard(page, id),
      root = `${candidate}/exam-attempts/${state.attempt_id}`,
      item = state.runtime_plan.modules[0].sections[0].tasks[0].items[0];
    await practiceConfirmed(page);
    const first = apiResponse(
      page,
      root + "/responses/" + item.binding_id,
      "PUT",
    );
    await page.getByRole("radio").first().check();
    expect((await first).status()).toBe(200);
    await practiceConfirmed(page);
    await page.getByRole("link", { name: "My exams", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "My exams", exact: true }),
    ).toBeVisible();
    const pending = {
      attemptId: state.attempt_id,
      bindingId: item.binding_id,
      operationId: randomUUID(),
      expectedRevision: 1,
      payload: { option_id: item.content.options[1].option_id },
      queuedAt: new Date().toISOString(),
    };
    const legacyAttempt = randomUUID();
    const ambiguousAttempt = randomUUID();
    const ambiguous = {
      submissionId: randomUUID(),
      recoverable: false,
      writerGeneration: 1,
    };
    const writerFixture = { attempt: randomUUID(), identity: randomUUID() };
    await page.evaluate(
      async ({
        pending,
        legacyAttempt,
        legacyVersion,
        ambiguousAttempt,
        ambiguous,
        writerFixture,
      }) => {
        const info = (await indexedDB.databases()).find((d) =>
          d.name.startsWith("prufai-candidate-runtime-v2:"),
        );
        await new Promise((resolve, reject) => {
          const d = indexedDB.deleteDatabase(info.name);
          d.onsuccess = resolve;
          d.onerror = () => reject(new Error("Synthetic storage reset failed"));
          d.onblocked = () =>
            reject(new Error("Synthetic storage remained open"));
        });
        await new Promise((resolve, reject) => {
          const r = indexedDB.open(info.name, legacyVersion);
          r.onupgradeneeded = () => {
            r.result.createObjectStore("response-outbox", {
              keyPath: "operationId",
            });
            r.result.createObjectStore("submission-fences");
            if (legacyVersion === 4)
              r.result.createObjectStore("writer-identities");
          };
          r.onerror = () => reject(new Error("Legacy fixture unavailable"));
          r.onsuccess = () => {
            const db = r.result,
              t = db.transaction(
                [
                  "response-outbox",
                  "submission-fences",
                  ...(legacyVersion === 4 ? ["writer-identities"] : []),
                ],
                "readwrite",
              );
            t.objectStore("response-outbox").put(pending);
            t.objectStore("submission-fences").put(true, legacyAttempt);
            t.objectStore("submission-fences").put(ambiguous, ambiguousAttempt);
            if (legacyVersion === 4)
              t.objectStore("writer-identities").put(
                writerFixture.identity,
                writerFixture.attempt,
              );
            t.oncomplete = () => {
              db.close();
              resolve();
            };
          };
        });
      },
      {
        pending,
        legacyAttempt,
        legacyVersion,
        ambiguousAttempt,
        ambiguous,
        writerFixture,
      },
    );
    await page.goto(`/candidate/exams/de-${state.attempt_id}`);
    await expect(
      page.getByRole("button", { name: "In diesem Browser übernehmen" }),
    ).toBeVisible();
    const preserved = await page.evaluate(
      async ({ legacyAttempt, ambiguousAttempt, writerFixture }) => {
        const info = (await indexedDB.databases()).find((d) =>
          d.name.startsWith("prufai-candidate-runtime-v2:"),
        );
        const rows = await new Promise((resolve) => {
          const r = indexedDB.open(info.name);
          r.onsuccess = () => {
            const db = r.result,
              t = db.transaction([
                "response-outbox",
                "submission-fences",
                "writer-identities",
              ]),
              q = t.objectStore("response-outbox").getAll(),
              f = t.objectStore("submission-fences").get(legacyAttempt),
              a = t.objectStore("submission-fences").get(ambiguousAttempt),
              w = t.objectStore("writer-identities").get(writerFixture.attempt);
            t.oncomplete = () => {
              const result = {
                version: db.version,
                rows: q.result,
                legacy: f.result,
                ambiguous: a.result,
                writer: w.result ?? null,
              };
              db.close();
              resolve(result);
            };
          };
        });
        const old = await new Promise((resolve) => {
          const r = indexedDB.open(info.name, 4);
          r.onerror = () => resolve(r.error.name);
          r.onsuccess = () => {
            r.result.close();
            resolve("UNEXPECTED_SUCCESS");
          };
        });
        return { ...rows, old };
      },
      { legacyAttempt, ambiguousAttempt, writerFixture },
    );
    expect(preserved).toEqual({
      version: 5,
      rows: [pending],
      legacy: true,
      ambiguous,
      writer: legacyVersion === 4 ? writerFixture.identity : null,
      old: "VersionError",
    });
    const replay = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === root + "/responses/" + item.binding_id &&
        r.status() === 200,
    );
    expect((await takeOverPractice(page)).generation).toBe(2);
    const reply = await replay;
    expect(reply.request().postDataJSON()).toEqual({
      client_operation_id: pending.operationId,
      expected_revision: 1,
      payload: pending.payload,
    });
    expect((await reply.json()).revision).toBe(2);
    await practiceConfirmed(page);
    expect(await submissionFence(page, legacyAttempt)).toBe(true);
    recordControl(
      "WRITER_STORAGE_UPGRADE = PASS (v3/v4 -> v5; every pending field retained; legacy fence retained; old reader refused; explicit takeover replayed original operation)",
    );
  });
}

test("Berlin legacy fence stays unknown through takeovers and permits only an explicit authenticated submission retry", async ({
  page,
  browser,
}) => {
  const { id, org } = await createPracticeAssignment(page);
  const owner = await keyboardCandidateLogin(page);
  const state = await startFromKeyboard(page, id);
  const root = `${candidate}/exam-attempts/${state.attempt_id}`;
  await practiceConfirmed(page);
  const item = state.runtime_plan.modules[0].sections[0].tasks[0].items[0];
  const saved = apiResponse(
    page,
    root + "/responses/" + item.binding_id,
    "PUT",
  );
  await page.getByRole("radio").first().check();
  const answer = await saved;
  expect(answer.status()).toBe(200);
  const operation = answer.request().postDataJSON();
  expect(operation).toMatchObject({
    client_operation_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
    expected_revision: 0,
    payload: { option_id: item.content.options[0].option_id },
  });
  expect((await answer.json()).revision).toBe(1);
  await practiceConfirmed(page);
  await submissionFence(page, state.attempt_id, true);
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Abgabe erneut versuchen" }),
  ).toBeEnabled();
  await page.route(`**${root}/submit`, (route) =>
    route.continue({ method: "PATCH" }),
  );
  const denied = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === root + "/submit" &&
      response.status() === 405,
  );
  await page.getByRole("button", { name: "Abgabe erneut versuchen" }).click();
  await page.getByRole("button", { name: "Endgültig abgeben" }).click();
  expect((await denied).status()).toBe(405);
  await expect(page.locator("main").getByRole("alert")).toContainText(
    "Die Abgabe ist noch nicht bestätigt",
  );
  const unknown = await submissionFence(page, state.attempt_id);
  expect(unknown).toMatchObject({
    provenance: "LEGACY_UNKNOWN",
    recoverable: false,
  });
  expect(unknown.generationCeiling).toBeUndefined();
  await page.unroute(`**${root}/submit`);
  const partition = await browser.newContext();
  const other = await partition.newPage();
  try {
    await keyboardCandidateLogin(other);
    await other.goto(`/candidate/exams/de-${state.attempt_id}`);
    expect((await takeOverPractice(other)).generation).toBe(2);
    await expect(
      page.getByRole("button", { name: "In diesem Browser übernehmen" }),
    ).toBeVisible();
    expect(await submissionFence(page, state.attempt_id)).toEqual(unknown);
    expect((await takeOverPractice(page)).generation).toBe(3);
    const runtime = await privateRequest(page, "GET", root + "/runtime", {
      headers: scoped(owner, org),
    });
    const current = await runtime.json();
    expect(current.status).toBe("IN_PROGRESS");
    expect(current.writer.generation).toBe(3);
    expect(current.responses).toEqual([
      { binding_id: item.binding_id, revision: 1, payload: operation.payload },
    ]);
    const queuedCount = await page.evaluate(async (attempt) => {
      const info = (await indexedDB.databases()).find((d) =>
        d.name.startsWith("prufai-candidate-runtime-v2:"),
      );
      return new Promise((resolve, reject) => {
        const r = indexedDB.open(info.name);
        r.onerror = () => reject(new Error("Synthetic outbox unavailable"));
        r.onsuccess = () => {
          const db = r.result,
            t = db.transaction("response-outbox"),
            q = t.objectStore("response-outbox").getAll();
          t.oncomplete = () => {
            const count = q.result.filter(
              (op) => op.attemptId === attempt,
            ).length;
            db.close();
            resolve(count);
          };
        };
      });
    }, state.attempt_id);
    expect(queuedCount).toBe(0);
    expect(await submissionFence(page, state.attempt_id)).toEqual(unknown);
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Abgabe erneut versuchen" }),
    ).toBeEnabled();
    expect(await submissionFence(page, state.attempt_id)).toEqual(unknown);
    await expect(page.getByRole("radio").first()).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    const writes = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (
        path.startsWith(root + "/responses/") ||
        path === root + "/navigate" ||
        path === root + "/submit"
      )
        writes.push(path);
    });
    await page
      .getByRole("radio")
      .nth(1)
      .evaluate((r) => r.click());
    const next = page.getByRole("button", {
      name: "Nächste Frage",
      exact: true,
    });
    await expect(next).toBeDisabled();
    await next.evaluate((button) => button.click());
    expect(writes).toEqual([]);
    const retry = page.getByRole("button", { name: "Abgabe erneut versuchen" });
    await retry.click();
    await page.getByRole("button", { name: "Weiter bearbeiten" }).click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    expect(await submissionFence(page, state.attempt_id)).toEqual(unknown);
    expect(writes).toEqual([]);

    // A retry must verify authenticated state before rewriting the fence or
    // posting a submission. A failed verification must not permit either.
    await page.route(`**${root}/runtime`, (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ detail: "SERVICE_UNAVAILABLE" }),
      }),
    );
    const unavailable = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === root + "/runtime" && r.status() === 503,
    );
    await retry.click();
    await page.getByRole("button", { name: "Endgültig abgeben" }).click();
    await unavailable;
    await expect(retry).toBeEnabled();
    expect(await submissionFence(page, state.attempt_id)).toEqual(unknown);
    expect(writes).toEqual([]);
    await page.unroute(`**${root}/runtime`);

    // A definite rejection of a later retry does not prove the original
    // unknown submission was rejected, so it cannot restore answer editing.
    await page.route(`**${root}/submit`, (route) =>
      route.continue({ method: "PATCH" }),
    );
    const rejected = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === root + "/submit" && r.status() === 405,
    );
    await retry.click();
    await page.getByRole("button", { name: "Endgültig abgeben" }).click();
    await rejected;
    await expect(retry).toBeEnabled();
    const rejectedFence = await submissionFence(page, state.attempt_id);
    expect(rejectedFence).toMatchObject({
      provenance: "LEGACY_UNKNOWN",
      recoverable: false,
    });
    expect(rejectedFence.generationCeiling).toBeUndefined();
    expect(rejectedFence.submissionId).not.toBe(unknown.submissionId);
    await expect(page.getByRole("radio").nth(1)).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await expect(next).toBeDisabled();
    await page.unroute(`**${root}/submit`);

    const evidence = () =>
      JSON.parse(
        execFileSync(
          "python3",
          ["tests/browser/inspect-lid-submission.py", state.attempt_id],
          { encoding: "utf8", timeout: 15_000 },
        ),
      );
    expect(evidence()).toEqual({
      status: "IN_PROGRESS",
      submitted_at: null,
      submission_events: [],
    });
    let successfulRequests = 0;
    page.on("response", (r) => {
      if (new URL(r.url()).pathname === root + "/submit" && r.status() === 200)
        successfulRequests += 1;
    });
    const final = apiResponse(page, root + "/submit", "POST");
    await retry.click();
    await page.getByRole("button", { name: "Endgültig abgeben" }).click();
    const confirmed = await final;
    expect(confirmed.status()).toBe(200);
    expect((await confirmed.json()).status).toBe("SUBMITTED");
    expect(confirmed.request().headers()["x-prufai-writer-generation"]).toBe(
      "3",
    );
    expect(confirmed.request().headers()["x-prufai-writer-id"]).toMatch(
      /^[a-f0-9-]{36}$/,
    );
    await expect(
      page.getByRole("heading", { name: "Übung abgegeben" }),
    ).toBeFocused();
    expect(successfulRequests).toBe(1);
    const finalFence = await submissionFence(page, state.attempt_id);
    expect(finalFence).toMatchObject({
      provenance: "LEGACY_UNKNOWN",
      recoverable: false,
    });
    expect(finalFence.generationCeiling).toBeUndefined();
    const persisted = evidence();
    expect(persisted.status).toBe("SUBMITTED");
    expect(persisted.submitted_at).toBeTruthy();
    expect(persisted.submission_events).toHaveLength(1);
    const repeated = await privateRequest(page, "POST", root + "/submit", {
      headers: scoped(owner, org),
    });
    expect(repeated.status()).toBe(200);
    expect((await repeated.json()).status).toBe("SUBMITTED");
    expect(evidence()).toEqual(persisted);
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Übung abgegeben" }),
    ).toBeVisible();
    await expect(page.getByRole("radio").nth(1)).toBeDisabled();
    await expect(next).toBeDisabled();
    const ending = await privateRequest(page, "GET", root + "/runtime", {
      headers: scoped(owner, org),
    });
    expect((await ending.json()).responses).toEqual(current.responses);
    const result = await privateRequest(
      page,
      "GET",
      root + "/lid-practice-result",
      {
        headers: scoped(owner, org),
      },
    );
    expect(result.status()).toBe(404);
    await expect(
      page.getByRole("region", { name: "LiD practice result" }),
    ).toContainText(
      "The practice result will appear after your institution reviews and releases it.",
    );
    recordControl(
      "LEGACY_FENCE_RETRY_A9 = PASS (cancel and verification failure send no submission; rejected retry retains unknown lineage; explicit generation-3 retry submits; idempotent repeat retains one audit event; reload is read-only; result withheld)",
    );
    recordControl(
      "LEGACY_FENCE_PROVENANCE = PASS (legacy true -> failed retry -> generation 2 -> generation 3; unknown lineage and edit barrier retained)",
    );
  } finally {
    await partition.close();
  }
});

test("E05B title evidence requires the intended consumed Flight and continuous document title", async ({
  page,
}) => {
  await checkTitleControls(page);
});

test("E05B synthetic accessibility audits preparation, answers, overview, save errors, retry and submission", async ({
  page,
  context,
}) => {
  const { id } = await createPracticeAssignment(page);
  await page.goto("/anmelden");
  await expect(
    page.getByLabel("E-Mail-Adresse", { exact: true }),
  ).toBeVisible();
  await auditPracticeState(page, "login");
  // Prove the audit detects a missing name without retaining DOM diagnostics.
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.dataset.e05bControl = "true";
    document.querySelector("main").append(button);
  });
  try {
    const unsafe = await accessibilitySnapshot(page);
    expect(unsafe.violations.some((item) => item.rule === "button-name")).toBe(
      true,
    );
  } finally {
    await page.locator("[data-e05b-control]").evaluate((node) => node.remove());
  }
  await keyboardCandidateLogin(page);
  await page.goto(`/candidate/exams/assignment-${id}`);
  const state = page.getByRole("combobox", {
    name: "Bundesland für die Übung",
  });
  await expect(state).toBeEnabled();
  await auditPracticeState(page, "preparation");
  await state.selectOption("DE-BE");
  const prepareButton = page.getByRole("button", {
    name: "Übung vorbereiten",
    exact: true,
  });
  const checkTitle = await watchCandidateTitle(page, prepareButton, {
    assignmentId: id,
  });
  const prepared = apiResponse(
    page,
    `/exam-assignments/${id}/attempts`,
    "POST",
  );
  await prepareButton.click();
  const attempt = (await (await prepared).json()).id;
  await expect(
    page.getByRole("button", { name: "Übung starten", exact: true }),
  ).toBeEnabled();
  await auditPracticeState(page, "ready-to-start");
  await checkTitle(attempt);
  const started = apiResponse(page, `/exam-attempts/${attempt}/start`, "POST");
  await page
    .getByRole("button", { name: "Übung starten", exact: true })
    .click();
  const runtime = await (await started).json();
  const root = `${candidate}/exam-attempts/${attempt}`;
  const binding =
    runtime.runtime_plan.modules[0].sections[0].tasks[0].items[0].binding_id;
  const main = page.locator("main[lang=de]");
  const status = main
    .getByRole("status")
    .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." });
  await expect(status).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Frage 1 von 33" }),
  ).toBeFocused();
  await expect(
    page.getByRole("group", { name: "Wählen Sie eine Antwort" }),
  ).toHaveAccessibleDescription(/Antwortformat: Einfachauswahl/);
  const timer = page.getByRole("timer", { name: /^Verbleibende Zeit:/ });
  await expect(timer).toBeVisible();
  await expect(timer).toHaveAttribute("aria-live", "off");
  await auditPracticeState(page, "started-answers");
  const overview = main
    .locator("details")
    .filter({ hasText: "Fragenübersicht" });
  await overview.locator("summary").click();
  await expect(overview.getByRole("button")).toHaveCount(33);
  await expect(
    overview.getByRole("button", { name: "Frage 1 Offen", exact: true }),
  ).toHaveAttribute("aria-current", "step");
  for (const [width, zoom] of [
    [1280, "1"],
    [320, "1"],
    [640, "2"],
  ]) {
    await page.setViewportSize({ width, height: 900 });
    await main.evaluate((element, value) => {
      element.style.zoom = value;
    }, zoom);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await auditPracticeState(page, `overview-${width}-css-zoom-${zoom}`);
  }
  await main.evaluate((element) => {
    element.style.zoom = "1";
  });
  await page.setViewportSize({ width: 320, height: 900 });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const answerPath = root + "/responses/" + binding;
  const answerRoute = (url) => url.pathname === answerPath;
  await page.route(answerRoute, async (route) => {
    await gate;
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ detail: "SERVICE_UNAVAILABLE" }),
    });
  });
  const requested = page.waitForRequest(
    (request) =>
      request.method() === "PUT" &&
      new URL(request.url()).pathname === answerPath,
  );
  const failed = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname === answerPath &&
      response.status() === 503,
  );
  try {
    await page.getByRole("radio").first().check();
    await requested;
    await expect(
      main.getByRole("status").filter({ hasText: "Antwort wird gespeichert" }),
    ).toBeVisible();
    await auditPracticeState(page, "save-in-progress");
  } finally {
    release();
  }
  await failed;
  await expect(
    main.getByRole("button", { name: "Speicherung erneut versuchen" }),
  ).toBeVisible();
  await expect(
    main
      .getByRole("status")
      .filter({ hasText: "Alle Änderungen sind vom Server bestätigt." }),
  ).toHaveCount(0);
  await auditPracticeState(page, "save-error");
  await page.unroute(answerRoute);
  await expect(
    main.getByRole("button", { name: "Speicherung erneut versuchen" }),
  ).toHaveAttribute("aria-disabled", "false");
  const replay = apiResponse(page, answerPath, "PUT");
  await main
    .getByRole("button", { name: "Speicherung erneut versuchen" })
    .click();
  expect((await replay).status()).toBe(200);
  await expect(status).toBeVisible();
  await auditPracticeState(page, "retry-confirmed");
  // Audit interruption separately from the explicit retry: reconnect can
  // legitimately replay a queued operation automatically.
  await context.setOffline(true);
  try {
    await expect(
      main.getByRole("status").filter({ hasText: "Verbindung unterbrochen" }),
    ).toBeVisible();
    // Offline can still open the confirmation dialog. Audit its announced
    // connection state without inventing a new submission-button contract.
    await expect(
      main.getByRole("status").filter({ hasText: "Verbindung unterbrochen" }),
    ).toHaveAttribute("lang", "de");
    await auditPracticeState(page, "network-interruption");
  } finally {
    await context.setOffline(false);
  }
  await expect(status).toBeVisible();

  const submit = main.getByRole("button", {
    name: "Übung abgeben",
    exact: true,
  });
  await submit.click();
  const dialog = page.getByRole("dialog", {
    name: "Möchten Sie die Übung abgeben?",
  });
  await expect(dialog).toHaveAccessibleDescription(
    /Nach der Abgabe können Sie Ihre Antworten nicht mehr ändern/,
  );
  await expect(
    dialog.getByRole("button", { name: "Weiter bearbeiten" }),
  ).toBeFocused();
  await auditPracticeState(page, "submission-dialog");
  await page.keyboard.press("Escape");
  await expect(submit).toBeFocused();
  // The actual server timer and submission contract remain untouched.
  await auditPracticeState(page, "dialog-dismissed");
});
