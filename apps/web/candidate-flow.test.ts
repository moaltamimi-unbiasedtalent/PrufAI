import { afterEach, describe, expect, it, vi } from "vitest";

import {
  candidateApi,
  type CandidateAssignment,
  type RuntimeState,
} from "./app/candidate/api";

import { assignmentView } from "./app/candidate/assignment-view";

const runtime = (status: string): RuntimeState => ({
  attempt_id: "attempt-1",
  status,
  server_now: "2026-10-03T10:00:00Z",
  started_at: status === "IN_PROGRESS" ? "2026-10-03T10:00:00Z" : null,
  deadline_at: status === "IN_PROGRESS" ? "2026-10-03T11:00:00Z" : null,
  runtime_plan_checksum: "checksum",
  runtime_plan: {
    duration_seconds: 3600,
    modules: [
      {
        module_id: "module-1",
        sections: [
          {
            section_id: "section-1",
            navigation_mode: "LINEAR",
            tasks: [
              {
                task_id: "task-1",
                response_mode: "TEXT",
                navigation_mode: "LINEAR",
                items: [
                  {
                    binding_id: "binding-1",
                    response_mode: "TEXT",
                    content: { prompt: "Safe prompt" },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  session: { current_binding_id: "binding-1" },
  responses: [],
});

describe("candidate API flow boundary", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("forwards cancellation on a read-only, uncached assignment request", async () => {
    const controller = new AbortController();
    const read = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json([]),
    );
    vi.stubGlobal("fetch", read);

    await expect(candidateApi.assignments(controller.signal)).resolves.toEqual(
      [],
    );
    expect(read).toHaveBeenCalledOnce();
    const [url, init] = read.mock.calls[0];
    expect(url).toBe("/api/v1/candidate/exam-assignments");
    expect(init?.signal).toBe(controller.signal);
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(init?.cache).toBe("no-store");
    expect(init?.credentials).toBe("same-origin");
  });

  it("follows assignment → pre-start → start → save → navigate → submit", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const responses = [
      [
        {
          id: "assignment-1",
          status: "ASSIGNED",
          available_from: null,
          available_until: null,
          maximum_attempts: 1,
          attempts: [],
        },
      ],
      {
        id: "attempt-1",
        status: "READY",
        attempt_number: 1,
        started_at: null,
        deadline_at: null,
        submitted_at: null,
        expired_at: null,
        runtime_plan_checksum: "checksum",
      },
      runtime("READY"),
      runtime("IN_PROGRESS"),
      { response_id: "response-1", revision: 1, payload: { text: "answer" } },
      { current_binding_id: "binding-1" },
      {
        id: "attempt-1",
        status: "SUBMITTED",
        attempt_number: 1,
        started_at: "2026-10-03T10:00:00Z",
        deadline_at: "2026-10-03T11:00:00Z",
        submitted_at: "2026-10-03T10:10:00Z",
        expired_at: null,
        runtime_plan_checksum: "checksum",
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          body: init?.body as string | undefined,
        });
        return new Response(JSON.stringify(responses.shift()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const assignments = await candidateApi.assignments();
    expect(assignments[0].status).toBe("ASSIGNED");
    await candidateApi.createAttempt("assignment-1");
    await candidateApi.runtime("attempt-1");
    await candidateApi.start("attempt-1");
    await candidateApi.save(
      "attempt-1",
      "binding-1",
      { text: "answer" },
      0,
      "operation-1",
    );
    await candidateApi.navigate("attempt-1", "binding-1");
    await candidateApi.submit("attempt-1");

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "GET /api/v1/candidate/exam-assignments",
      "POST /api/v1/candidate/exam-assignments/assignment-1/attempts",
      "GET /api/v1/candidate/exam-attempts/attempt-1/runtime",
      "POST /api/v1/candidate/exam-attempts/attempt-1/start",
      "PUT /api/v1/candidate/exam-attempts/attempt-1/responses/binding-1",
      "POST /api/v1/candidate/exam-attempts/attempt-1/navigate?binding_id=binding-1",
      "POST /api/v1/candidate/exam-attempts/attempt-1/submit",
    ]);
    expect(calls[4].body).toContain("operation-1");
  });
});

describe("My exams assignment presentation", () => {
  const instant = "2030-05-01T10:00:00Z";
  const now = Date.parse(instant);
  const from = "2030-05-01T12:00:00+02:00";
  const until = "2030-05-01T10:01:00Z";
  const row: CandidateAssignment = {
    id: "reading",
    status: "ASSIGNED",
    available_from: null,
    available_until: null,
    maximum_attempts: 1,
    attempts: [],
  };
  const view = (changes: Partial<CandidateAssignment>, time = now) =>
    assignmentView({ ...row, ...changes }, time);
  const attempt = (status: string) => ({
    id: "prior",
    status,
    attempt_number: 1,
  });

  it("uses the same half-open interval for the status, action and next transition", () => {
    const bounds = { available_from: from, available_until: until };
    expect(view(bounds, now - 1)).toMatchObject({
      status: "Not yet available",
      nextChange: now,
    });
    expect(view(bounds, now - 1).href).toBeUndefined();
    expect(view(bounds)).toMatchObject({
      status: "Available",
      href: "/candidate/exams/assignment-reading",
      nextChange: Date.parse(until),
    });
    expect(view(bounds, Date.parse(until) - 1).label).toBe("Prepare exam");
    const ended = view(bounds, Date.parse(until));
    expect(ended.status).toBe("Expired");
    expect(ended.href).toBeUndefined();
    expect(ended.nextChange).toBeUndefined();
  });

  it("only explicit null denotes an unbounded side and a fractional start cannot open early", () => {
    expect(view({}).label).toBe("Prepare exam");
    expect(view({ available_until: until }).label).toBe("Prepare exam");
    expect(view({ available_from: instant, status: "AVAILABLE" }).label).toBe(
      "Prepare exam",
    );
    const micro = { available_from: "2030-05-01T10:00:00.000001+00:00" };
    expect(view(micro).nextChange).toBe(now + 1);
    expect(view(micro).href).toBeUndefined();
    expect(view(micro, now + 1).label).toBe("Prepare exam");
  });

  it.each([
    undefined,
    "",
    "tomorrow",
    "2030-05-01",
    "2030-02-29T04:00:00Z",
    "2030-05-01T10:00:00",
    "2030-05-01T24:00:00Z",
    "2030-01-01T10:00:00+24:00",
  ])("does not grant preparation from malformed dates (%s)", (bad) => {
    for (const changes of [{ available_from: bad }, { available_until: bad }]) {
      const current = view(changes);
      expect(current.status).toBe("Availability unknown");
      expect(current.href).toBeUndefined();
      expect(current.nextChange).toBeUndefined();
    }
  });

  it("rejects reversed and empty windows", () => {
    for (const available_from of [from, until]) {
      expect(view({ available_from, available_until: instant }).status).toBe(
        "Availability unknown",
      );
    }
  });

  it.each(["CANCELLED", "EXPIRED", "COMPLETED"] as const)(
    "never creates a new route for %s",
    (status) => {
      const current = view({ status, available_from: until });
      expect(current.status.toUpperCase()).toBe(status);
      expect(current.href).toBeUndefined();
      expect(current.nextChange).toBeUndefined();
    },
  );

  it.each([
    ["READY", "Continue preparation"],
    ["IN_PROGRESS", "Resume"],
    ["SUBMITTED", "View submitted state"],
  ])(
    "uses the %s attempt instead of offering another slot",
    (status, label) => {
      const current = view({
        attempts: [attempt(status)],
        available_until: instant,
      });
      expect(current).toMatchObject({ label, href: "/candidate/exams/prior" });
      expect(current.nextChange).toBeUndefined();
    },
  );

  it("counts every used slot and never links back to a spent attempt", () => {
    const attempts = [attempt("EXPIRED")];
    expect(view({ attempts }).href).toBeUndefined();
    expect(view({ attempts, maximum_attempts: 2 }).href).toBe(
      "/candidate/exams/assignment-reading",
    );
    expect(
      view({ attempts, maximum_attempts: 2, available_until: instant }).href,
    ).toBeUndefined();
    expect(
      view({
        attempts: [
          ...attempts,
          { id: "last", status: "READY", attempt_number: 2 },
        ],
        maximum_attempts: 2,
      }).href,
    ).toBe("/candidate/exams/last");
    for (const maximum_attempts of [0, -1, 1.5, NaN])
      expect(view({ maximum_attempts }).href).toBeUndefined();
    expect(
      view({ attempts: [attempt("UNKNOWN")], maximum_attempts: 2 }).href,
    ).toBeUndefined();
  });
});

describe("direct assignment preparation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("can cancel an explicit creation without changing its request body", async () => {
    const controller = new AbortController();
    const calls: RequestInit[] = [];
    vi.stubGlobal(
      "fetch",
      async (_input: RequestInfo | URL, init: RequestInit) => {
        calls.push(init);
        return Response.json({ id: "created" });
      },
    );
    await candidateApi.createAttempt("assignment", "DE-BE", controller.signal);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].signal).toBe(controller.signal);
    expect(calls[0].body).toBe(JSON.stringify({ bundesland: "DE-BE" }));
  });

  it.each([
    ["READY", "ready"],
    ["IN_PROGRESS", "resume"],
    ["SUBMITTED", "submitted"],
    ["EXPIRED", "limit"],
  ])("keeps %s distinct from new preparation", (status, kind) => {
    const row: CandidateAssignment = {
      id: "one",
      status: "ASSIGNED",
      available_from: null,
      available_until: null,
      attempts: [{ id: "prior", status, attempt_number: 1 }],
      maximum_attempts: 1,
    };
    expect(assignmentView(row, 0).kind).toBe(kind);
    expect(assignmentView({ ...row, attempts: [] }, 0).kind).toBe("prepare");
  });
});
