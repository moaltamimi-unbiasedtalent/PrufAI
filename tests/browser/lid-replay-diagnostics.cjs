const { isDeepStrictEqual } = require("node:util");

// Playwright prints parser excerpts and comparison diffs to the job log even
// when trace and screenshot uploads are disabled.
function readReplayRequest(request) {
  try {
    const body = request.postDataJSON();
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {
    // Drop the parser error, including its cause.
  }
  throw new Error("LiD replay request unreadable");
}

async function readReplayResponse(response) {
  try {
    const body = await response.json();
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {
    // Never forward parser excerpts or transport diagnostics.
  }
  throw new Error("LiD replay response unreadable");
}

function replayEqual(actual, expected) {
  try {
    return isDeepStrictEqual(actual, expected);
  } catch {
    throw new Error("LiD replay comparison unavailable");
  }
}

// Test page only. Observe the app's calls, returning the original requests,
// promises and callback results. Never open a database or request another lock.
function watchReplay({ attempt, operation, root, responsePath }) {
  if (window !== top || !location.pathname.endsWith(attempt)) return;
  const facts = Object.create(null);
  window.practiceReplayFacts = facts;
  const suffix = ":attempt:" + encodeURIComponent(attempt);
  const locks = navigator.locks;
  if (locks) {
    const request = locks.request;
    locks.request = function (name, ...args) {
      if (
        typeof name === "string" &&
        name.endsWith(suffix) &&
        args[0]?.ifAvailable === true
      ) {
        const callback = args.pop();
        args.push((lock) => {
          if (lock) facts.lockGranted = true;
          else facts.lockRefused = true;
          return callback(lock);
        });
      }
      return request.call(this, name, ...args);
    };
  }

  for (const event of ["pageshow", "pagehide", "offline", "online"]) {
    window.addEventListener(event, () => {
      facts[event] = true;
    });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) facts.hidden = true;
  });

  // Discard the pre-delete count. Only a later observed read can supply it.
  const store = IDBObjectStore.prototype;
  for (const method of ["delete", "getAll", "getKey"]) {
    const original = store[method];
    store[method] = function (...args) {
      const request = original.apply(this, args);
      if (this.name === "response-outbox") {
        if (method === "delete" && args[0] === operation) {
          facts.deletion = "PENDING";
          delete facts.unresolved;
          const tx = this.transaction;
          tx.addEventListener("complete", () => {
            facts.deletion = "COMMITTED";
          });
          tx.addEventListener("abort", () => {
            facts.deletion = "ABORTED";
          });
        } else if (method === "getAll" && !args.length) {
          request.addEventListener("success", () => {
            facts.unresolved = request.result.filter(
              (item) => item?.attemptId === attempt,
            ).length;
          });
        }
      } else if (
        this.name === "submission-fences" &&
        method === "getKey" &&
        args[0] === attempt
      ) {
        request.addEventListener("success", () => {
          facts.fence = request.result !== undefined;
        });
      }
      return request;
    };
  }

  // JSON parsing is a separate observation from HTTP success and IDB commit.
  const fetch = window.fetch;
  let replay = false;
  window.fetch = function (url, init) {
    const pending = fetch.apply(this, arguments);
    const put = !replay && url === responsePath && init?.method === "PUT";
    const verify =
      replay &&
      url === root + "/runtime" &&
      (init?.method ?? "GET") === "GET" &&
      !facts.runtime;
    if (!put && !verify) return pending;
    replay = true;
    const field = put ? "ack" : "runtime";
    facts[field] = "REQUESTED";
    const signal = init?.signal;
    const abort = () => {
      if (facts[field] === "REQUESTED")
        facts[field] =
          signal.reason?.name === "TimeoutError" ? "TIMED_OUT" : "ABORTED";
    };
    signal?.addEventListener("abort", abort, { once: true });
    const fail = () => {
      if (facts[field] === "REQUESTED") facts[field] = "FAILED";
    };
    pending
      .then((response) => {
        if (!response.ok) return fail();
        const json = response.json;
        response.json = function (...args) {
          const read = json.apply(this, args);
          read.then(() => {
            if (facts[field] === "REQUESTED") facts[field] = "JSON_READ";
          }, fail);
          return read;
        };
      }, fail)
      .catch(() => {});
    return pending;
  };
}

function snapshot() {
  const statuses = Array.from(document.querySelectorAll('[role="status"]'))
    .filter((node) => node.getClientRects().length)
    .map((node) => node.textContent.trim());
  const match = (entries) =>
    Object.keys(entries).find((key) =>
      statuses.some((text) => text.startsWith(entries[key])),
    );
  const submit = Array.from(document.querySelectorAll("button")).find(
    (button) => button.textContent.trim() === "Übung abgeben",
  );
  return {
    ...window.practiceReplayFacts,
    writer: match({
      OWNED: "Die Bearbeitung ist für diesen Browser freigegeben.",
      CHECKING: "Die Bearbeitungsfreigabe wird beim Server geprüft",
      HELD: "Diese Übung ist für einen anderen Browser",
      UNAVAILABLE: "Die Bearbeitungsfreigabe konnte nicht bestätigt werden.",
    }),
    save: match({
      CONFIRMED: "Alle Änderungen sind vom Server bestätigt.",
      SAVING: "Antwort wird gespeichert.",
      FAILED: "Speicherung nicht bestätigt.",
      WAITING: "Antworten warten",
      UNCERTAIN: "Der Speicherstatus konnte",
      CONFLICT: "Eine neuere Antwort",
      OFFLINE: "Offline. Diese Antwort",
      READ_ONLY:
        "Die Bearbeitung ist in diesem Browser noch nicht freigegeben.",
    }),
    blocked:
      submit &&
      (submit.disabled || submit.getAttribute("aria-disabled") === "true"),
  };
}

// Treat even browser-produced diagnostics as untrusted. Never serialize a
// browser object, payload, identifier, message or error.
function diagnostic(facts, witness) {
  const count = facts.unresolved;
  const flag = (value) => (typeof value === "boolean" ? value : "UNKNOWN");
  const category = (value, allowed) =>
    allowed.includes(value) ? value : "UNKNOWN";
  const phases = ["REQUESTED", "JSON_READ", "TIMED_OUT", "ABORTED", "FAILED"];
  return (
    "LID_REPLAY_DIAGNOSTIC = " +
    JSON.stringify({
      operationEqual: flag(witness.operationEqual),
      bodyEqual: flag(witness.bodyEqual),
      revisionEqual: flag(witness.revisionEqual),
      generationEqual: flag(witness.generationEqual),
      http: category(witness.http, [200]),
      ack: category(facts.ack, phases),
      deletion: category(facts.deletion, ["PENDING", "COMMITTED", "ABORTED"]),
      unresolved:
        Number.isInteger(count) && count >= 0 && count <= 100
          ? count
          : "UNKNOWN",
      fence: flag(facts.fence),
      writer: category(facts.writer, [
        "OWNED",
        "CHECKING",
        "HELD",
        "UNAVAILABLE",
      ]),
      lockGranted: flag(facts.lockGranted),
      lockRefused: flag(facts.lockRefused),
      runtime: category(facts.runtime, phases),
      save: category(facts.save, [
        "CONFIRMED",
        "SAVING",
        "FAILED",
        "WAITING",
        "UNCERTAIN",
        "CONFLICT",
        "OFFLINE",
        "READ_ONLY",
      ]),
      blocked: flag(facts.blocked),
      pageshow: flag(facts.pageshow),
      pagehide: flag(facts.pagehide),
      hidden: flag(facts.hidden),
      offline: flag(facts.offline),
      online: flag(facts.online),
    })
  );
}

async function confirmReplay(
  saved,
  page,
  witness,
  emit = (line) => console.log(line),
  deadline = Infinity,
) {
  try {
    await saved();
  } catch (assertion) {
    // Reserve time to report the original error. A stalled renderer must
    // neither consume the whole journey nor emit after this handler returns.
    const budget = Math.min(250, deadline - performance.now() - 250);
    if (budget <= 0) throw assertion;
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    try {
      const expired = new Promise((resolve) => {
        timer = setTimeout(resolve, budget);
      });
      const collect = async () => {
        const facts = await page.evaluate(snapshot).catch(() => ({}));
        if (!signal.aborted) await emit(diagnostic(facts, witness), signal);
      };
      await Promise.race([collect(), expired]);
    } catch {
      // Unavailable diagnostics must never replace the original assertion.
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    throw assertion;
  }
}

module.exports = {
  diagnostic,
  watchReplay,
  confirmReplay,
  readReplayRequest,
  readReplayResponse,
  replayEqual,
};
