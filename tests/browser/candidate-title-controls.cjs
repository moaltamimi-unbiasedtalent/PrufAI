const { expect } = require("@playwright/test");
const { watchCandidateTitle } = require("./candidate-title.cjs");

// Synthetic, same-origin document. No candidate, authentication or live API.
async function checkTitleControls(page) {
  const prefix = '0:["Übung 📝"]\r\n';
  const tail = '1:[["$","title","0",{"children":"PrüfAI Platform"}]]\n';
  const router = {
    RSC: "1",
    "Next-Router-State-Tree": encodeURIComponent(JSON.stringify(["", {}])),
  };
  let flightBody;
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
      body: flightBody,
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
    "data-only",
    "no-router-state",
    "extra-query",
    "compete-query",
    "compete-no-state",
    "compete-identical",
    "compete-unread",
    "compete-prefix-only",
    "compete-cancel",
    "late-duplicate",
    "unread",
    "prefix-only",
    "cancel-pending",
    "missing",
    "incorrect",
    "duplicate-head",
    "duplicate-body",
    "replace-head",
    "intact",
  ]) {
    flightBody = prefix + tail;
    if (mode === "no-row" || mode === "prefetch-empty") flightBody = prefix;
    if (mode === "data-only")
      flightBody = prefix + '1:{"title":"PrüfAI Platform"}\n';
    await page.goto("/");
    // Keep the first response in flight until the other reader has drained.
    // Install below the helper so even identical requests are distinguishable.
    await page.evaluate((competing) => {
      if (competing) {
        const original = window.fetch;
        const gate = Promise.withResolvers();
        window.releaseFirst = gate.resolve;
        let first = true;
        window.fetch = async (...args) => {
          const held = first;
          first = false;
          const response = await original(...args);
          if (held) await gate.promise;
          return response;
        };
      }
      window.originalFetch = window.fetch;
    }, mode.startsWith("compete-"));
    const button = page.getByRole("button");
    const prepare = mode === "wrong-creation";
    const finish = await watchCandidateTitle(
      page,
      button,
      prepare ? { assignmentId: "fixture" } : { attemptId: "target" },
    );
    if (["before-click", "early-target", "intact"].includes(mode)) {
      await page.evaluate(
        async ({ early, router }) => {
          const path = early ? "target" : "other";
          const response = await fetch(
            "/candidate/exams/de-" + path + "?_rsc=a",
            { headers: router },
          );
          for await (const chunk of response.body) void chunk;
        },
        { early: mode === "early-target", router },
      );
    }
    await button.click();
    const integrity = await page.evaluate(
      async ({ mode, prefix, tail, router }) => {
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
          const headers = mode === "no-router-state" ? { RSC: "1" } : router;
          if (mode.startsWith("prefetch"))
            headers["Next-Router-Prefetch"] = "1";
          const url =
            path + "?_rsc=b" + (mode === "extra-query" ? "&other=1" : "");
          const intended = fetch(url, { headers });
          if (mode.startsWith("compete-")) {
            try {
              const other = await fetch(
                mode === "compete-query" ? url + "&other=1" : url,
                {
                  headers: mode === "compete-no-state" ? { RSC: "1" } : headers,
                },
              );
              for await (const chunk of other.body) void chunk;
            } finally {
              window.releaseFirst();
            }
          }
          const response = await intended;
          const readerMode = mode.replace(/^compete-/, "");
          if (
            ["unread", "prefix-only", "cancel", "cancel-pending"].includes(
              readerMode,
            )
          ) {
            if (readerMode !== "unread") {
              const reader = response.body.getReader();
              await reader.read();
              if (mode === "compete-cancel") await reader.cancel();
              if (mode === "cancel-pending") {
                const pending = reader.read();
                await reader.cancel();
                await pending;
              }
            }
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
            if (mode === "late-duplicate") {
              const duplicate = await fetch(url, { headers });
              for await (const chunk of duplicate.body) void chunk;
            }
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
      { mode, prefix, tail, router },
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
    const positive = ["intact", "compete-query", "compete-no-state"];
    expect.soft(accepted, mode).toBe(positive.includes(mode));
    expect
      .soft(
        await page.evaluate(() => window.fetch === window.originalFetch),
        mode,
      )
      .toBe(true);
    if (
      [
        "missing",
        "incorrect",
        "duplicate-head",
        "duplicate-body",
        "replace-head",
        ...positive,
      ].includes(mode)
    )
      expect
        .soft(integrity, "held prefix and intact bytes: " + mode)
        .toBe(true);
  }
}

module.exports = { checkTitleControls };
