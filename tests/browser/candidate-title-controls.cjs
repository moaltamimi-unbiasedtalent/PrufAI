const { expect } = require("@playwright/test");
const { watchCandidateTitle } = require("./candidate-title.cjs");

// Synthetic, same-origin document. No candidate, authentication or live API.
async function checkTitleControls(page) {
  const prefix = '0:["Übung 📝"]\n';
  const tail = '1:["title","PrüfAI Platform"]\n';
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/")
      return route.fulfill({
        contentType: "text/html;charset=utf-8",
        body: "<!doctype html><title>PrüfAI Platform</title><button>Start</button>",
      });
    if (url.pathname.endsWith("/attempts"))
      return route.fulfill({ json: { id: "created" } });
    return route.fulfill({
      contentType: "text/x-component",
      body: url.searchParams.has("empty") ? prefix : prefix + tail,
    });
  });
  for (const mode of [
    "before-click",
    "early-target",
    "prefetch-empty",
    "prefetch-title",
    "wrong-attempt",
    "wrong-creation",
    "no-flight",
    "no-row",
    "unread",
    "prefix-only",
    "missing",
    "incorrect",
    "duplicate-head",
    "duplicate-body",
    "replace-head",
    "intact",
  ]) {
    await page.goto("/");
    const button = page.getByRole("button");
    const prepare = mode === "wrong-creation";
    const finish = await watchCandidateTitle(
      page,
      button,
      prepare ? { assignmentId: "fixture" } : { attemptId: "target" },
    );
    if (["before-click", "early-target", "intact"].includes(mode)) {
      await page.evaluate(async (early) => {
        const path = early ? "target" : "other";
        const response = await fetch(
          "/candidate/exams/de-" + path + "?_rsc=a",
          { headers: { RSC: "1" } },
        );
        for await (const chunk of response.body) void chunk;
      }, mode === "early-target");
    }
    await button.click();
    const integrity = await page.evaluate(
      async ({ mode, prefix, tail }) => {
        const frame = () => new Promise(requestAnimationFrame);
        const target = "/candidate/exams/de-target";
        if (mode === "wrong-creation")
          await fetch("/api/v1/candidate/exam-assignments/fixture/attempts", {
            method: "POST",
          });
        let intact = false;
        if (!["before-click", "early-target", "no-flight"].includes(mode)) {
          const path =
            mode === "wrong-attempt" ? "/candidate/exams/de-other" : target;
          const empty = mode === "no-row" || mode === "prefetch-empty";
          const headers = { RSC: "1" };
          if (mode.startsWith("prefetch"))
            headers["Next-Router-Prefetch"] = "1";
          const url = path + "?_rsc=b" + (empty ? "&empty" : "");
          const response = await fetch(url, { headers });
          if (mode === "unread" || mode === "prefix-only") {
            if (mode === "prefix-only") await response.body.getReader().read();
            for (let i = 0; i < 6; i++) await frame();
          } else {
            const reader = response.body.getReader();
            const first = await reader.read();
            let arrived = false;
            const next = reader.read().then((row) => {
              arrived = true;
              return row;
            });
            await frame();
            const held = !arrived;
            const second = await next;
            const same = (bytes, text) => {
              const expected = new TextEncoder().encode(text);
              return (
                bytes?.length === expected.length &&
                bytes.every((value, i) => value === expected[i])
              );
            };
            intact =
              held &&
              same(first.value, prefix) &&
              same(second.value, tail) &&
              (await reader.read()).done &&
              response.status === 200 &&
              response.headers
                .get("content-type")
                .includes("text/x-component") &&
              response.url === new URL(url, location.href).href;
          }
        }
        // Even a final URL matching the POST must not excuse a different Flight.
        history.replaceState(
          null,
          "",
          mode === "wrong-creation" ? "/candidate/exams/de-created" : target,
        );
        const head = document.head;
        const title = head.querySelector("title");
        const copy = title.cloneNode(true);
        if (mode === "missing") title.remove();
        if (mode === "incorrect") document.title = "Other";
        if (mode === "duplicate-head") head.append(copy);
        if (mode === "duplicate-body") document.body.append(copy);
        if (mode === "replace-head")
          head.replaceWith(document.createElement("head"));
        await frame();
        if (!head.isConnected) document.head.replaceWith(head);
        if (!title.isConnected) head.append(title);
        copy.remove();
        document.title = "PrüfAI Platform";
        await frame();
        return intact;
      },
      { mode, prefix, tail },
    );
    let accepted = true;
    try {
      await finish(prepare ? "created" : "target");
    } catch (error) {
      // Only a continuity refusal counts. A transport or AX error cannot pass.
      if (!error.message.includes("Candidate title continuity (redacted)"))
        throw new Error("Title control unavailable");
      accepted = false;
    }
    expect.soft(accepted, mode).toBe(mode === "intact");
    if (
      [
        "missing",
        "incorrect",
        "duplicate-head",
        "duplicate-body",
        "replace-head",
        "intact",
      ].includes(mode)
    )
      expect
        .soft(integrity, "held prefix and intact bytes: " + mode)
        .toBe(true);
  }
}

module.exports = { checkTitleControls };
