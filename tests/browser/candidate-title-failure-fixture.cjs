// Only run inside check-failure-logs.cjs, with the reporter piped privately.
const { test } = require("@playwright/test");
const { watchCandidateTitle } = require(process.env.PRUFAI_TITLE_HELPER);
const marker = process.env.PRUFAI_TITLE_MARKER;
const { access, response, form } = JSON.parse(
  process.env.PRUFAI_FAILURE_LOG_SENTINELS,
);
test.use({ trace: "off", screenshot: "off", video: "off" });

function fault() {
  throw new Error(
    "Protocol error " + marker + " " + [access, response, form].join(" "),
  );
}

if (process.env.PRUFAI_TITLE_UNSAFE === "1") {
  test("unsafe title control", fault);
} else {
  for (const stage of [
    "setup",
    "evaluate",
    "create",
    "send",
    "detached",
    "trigger",
    "dispose",
    "detach",
  ]) {
    test("title fault " + stage, async ({ page }) => {
      await page.route("**/*", (route) =>
        route.fulfill(
          new URL(route.request().url()).pathname === "/"
            ? {
                contentType: "text/html;charset=utf-8",
                body: `<!doctype html><title>PrüfAI Platform</title>
                  <p>Candidate ${form}</p>
                  <a href="/candidate/exams/de-${marker}">View submitted state</a>
                  <button>Start</button>`,
              }
            : {
                contentType: "text/x-component",
                body:
                  '0:["' +
                  marker +
                  '"]\n1:[["$","title","0",{"children":"PrüfAI Platform"}]]\n',
              },
        ),
      );
      await page.goto("/");
      const submitted = page.getByRole("link", {
        name: "View submitted state",
      });
      await submitted.waitFor({ state: "visible" });
      await page.getByText("Candidate " + form).waitFor({ state: "visible" });
      const action = stage === "setup" ? submitted : page.getByRole("button");
      const arm = page.evaluateHandle.bind(page);
      page.evaluateHandle = async (fn, input) => {
        if (stage === "setup") fault();
        const handle = await arm(fn, input);
        if (stage === "trigger") input.trigger.dispose = fault;
        if (stage === "evaluate") handle.evaluate = fault;
        if (stage === "dispose" || stage === "evaluate") handle.dispose = fault;
        return handle;
      };
      const finish = await watchCandidateTitle(page, action, {
        attemptId: marker,
      });
      await action.click();
      await page.evaluate(async (id) => {
        const path = "/candidate/exams/de-" + id;
        const response = await fetch(path + "?_rsc=test", {
          headers: {
            RSC: "1",
            "Next-Router-State-Tree": encodeURIComponent(
              JSON.stringify(["", {}]),
            ),
          },
        });
        for await (const chunk of response.body) void chunk;
        history.replaceState(null, "", path);
      }, marker);
      const context = page.context();
      const connect = context.newCDPSession.bind(context);
      context.newCDPSession = async (target) => {
        if (stage === "create") fault();
        const session = await connect(target);
        if (stage === "detached") await session.detach();
        if (stage === "send") session.send = fault;
        if (stage === "detach" || stage === "send") session.detach = fault;
        return session;
      };
      await finish();
    });
  }
}
