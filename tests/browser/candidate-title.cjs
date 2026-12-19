const { expect } = require("@playwright/test");

// Arm on the titled outgoing page. A late successful axe snapshot cannot
// erase an earlier untitled commit. Keep Flight bytes in the browser.
async function watchCandidateTitle(page) {
  const observation = await page.evaluateHandle(() => {
    const expected = "PrüfAI Platform";
    function named(doc) {
      return (
        doc.title === expected &&
        doc.head.querySelectorAll("title").length === 1 &&
        doc.getElementsByTagNameNS(doc.documentElement.namespaceURI, "title")
          .length === 1
      );
    }
    const missing = document.implementation.createHTMLDocument();
    const evidence = {
      detectsMissing: !named(missing),
      continuous: document.readyState !== "loading" && named(document),
      split: false,
      released: false,
    };
    const sample = () => {
      if (!named(document)) evidence.continuous = false;
    };
    const observer = new MutationObserver(sample);
    observer.observe(document.head, {
      subtree: true,
      childList: true,
      characterData: true,
    });

    // Exercise the real Next.js response in two pieces. Do not depend on
    // navigation, target visibility or the audit to release the second piece.
    const original = window.fetch;
    window.fetch = async function (...args) {
      const url = new URL(args[0].url ?? args[0], location.href);
      if (
        url.origin !== location.origin ||
        !url.pathname.startsWith("/candidate/exams/de-") ||
        !url.searchParams.has("_rsc")
      )
        return original.apply(this, args);
      const response = await original.apply(this, args);
      if (
        evidence.split ||
        !response.ok ||
        !response.headers.get("content-type")?.includes("text/x-component")
      )
        return response;

      const bytes = new Uint8Array(await response.clone().arrayBuffer());
      const text = new TextDecoder().decode(bytes);
      const row = text
        .split("\n")
        .find((line) => line.includes('"title"') && line.includes(expected));
      if (!row) return response; // A prefetch can omit the head.
      const offset = new TextEncoder().encode(
        text.slice(0, text.indexOf(row)),
      ).length;
      if (!offset || evidence.split) return response;

      evidence.split = true;
      window.fetch = original;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, offset));
          let frames = 0;
          function advance() {
            sample();
            if (++frames < 4) return requestAnimationFrame(advance);
            controller.enqueue(bytes.subarray(offset));
            controller.close();
            evidence.released = true;
          }
          requestAnimationFrame(advance);
        },
      });
      // Keep the response URL, status and headers used by the router.
      Object.defineProperty(response, "body", { value: body });
      return response;
    };
    return () => {
      window.fetch = original;
      observer.disconnect();
      sample();
      return evidence;
    };
  });

  return async () => {
    const result = await observation.evaluate((finish) => finish());
    await observation.dispose();
    expect(result, "Candidate title continuity (redacted)").toEqual({
      detectsMissing: true,
      continuous: true,
      split: true,
      released: true,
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
