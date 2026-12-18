// Copied into the private failure-log runner only. Nothing from this
// reporter (including its deliberately unsafe control) is forwarded.
const { test, expect } = require("@playwright/test");
const {
  confirmReplay,
  replayEqual,
  readReplayRequest,
  readReplayResponse,
} = require(process.env.PRUFAI_REPLAY_HELPER);
const marker = process.env.PRUFAI_REPLAY_MARKER;
test.use({ trace: "off", screenshot: "off", video: "off" });

if (process.env.PRUFAI_REPLAY_UNSAFE === "1") {
  test("unsafe reporter control", async () => {
    await new Response(marker + " invalid").json();
  });
} else {
  test("malformed replay response", async () => {
    await readReplayResponse(new Response(marker + " invalid"));
  });

  test("malformed replay request", async () => {
    readReplayRequest({ postDataJSON: () => JSON.parse(marker + " invalid") });
  });

  test("persisted answer mismatch", async () => {
    const persisted = await readReplayResponse(
      Response.json({
        responses: [{ revision: 1, payload: { answer: marker } }],
      }),
    );
    expect(
      replayEqual(persisted.responses, [{ revision: 1, payload: {} }]),
      "LiD persisted answer differs",
    ).toBe(true);
  });

  test("retry request mismatch", async () => {
    const request = readReplayRequest({
      postDataJSON: () => ({ payload: marker }),
    });
    expect(replayEqual(request, { payload: null }), "LiD retry differs").toBe(
      true,
    );
  });

  test("paused renderer preserves primary failure", async ({ page }) => {
    const client = await page.context().newCDPSession(page);
    await client.send("Debugger.enable");
    const paused = new Promise((resolve) =>
      client.once("Debugger.paused", resolve),
    );
    const resume = client.send("Runtime.evaluate", { expression: "debugger;" });
    await paused;
    try {
      await confirmReplay(
        async () => {
          throw new Error("LiD original confirmation assertion");
        },
        page,
        {},
      );
    } finally {
      await client.send("Debugger.resume");
      await resume;
    }
  });

  test("closed page preserves primary failure", async ({ page }) => {
    await page.close();
    await confirmReplay(
      async () => {
        throw new Error("LiD closed page assertion");
      },
      page,
      {},
    );
  });
}
