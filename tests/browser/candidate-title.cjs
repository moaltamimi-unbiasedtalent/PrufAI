const { expect } = require("@playwright/test");

// Arm on the titled outgoing page. A late successful axe snapshot cannot
// erase an earlier untitled commit. Keep Flight bytes in the browser.
async function watchCandidateTitle(page, action, target) {
  const trigger = await action.elementHandle();
  const observation = await page.evaluateHandle(
    ({ trigger, attemptId, assignmentId }) => {
      const expected = "PrüfAI Platform";
      function named(doc) {
        return (
          doc.title === expected &&
          doc.head?.querySelectorAll("title").length === 1 &&
          doc.getElementsByTagNameNS(doc.documentElement.namespaceURI, "title")
            .length === 1
        );
      }
      const missing = document.implementation.createHTMLDocument();
      const evidence = {
        detectsMissing: !named(missing),
        continuous: document.readyState !== "loading" && named(document),
        split: false,
        consumed: false,
        released: false,
      };
      const sample = () => {
        if (!named(document)) evidence.continuous = false;
      };
      const observer = new MutationObserver(sample);
      observer.observe(document, {
        subtree: true,
        childList: true,
        characterData: true,
      });

      const original = window.fetch;
      const path = (id) => "/candidate/exams/de-" + id;
      const creation =
        "/api/v1/candidate/exam-assignments/" + assignmentId + "/attempts";

      // Install only in the trusted activation, before the React click handler.
      // The creation response supplies the new target before router.replace.
      function activate(event) {
        if (event.isTrusted) window.fetch = intercept;
      }
      trigger.addEventListener("click", activate, {
        capture: true,
        once: true,
      });
      async function intercept(input, init) {
        const url = new URL(input.url ?? input, location.href);
        const method = init?.method ?? input.method ?? "GET";
        const headers = new Headers(init?.headers ?? input.headers);
        const sameOrigin = url.origin === location.origin;
        const creating =
          sameOrigin &&
          assignmentId &&
          !attemptId &&
          method === "POST" &&
          url.pathname === creation;
        const flight =
          sameOrigin &&
          attemptId &&
          method === "GET" &&
          url.pathname === path(attemptId) &&
          url.searchParams.has("_rsc") &&
          headers.get("rsc") === "1" &&
          !headers.has("next-router-prefetch") &&
          !headers.has("next-router-segment-prefetch") &&
          !["purpose", "sec-purpose"].some((key) =>
            headers.get(key)?.includes("prefetch"),
          );
        const response = await original.call(this, input, init);
        if (
          (!creating && !flight) ||
          !response.ok ||
          response.redirected ||
          new URL(response.url).pathname !== url.pathname
        )
          return response;
        if (creating) {
          const value = await response
            .clone()
            .json()
            .catch(() => null);
          if (typeof value?.id === "string") attemptId = value.id;
          return response;
        }
        if (
          evidence.split ||
          !response.headers.get("content-type")?.includes("text/x-component")
        )
          return response;

        // Split only at a row boundary in the original UTF-8 bytes.
        const bytes = new Uint8Array(await response.clone().arrayBuffer());
        const decoder = new TextDecoder();
        let offset = 0;
        while (offset < bytes.length) {
          const end = bytes.indexOf(10, offset);
          const row = decoder.decode(
            bytes.subarray(offset, end < 0 ? bytes.length : end),
          );
          if (row.includes('"title"') && row.includes(expected)) break;
          if (end < 0) return response;
          offset = end + 1;
        }
        if (!offset || offset === bytes.length || evidence.split)
          return response;
        evidence.split = true;
        window.fetch = original;
        let sent = false;
        const body = new ReadableStream(
          {
            async pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue(bytes.subarray(0, offset));
                return;
              }
              // With zero read-ahead, a second pull requires consumer demand
              // after the prefix was delivered. An unread stream cannot pass.
              evidence.consumed = true;
              for (let frame = 0; frame < 4; frame++) {
                await new Promise(requestAnimationFrame);
                sample();
              }
              controller.enqueue(bytes.subarray(offset));
              controller.close();
              evidence.released = true;
            },
          },
          { highWaterMark: 0 },
        );
        // Preserve the original URL, status and headers used by Next.
        Object.defineProperty(response, "body", { value: body });
        return response;
      }
      return (expectedId) => {
        trigger.removeEventListener("click", activate, true);
        window.fetch = original;
        observer.disconnect();
        sample();
        return {
          ...evidence,
          target:
            Boolean(expectedId) &&
            attemptId === expectedId &&
            location.pathname === path(expectedId),
        };
      };
    },
    { trigger, ...target },
  );
  await trigger.dispose();

  return async (expectedId = target.attemptId) => {
    const result = await observation
      .evaluate((finish, id) => finish(id), expectedId)
      .catch(() => {
        throw new Error("Candidate title observation unavailable");
      })
      .finally(() => observation.dispose());
    expect(result, "Candidate title continuity (redacted)").toEqual({
      detectsMissing: true,
      continuous: true,
      split: true,
      consumed: true,
      released: true,
      target: true,
    });
    const session = await page.context().newCDPSession(page);
    try {
      await session.send("Accessibility.enable");
      const { node } = await session.send("Accessibility.getRootAXNode");
      expect(
        node.name?.value === "PrüfAI Platform",
        "Named document root",
      ).toBe(true);
    } finally {
      await session.detach();
    }
  };
}

module.exports = { watchCandidateTitle };
