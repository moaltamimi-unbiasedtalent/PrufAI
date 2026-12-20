const { expect } = require("@playwright/test");

// Arm on the titled outgoing page. A late successful axe snapshot cannot
// erase an earlier untitled commit. Keep Flight bytes in the browser.
function arm(page, trigger, target) {
  return page.evaluateHandle(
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
      let creations = 0;
      let flights = 0;

      function routerRequest(url, headers) {
        if (url.searchParams.size !== 1 || !url.searchParams.has("_rsc"))
          return false;
        try {
          const state = JSON.parse(
            decodeURIComponent(headers.get("next-router-state-tree")),
          );
          return Array.isArray(state) && state.length >= 2;
        } catch {
          return false;
        }
      }

      // The pinned router returns a Flight model row with React elements.
      // A data property called "title" is not a document title element.
      function titleRow(row) {
        if (!/^[0-9a-f]+:/.test(row) || !row.includes('"title"')) return false;
        const title = (node) =>
          Array.isArray(node) &&
          node[0] === "$" &&
          node[1] === "title" &&
          node[3]?.children === expected;
        try {
          const model = JSON.parse(row.slice(row.indexOf(":") + 1));
          return title(model) || (Array.isArray(model) && model.some(title));
        } catch {
          return false;
        }
      }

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
          method === "POST" &&
          url.pathname === creation &&
          !url.search;
        const flight =
          sameOrigin &&
          attemptId &&
          method === "GET" &&
          url.pathname === path(attemptId) &&
          headers.get("rsc") === "1" &&
          routerRequest(url, headers) &&
          !headers.has("next-router-prefetch") &&
          !headers.has("next-router-segment-prefetch") &&
          !["purpose", "sec-purpose"].some((key) =>
            headers.get(key)?.toLowerCase().includes("prefetch"),
          );
        // Reserve at dispatch, before awaiting either response. Keep observing
        // even after a split. Identical eligible readers are ambiguous.
        if ((creating && ++creations > 1) || (flight && ++flights > 1))
          return original.call(this, input, init);
        const response = await original.call(this, input, init);
        if (
          (!creating && !flight) ||
          !response.ok ||
          response.redirected ||
          response.url !== url.href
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
          if (titleRow(row)) break;
          if (end < 0) return response;
          offset = end + 1;
        }
        if (!offset || offset === bytes.length || evidence.split)
          return response;
        evidence.split = true;
        let sent = false;
        let cancelled = false;
        const body = new ReadableStream(
          {
            cancel() {
              cancelled = true;
            },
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
                if (cancelled) return;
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
          unique: flights === 1 && creations === (assignmentId ? 1 : 0),
          target:
            Boolean(expectedId) &&
            attemptId === expectedId &&
            !location.search &&
            location.pathname === path(expectedId),
        };
      };
    },
    { trigger, ...target },
  );
}

// Playwright prints raw transport errors and their causes. Expose only fixed
// categories and never let cleanup mask the first failure.
async function watchCandidateTitle(page, action, target) {
  let trigger, observation;
  try {
    trigger = await action.elementHandle();
    observation = await arm(page, trigger, target);
  } catch {
    try {
      await trigger?.dispose();
    } catch {
      // Preserve the setup failure.
    }
    throw new Error("Candidate title setup unavailable");
  }

  return async (expectedId = target.attemptId) => {
    let session,
      complete = false;
    try {
      let result;
      try {
        result = await observation.evaluate(
          (finish, id) => finish(id),
          expectedId,
        );
      } catch {
        // Try to disarm the page even if the handle call failed.
        try {
          await page.evaluate((finish) => finish(), observation);
        } catch {
          // A closed page or context cannot be accessed.
        }
        throw new Error("Candidate title observation unavailable");
      }
      expect(result, "Candidate title continuity (redacted)").toEqual({
        detectsMissing: true,
        continuous: true,
        split: true,
        consumed: true,
        released: true,
        unique: true,
        target: true,
      });
      let named;
      try {
        session = await page.context().newCDPSession(page);
        await session.send("Accessibility.enable");
        const { node } = await session.send("Accessibility.getRootAXNode");
        named = node.name?.value === "PrüfAI Platform";
      } catch {
        throw new Error("Candidate title accessibility unavailable");
      }
      expect(named, "Named document root").toBe(true);
      complete = true;
    } finally {
      const cleanup = await Promise.allSettled(
        [
          async () => session?.detach(),
          async () => observation.dispose(),
          async () => trigger.dispose(),
        ].map((release) => release()),
      );
      if (complete && cleanup.some((item) => item.status === "rejected"))
        throw new Error("Candidate title cleanup unavailable");
    }
  };
}

module.exports = { watchCandidateTitle };
