const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const {
  confirmReplay,
  readReplayRequest,
  readReplayResponse,
} = require("./lid-replay-diagnostics.cjs");

// The parent requires empty stdout and stderr. Even the deliberately unsafe
// control and any failed comparisons stay in this process's private memory.
async function check() {
  const canary = randomUUID();
  const unsafe = {
    url: "/private?" + canary,
    body: { answer: canary },
    cookie: canary,
  };
  const exposed = (line) => line.includes(canary);
  assert(exposed(JSON.stringify(unsafe)));

  const original = new Error("missing confirmation");
  const fail = async () => {
    throw original;
  };
  const lines = [];
  const capture = (line) => lines.push(line);
  const hostile = async () => {
    throw new Error(canary);
  };
  const run = async (evaluate, witness = {}, emit = capture) => {
    await assert.rejects(
      confirmReplay(fail, { evaluate }, witness, emit),
      (error) => error === original,
    );
  };

  let reads = 0;
  await confirmReplay(async () => {}, { evaluate: () => reads++ }, {}, capture);
  assert.equal(reads, 0);
  assert.equal(lines.length, 0);
  await run(
    async () => ({
      ...unsafe,
      deletion: "COMMITTED",
      unresolved: 0,
      fence: false,
      runtime: "TIMED_OUT",
      blocked: true,
    }),
    { http: 200 },
  );
  await run(async () => ({ deletion: "ABORTED", unresolved: 1 }), {
    http: 200,
  });
  await run(hostile);
  for (const bad of [canary, unsafe, -1, 101, 0.5]) {
    const poison = new Proxy(unsafe, { get: () => bad });
    await run(async () => poison, poison);
  }
  await run(async () => ({}), {}, hostile);

  // Neither synchronous throws nor a promise that never settles may win
  // over the saved-state assertion. Release late work only after it returns.
  const stuck = Promise.withResolvers();
  let emissions = 0;
  const count = () => emissions++;
  await run(() => stuck.promise, {}, count);
  stuck.resolve(unsafe);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(emissions, 0);
  let cancellation;
  await run(
    async () => ({}),
    {},
    (_, signal) => {
      cancellation = signal;
      return new Promise(() => {});
    },
  );
  assert(cancellation.aborted);
  await run(
    () => {
      throw new Error(canary);
    },
    {},
    count,
  );
  await run(
    async () => ({}),
    {},
    () => {
      throw new Error(canary);
    },
  );
  await assert.rejects(
    confirmReplay(fail, { evaluate: count }, {}, count, performance.now()),
    (error) => error === original,
  );
  assert.equal(emissions, 0);

  const unsafeError = () => {
    throw new Error(canary, { cause: unsafe });
  };
  const clean = (error) => !("cause" in error) && !exposed(error.stack);
  assert.throws(() => readReplayRequest({ postDataJSON: unsafeError }), clean);
  await assert.rejects(readReplayResponse({ json: unsafeError }), clean);

  assert.equal(lines.length, 8);
  const [late, aborted, ...unknown] = lines.map((line) => {
    assert(!exposed(line));
    const prefix = "LID_REPLAY_DIAGNOSTIC = ";
    assert(line.startsWith(prefix));
    return JSON.parse(line.slice(prefix.length));
  });
  assert.equal(late.http, 200);
  assert.equal(late.ack, "UNKNOWN");
  assert.equal(late.deletion, "COMMITTED");
  assert.equal(late.unresolved, 0);
  assert.equal(late.fence, false);
  assert.equal(late.runtime, "TIMED_OUT");
  assert.equal(late.blocked, true);
  assert.equal(aborted.deletion, "ABORTED");
  assert.equal(aborted.unresolved, 1);
  assert.equal(aborted.runtime, "UNKNOWN");
  for (const record of unknown)
    assert(Object.values(record).every((item) => item === "UNKNOWN"));
}

// A pending promise by itself does not keep Node alive. Require completion
// even if a diagnostic regresses to waiting on an unsettled promise.
process.exitCode = 1;
check().then(
  () => {
    process.exitCode = 0;
  },
  () => {
    /* Keep child diagnostics private. */
  },
);
