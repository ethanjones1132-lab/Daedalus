import { describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { inferenceMetricsSnapshot } from "../inference-metrics";
import { defaultTimeoutScheduler } from "../stream-liveness";
import { LOCAL_HARNESS_PREFIX } from "./selector-model";
import { acceptReview, parseSegmentReview, requestSegmentReview, SEGMENT_REVIEW_SYSTEM } from "./segment-review";
import { createLedger, recordBlocker, setRequirements, type WorkLedger } from "./work-ledger";

function reviewLedger(): WorkLedger {
  return createLedger({ workId: "work-review", sessionId: "session-review", objective: "Complete the objective", workspace: "." });
}

describe("segment review acceptance", () => {
  it("done is delivered only when the gate passed", () => {
    const ledger = reviewLedger();
    const review = { decision: "done", evidence: ["checks passed"] } as const;

    expect(acceptReview(review, ledger, { ok: true })).toEqual({
      decision: { action: "deliver" },
      ledger,
    });
    expect(acceptReview(review, ledger, { ok: false, refusal: "The required check failed." })).toEqual({
      decision: {
        action: "continue",
        next: "Continue the objective.",
        refusal: "The required check failed.",
      },
      ledger,
    });
  });

  it("blocked approval needs an approval_denied blocker in the ledger", () => {
    const review = { decision: "blocked", kind: "approval", needs_user: "Approve the action" } as const;
    const ledger = recordBlocker(reviewLedger(), { kind: "approval_denied", detail: "Permission was denied" });
    const accepted = acceptReview(review, ledger, { ok: true });

    expect(accepted).toEqual({
      decision: { action: "stop_blocked", needs_user: "Approve the action", kind: "approval" },
      ledger,
    });

    const refused = acceptReview(review, reviewLedger(), { ok: true });
    expect(refused.decision).toEqual({
      action: "continue",
      next: "Continue the objective.",
      refusal: "No denied approval is recorded, so this is not blocked on you.",
    });
  });

  it("blocked missing_tool needs a tool_unavailable blocker", () => {
    const review = { decision: "blocked", kind: "missing_tool", needs_user: "Install the formatter" } as const;
    const ledger = recordBlocker(reviewLedger(), { kind: "tool_unavailable", detail: "formatter is unavailable" });

    expect(acceptReview(review, ledger, { ok: true })).toEqual({
      decision: { action: "stop_blocked", needs_user: "Install the formatter", kind: "missing_tool" },
      ledger,
    });
    expect(acceptReview(review, reviewLedger(), { ok: true }).decision).toMatchObject({
      action: "continue",
      refusal: "No unavailable tool is recorded, so this is not blocked on you.",
    });
  });

  it("blocked external needs a backend_unavailable blocker", () => {
    const review = { decision: "blocked", kind: "external", needs_user: "Restore the service" } as const;
    const ledger = recordBlocker(reviewLedger(), { kind: "backend_unavailable", detail: "the service is unavailable" });

    expect(acceptReview(review, ledger, { ok: true })).toEqual({
      decision: { action: "stop_blocked", needs_user: "Restore the service", kind: "external" },
      ledger,
    });
    expect(acceptReview(review, reviewLedger(), { ok: true }).decision).toMatchObject({
      action: "continue",
      refusal: "No unavailable backend is recorded, so this is not blocked on you.",
    });
  });

  it("blocked ambiguous_request is accepted once, and only before any requirement is verified", () => {
    const review = { decision: "blocked", kind: "ambiguous_request", needs_user: "Which target should I use?" } as const;
    const ledger = reviewLedger();
    const first = acceptReview(review, ledger, { ok: true });

    expect(first).toEqual({
      decision: { action: "stop_blocked", needs_user: "Which target should I use?", kind: "ambiguous_request" },
      ledger: { ...ledger, ambiguousClaims: 1 },
    });

    const verifiedLedger = setRequirements(ledger, [
      { id: "R1", text: "Choose a destination", state: "verified", evidence: "destination confirmed" },
    ]);
    expect(acceptReview(review, verifiedLedger, { ok: true }).decision).toMatchObject({
      action: "continue",
      refusal: "A requirement is already verified, so this is not blocked on you.",
    });
  });

  it("the second ambiguity claim is refused and work continues", () => {
    const review = { decision: "blocked", kind: "ambiguous_request", needs_user: "Which target should I use?" } as const;
    const ledger = { ...reviewLedger(), ambiguousClaims: 1, nextAction: "Inspect the available targets" };

    expect(acceptReview(review, ledger, { ok: true })).toEqual({
      decision: {
        action: "continue",
        next: "Inspect the available targets",
        refusal: "An ambiguity claim was already accepted, so this is not blocked on you.",
      },
      ledger,
    });
  });

  it("an undefined review continues with the ledger's nextAction or, failing that, the first unresolved requirement", () => {
    const review = reviewLedger();
    const ledger = setRequirements(review, [
      { id: "R1", text: "Read the settings", state: "verified", evidence: "settings read" },
      { id: "R2", text: "Update the parser", state: "unverified", evidence: null },
      { id: "R3", text: "Run the checks", state: "open", evidence: null },
    ]);

    expect(acceptReview(undefined, { ...ledger, nextAction: "Continue the parser change" }, { ok: true })).toEqual({
      decision: { action: "continue", next: "Continue the parser change" },
      ledger: { ...ledger, nextAction: "Continue the parser change" },
    });
    expect(acceptReview(undefined, ledger, { ok: true })).toEqual({
      decision: { action: "continue", next: "Resolve R2: Update the parser" },
      ledger,
    });
  });

  it("continue stores the model's next action in the returned ledger", () => {
    const ledger = reviewLedger();
    const next = "Run the focused tests";

    expect(acceptReview({ decision: "continue", next, why: "The tests have not run" }, ledger, { ok: true })).toEqual({
      decision: { action: "continue", next },
      ledger: { ...ledger, nextAction: next },
    });
    expect(ledger.nextAction).toBeNull();
  });
});

describe("segment review parsing", () => {
  it("parses each decision", () => {
    expect(parseSegmentReview('{"decision":"continue","next":"Read the failing test","why":"It identifies the remaining gap"}'))
      .toEqual({ decision: "continue", next: "Read the failing test", why: "It identifies the remaining gap" });
    expect(parseSegmentReview('```json\n{"decision":"done","evidence":["server-jarvis/src/harness/segment-review.test.ts passes"]}\n```'))
      .toEqual({ decision: "done", evidence: ["server-jarvis/src/harness/segment-review.test.ts passes"] });
    expect(parseSegmentReview(' {"decision":"blocked","kind":"approval","needs_user":"Approve the requested action"} '))
      .toEqual({ decision: "blocked", kind: "approval", needs_user: "Approve the requested action" });
  });

  it("rejects a continue without next, a done without evidence, and an unknown blocked kind", () => {
    expect(parseSegmentReview('{"decision":"continue","why":"No next action"}')).toBeUndefined();
    expect(parseSegmentReview('{"decision":"done"}')).toBeUndefined();
    expect(parseSegmentReview('{"decision":"continue","next":"","why":"No action"}')).toBeUndefined();
    expect(parseSegmentReview('{"decision":"done","evidence":[""]}')).toBeUndefined();
    expect(parseSegmentReview('{"decision":"blocked","kind":"unknown","needs_user":"Help"}')).toBeUndefined();
  });

  it("truncates review fields to their documented limits", () => {
    const review = parseSegmentReview(JSON.stringify({
      decision: "continue",
      next: "n".repeat(301),
      why: "w".repeat(301),
    }));
    expect(review).toEqual({ decision: "continue", next: "n".repeat(300), why: "w".repeat(300) });

    const blocked = parseSegmentReview(JSON.stringify({
      decision: "blocked",
      kind: "external",
      needs_user: "u".repeat(401),
    }));
    expect(blocked).toEqual({ decision: "blocked", kind: "external", needs_user: "u".repeat(400) });

    const done = parseSegmentReview(JSON.stringify({
      decision: "done",
      evidence: Array.from({ length: 13 }, () => "e".repeat(201)),
    }));
    expect(done).toEqual({ decision: "done", evidence: Array.from({ length: 12 }, () => "e".repeat(200)) });
  });

  it("rejects a done review with no evidence lines", () => {
    expect(parseSegmentReview('{"decision":"done","evidence":[]}')).toBeUndefined();
  });

  it("retains an emoji at each text field's truncation boundary", () => {
    const action = `${"n".repeat(299)}😀`;
    const explanation = `${"w".repeat(299)}😀`;
    const evidence = `${"e".repeat(199)}😀`;
    const question = `${"u".repeat(399)}😀`;

    expect(parseSegmentReview(JSON.stringify({ decision: "continue", next: `${action}x`, why: `${explanation}x` })))
      .toEqual({ decision: "continue", next: action, why: explanation });
    expect(parseSegmentReview(JSON.stringify({ decision: "done", evidence: [`${evidence}x`] })))
      .toEqual({ decision: "done", evidence: [evidence] });
    expect(parseSegmentReview(JSON.stringify({ decision: "blocked", kind: "external", needs_user: `${question}x` })))
      .toEqual({ decision: "blocked", kind: "external", needs_user: question });
  });
});

describe("segment review request", () => {
  it("uses a fixed system prefix, thinking off, a JSON schema response format, and a 400-token cap", async () => {
    let requestBody: Record<string, any> | undefined;
    let usage: { prompt: number | null; completion: number | null } | undefined;
    const model = "segment-review-request-contract";
    const completion = '{"decision":"done","evidence":["Checks passed"]}';
    const result = await requestSegmentReview({
      url: "http://127.0.0.1:8080/v1/chat/completions",
      model,
      card: "Work ledger card (yours)",
      gate: "Checks: 2 passed, 0 failed",
      signal: new AbortController().signal,
      session_id: "session-segment-review-contract",
      run_id: "run-segment-review-contract",
      onUsage: (value) => { usage = value; },
      fetch: async (_url, init) => {
        requestBody = JSON.parse(String(init?.body));
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: completion } }],
          usage: { prompt_tokens: 21, completion_tokens: 8 },
        });
      },
    });

    expect(result).toBe(completion);
    expect(requestBody?.messages).toEqual([
      {
        role: "system",
        content: `${LOCAL_HARNESS_PREFIX} You are reviewing your own unfinished work. Read the state card and the gate verdict. Reply with one JSON object: continue with one concrete next action, done with the evidence lines, or blocked only when the user must act.`,
      },
      { role: "user", content: "State card:\nWork ledger card (yours)\n\nGate verdict:\nChecks: 2 passed, 0 failed" },
    ]);
    expect(requestBody?.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(requestBody?.max_tokens).toBe(400);
    expect(requestBody?.response_format).toMatchObject({ type: "json_schema", json_schema: { strict: true } });
    const branches = requestBody?.response_format.json_schema.schema.oneOf;
    expect(branches).toHaveLength(3);
    expect(branches.map((branch: any) => [branch.properties.decision.const, branch.required])).toEqual([
      ["continue", ["decision", "next", "why"]],
      ["done", ["decision", "evidence"]],
      ["blocked", ["decision", "kind", "needs_user"]],
    ]);
    expect(branches[0].properties.next.maxLength).toBe(300);
    expect(branches[0].properties.why.maxLength).toBe(300);
    expect(branches[1].properties.evidence).toMatchObject({ minItems: 1, maxItems: 12 });
    expect(branches[1].properties.evidence.items.maxLength).toBe(200);
    expect(branches[2].properties.needs_user.maxLength).toBe(400);
    expect(usage).toEqual({ prompt: 21, completion: 8 });
    const attempt = inferenceMetricsSnapshot().recent_attempts.find((entry) => {
      const value = entry as Record<string, unknown>;
      return value.stage === "segment_review" && value.model === model;
    });
    expect(attempt).toMatchObject({
      session_id: "session-segment-review-contract",
      run_id: "run-segment-review-contract",
      stage: "segment_review",
      provider: "llama_cpp",
      outcome: "success",
    });
  });

  it("standards are appended to the review system prompt", async () => {
    const bodies: Array<Record<string, any>> = [];
    const fetchMock = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: '{"decision":"done","evidence":["Checks passed"]}' } }],
      });
    }) as typeof fetch;
    const base = {
      url: "http://127.0.0.1:8080/v1/chat/completions",
      model: "segment-review-standards",
      card: "Work ledger card (yours)",
      gate: "Checks: 2 passed, 0 failed",
      signal: new AbortController().signal,
      fetch: fetchMock,
    };
    await requestSegmentReview({ ...base, standards: "Review (good output): X" });
    await requestSegmentReview(base);
    await requestSegmentReview({ ...base, standards: "" });

    expect(bodies[0]?.messages[0].content).toBe(SEGMENT_REVIEW_SYSTEM + "\n\n" + "Review (good output): X");
    expect(bodies[1]?.messages[0].content).toBe(SEGMENT_REVIEW_SYSTEM);
    expect(bodies[2]?.messages[0].content).toBe(SEGMENT_REVIEW_SYSTEM);
  });

  it("stops a pending segment review at the shared segment budget cutoff", async () => {
    const timers = new Map<unknown, { at: number; callback: () => void }>();
    const schedule = spyOn(defaultTimeoutScheduler, "setTimeout").mockImplementation((callback, delayMs) => {
      const timer = { at: Date.now() + delayMs, callback };
      timers.set(timer, timer);
      return timer;
    });
    const clear = spyOn(defaultTimeoutScheduler, "clearTimeout").mockImplementation((timer) => { timers.delete(timer); });
    const advanceTo = (at: number) => {
      setSystemTime(at);
      for (const [handle, timer] of timers) {
        if (timer.at > at) continue;
        timers.delete(handle);
        timer.callback();
      }
    };

    try {
      setSystemTime(10_000);
      await expect(requestSegmentReview({
        deadlineAt: 13_000,
        url: "http://127.0.0.1:8080/v1/chat/completions",
        model: "segment-review-deadline",
        card: "card",
        gate: "gate",
        signal: new AbortController().signal,
        fetch: async (_url, { signal }) => {
          const response = Response.json({ choices: [{ message: { content: '{"decision":"done","evidence":["Checked"]}' } }] });
          const readJson = response.json.bind(response);
          response.json = async () => {
            advanceTo(11_999);
            expect(signal?.aborted).toBe(false);
            advanceTo(12_000);
            if (signal?.aborted) throw new Error("review response aborted");
            return readJson();
          };
          return response;
        },
      })).rejects.toMatchObject({ stopCause: "segment_budget" });
    } finally {
      clear.mockRestore();
      schedule.mockRestore();
      setSystemTime();
    }
  });

  it("returns an empty string for a length-limited completion that parses as undefined", async () => {
    const reply = await requestSegmentReview({
      url: "http://127.0.0.1:8080/v1/chat/completions",
      model: "segment-review-length-limited",
      card: "card",
      gate: "gate",
      signal: new AbortController().signal,
      fetch: async () => Response.json({
        choices: [{ finish_reason: "length", message: { content: '{"decision":"continue"' } }],
      }),
    });

    expect(reply).toBe("");
    expect(() => parseSegmentReview(reply)).not.toThrow();
    expect(parseSegmentReview(reply)).toBeUndefined();
  });

  it("returns undefined without throwing for an empty or malformed reply", () => {
    expect(() => parseSegmentReview("")).not.toThrow();
    expect(parseSegmentReview("")).toBeUndefined();
    expect(() => parseSegmentReview("not JSON")).not.toThrow();
    expect(parseSegmentReview("not JSON")).toBeUndefined();
  });
});
