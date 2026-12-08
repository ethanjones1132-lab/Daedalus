import { describe, expect, test } from "bun:test";
import { createLedger, recordBlocker, recordRead, recordWrite } from "./work-ledger";
import { USER_BLOCKING_STOPS } from "./selector-loop";
import { runWorkSession, type WorkSegmentFrame, type WorkSessionInput } from "./work-session";

function limits(overrides: Partial<WorkSessionInput["limits"]> = {}): WorkSessionInput["limits"] {
  return {
    maxWallMs: 120_000,
    maxSegments: 4,
    noProgressSegments: 3,
    segmentMs: 30_000,
    maxTokens: null,
    ...overrides,
  };
}

const continueReview = JSON.stringify({ decision: "continue", next: "Continue the work.", why: "More work remains." });

function makeInput(overrides: Partial<WorkSessionInput> = {}): WorkSessionInput {
  return {
    ledger: createLedger({ workId: "w1", sessionId: "s1", objective: "finish the task", workspace: "/repo" }),
    limits: limits(),
    signal: new AbortController().signal,
    now: () => 1_000,
    runSegment: async ({ ledger }) => ({
      result: { kind: "done", subtype: "partial", code: "segment_budget", text: "Paused at the segment limit." },
      ledger,
    }),
    review: async () => continueReview,
    gate: async () => ({ ok: false, refusal: "The objective is incomplete." }),
    saveLedger: () => {},
    ...overrides,
  };
}

function done(result: Awaited<ReturnType<typeof runWorkSession>>) {
  if (result.kind !== "done") throw new Error("expected a completed work session");
  return result;
}

describe("runWorkSession", () => {
  test("selector-loop exposes exactly the user-blocking stops", () => {
    expect([...USER_BLOCKING_STOPS].sort()).toEqual(["cancelled", "write_denied"]);
  });

  test("a segment that ends on segment_budget with progress starts the next segment without user input", async () => {
    let now = 1_000;
    let calls = 0;
    let reviews = 0;
    const segments: number[] = [];
    const signal = new AbortController().signal;
    const input: WorkSessionInput = {
      ledger: createLedger({ workId: "w1", sessionId: "s1", objective: "finish the task", workspace: "/repo" }),
      limits: limits(),
      signal,
      now: () => now,
      runSegment: async ({ ledger, segment }) => {
        calls += 1;
        segments.push(segment);
        now += 1_000;
        return calls === 1
          ? { result: { kind: "done", subtype: "partial", code: "segment_budget", text: "Paused at the segment limit." }, ledger: recordWrite(ledger, { path: "result.txt", text: "verified progress" }) }
          : { result: { kind: "done", subtype: "success", text: "Finished." }, ledger };
      },
      review: async () => {
        reviews += 1;
        return JSON.stringify({ decision: "continue", next: "Complete the remaining work.", why: "The first segment made progress." });
      },
      gate: async () => ({ ok: calls > 1 }),
      saveLedger: () => {},
    };

    const result = await runWorkSession(input);

    expect(calls).toBe(2);
    expect(segments).toEqual([2, 3]);
    expect(reviews).toBe(1);
    expect(result.kind).toBe("done");
    if (result.kind !== "done") throw new Error("expected a completed work session");
    expect(result).toMatchObject({ subtype: "success", code: "gate_passed" });
  });

  test("each non-user selector exit continues", async () => {
    const exits = [
      "segment_budget",
      "finalization",
      "attachment_cap",
      "invalid_choice",
      "completion_refused",
      "missing_deliverable",
      "attachment_abandoned",
      "selector_failed",
    ];
    for (const code of exits) {
      let calls = 0;
      let reviews = 0;
      const result = done(await runWorkSession(makeInput({
        runSegment: async ({ ledger }) => {
          calls += 1;
          return {
            result: calls === 1
              ? { kind: "done", subtype: "partial", code, text: `Stopped: ${code}` }
              : { kind: "done", subtype: "success", text: "Finished." },
            ledger,
          };
        },
        review: async () => {
          reviews += 1;
          return continueReview;
        },
        gate: async () => ({ ok: calls > 1 }),
      })));
      expect(calls).toBe(2);
      expect(reviews).toBe(1);
      expect(result).toMatchObject({ subtype: "success", code: "gate_passed" });
    }
  });

  test("write_denied and cancelled end immediately", async () => {
    for (const [selectorCode, sessionCode] of [["write_denied", "user_blocked"], ["cancelled", "cancelled"]] as const) {
      let calls = 0;
      let reviews = 0;
      const result = done(await runWorkSession(makeInput({
        runSegment: async ({ ledger }) => {
          calls += 1;
          return { result: { kind: "done", subtype: "partial", code: selectorCode, text: "Stopped." }, ledger };
        },
        review: async () => {
          reviews += 1;
          return continueReview;
        },
      })));
      expect(calls).toBe(1);
      expect(reviews).toBe(0);
      expect(result).toMatchObject({ subtype: "partial", code: sessionCode });
    }
  });

  test("two segments without ledger progress end no_progress", async () => {
    let calls = 0;
    let reviews = 0;
    const result = done(await runWorkSession(makeInput({
      limits: limits({ noProgressSegments: 2 }),
      runSegment: async ({ ledger }) => {
        calls += 1;
        return {
          result: { kind: "done", subtype: "partial", code: "segment_budget", text: "Read only." },
          ledger: recordRead(ledger, { path: "same.txt", sha256: "same-hash", from: 1, to: 1 }),
        };
      },
      review: async () => {
        reviews += 1;
        return continueReview;
      },
    })));
    expect(calls).toBe(2);
    expect(reviews).toBe(1);
    expect(result).toMatchObject({ subtype: "partial", code: "no_progress" });
  });

  test("the session wall and segment cap end session_budget", async () => {
    let now = 1_000;
    let wallCalls = 0;
    const wallResult = done(await runWorkSession(makeInput({
      now: () => now,
      limits: limits({ maxWallMs: 100 }),
      runSegment: async ({ ledger }) => {
        wallCalls += 1;
        now = 1_100;
        return { result: { kind: "done", subtype: "partial", code: "segment_budget", text: "Time elapsed." }, ledger };
      },
    })));
    expect(wallCalls).toBe(1);
    expect(wallResult.code).toBe("session_budget");

    let capCalls = 0;
    const capResult = done(await runWorkSession(makeInput({
      limits: limits({ maxSegments: 1 }),
      runSegment: async ({ ledger }) => {
        capCalls += 1;
        return { result: { kind: "done", subtype: "partial", code: "segment_budget", text: "One segment." }, ledger };
      },
    })));
    expect(capCalls).toBe(1);
    expect(capResult.code).toBe("session_budget");
  });

  test("exceeding the token limit ends session_budget", async () => {
    let calls = 0;
    const result = done(await runWorkSession(makeInput({
      limits: limits({ maxTokens: 4 }),
      runSegment: async ({ ledger }) => {
        calls += 1;
        return {
          result: { kind: "done", subtype: "partial", code: "segment_budget", text: "Used tokens." },
          ledger: { ...ledger, usage: { ...ledger.usage, promptTokens: 3, completionTokens: 2 } },
        };
      },
    })));
    expect(calls).toBe(1);
    expect(result.code).toBe("session_budget");
  });

  test("a backend outage retries one segment, then ends user_blocked with an external blocker", async () => {
    let calls = 0;
    const result = done(await runWorkSession(makeInput({
      runSegment: async ({ ledger }) => {
        calls += 1;
        const nextLedger = recordBlocker(ledger, { kind: "backend_unavailable", detail: "llama.cpp is unavailable" });
        return {
          result: { kind: "done", subtype: "partial", code: "selector_failed", text: "llama_cpp_unavailable" },
          ledger: nextLedger,
        };
      },
    })));
    expect(calls).toBe(2);
    expect(result).toMatchObject({ subtype: "partial", code: "user_blocked" });
    expect(result.ledger.blockers.filter((blocker) => blocker.kind === "backend_unavailable")).toHaveLength(2);
  });

  test("the gate passing mid-segment delivers at once", async () => {
    let calls = 0;
    let reviews = 0;
    const result = done(await runWorkSession(makeInput({
      runSegment: async ({ ledger }) => {
        calls += 1;
        return { result: { kind: "done", subtype: "partial", code: "segment_budget", text: "The gate passed." }, ledger };
      },
      review: async () => {
        reviews += 1;
        return continueReview;
      },
      gate: async () => ({ ok: true }),
    })));
    expect(calls).toBe(1);
    expect(reviews).toBe(0);
    expect(result).toMatchObject({ subtype: "success", code: "gate_passed" });
  });

  test("a superseding user message stops at the next boundary and saves the ledger", async () => {
    let checks = 0;
    let reviews = 0;
    const saved = [] as WorkSessionInput["ledger"][];
    const result = done(await runWorkSession(makeInput({
      superseded: () => ++checks > 1,
      runSegment: async ({ ledger }) => ({
        result: { kind: "done", subtype: "partial", code: "segment_budget", text: "Partial work." },
        ledger: recordWrite(ledger, { path: "partial.txt", text: "saved" }),
      }),
      review: async () => {
        reviews += 1;
        return continueReview;
      },
      saveLedger: (ledger) => saved.push(ledger),
    })));
    expect(reviews).toBe(0);
    expect(saved.some((ledger) => ledger.files.some((file) => file.path === "partial.txt"))).toBe(true);
    expect(result).toMatchObject({ subtype: "partial", code: "cancelled" });
  });

  test("the ledger is saved after every segment and every review", async () => {
    let calls = 0;
    let reviews = 0;
    const saved = [] as WorkSessionInput["ledger"][];
    const result = done(await runWorkSession(makeInput({
      limits: limits({ maxSegments: 2, noProgressSegments: 3 }),
      runSegment: async ({ ledger }) => {
        calls += 1;
        return { result: { kind: "done", subtype: "partial", code: "segment_budget", text: `Segment ${calls}.` }, ledger };
      },
      review: async () => {
        reviews += 1;
        return continueReview;
      },
      saveLedger: (ledger) => saved.push(ledger),
    })));
    expect(result.code).toBe("session_budget");
    expect(calls).toBe(2);
    expect(reviews).toBe(2);
    expect(saved).toHaveLength(calls + reviews);
  });

  test("a stale approval blocker does not authorize a segment 2 blocked claim", async () => {
    let calls = 0;
    let reviewReason: string | undefined;
    const ledger = recordBlocker(
      createLedger({ workId: "w1", sessionId: "s1", objective: "finish the task", workspace: "/repo" }),
      { kind: "approval_denied", detail: "Old approval was denied" },
    );
    const result = done(await runWorkSession(makeInput({
      ledger,
      runSegment: async ({ ledger: current }) => {
        calls += 1;
        return {
          result: calls === 1
            ? { kind: "done", subtype: "partial", code: "segment_budget", text: "Needs review." }
            : { kind: "done", subtype: "success", text: "Finished." },
          ledger: current,
        };
      },
      review: async () => JSON.stringify({ decision: "blocked", kind: "approval", needs_user: "Approve the action." }),
      gate: async () => ({ ok: calls > 1 }),
      onFrame: (frame) => {
        if (frame.phase === "review") reviewReason = frame.reason;
      },
    })));
    expect(calls).toBe(2);
    expect(reviewReason).toBe("continue");
    expect(result).toMatchObject({ subtype: "success", code: "gate_passed" });
    expect(result.ledger.blockers).toHaveLength(1);
  });

  test("an invalid review gets one correction with a deadline, then falls back to continue", async () => {
    const gates: string[] = [];
    const deadlines: number[] = [];
    let reviews = 0;
    const result = done(await runWorkSession(makeInput({
      limits: limits({ maxWallMs: 40_000, maxSegments: 1 }),
      review: async ({ gate, deadlineAt }) => {
        gates.push(gate);
        deadlines.push(deadlineAt);
        reviews += 1;
        return reviews === 1 ? "not JSON" : continueReview;
      },
    })));
    expect(reviews).toBe(2);
    expect(gates[1]).toContain("Your previous reply was not valid JSON for the schema.");
    expect(deadlines).toEqual([41_000, 41_000]);
    expect(result.code).toBe("session_budget");
  });

  test("a review that reaches its deadline is treated as undefined without another call", async () => {
    let now = 1_000;
    let reviews = 0;
    let fallbackNext: string | undefined;
    const result = done(await runWorkSession(makeInput({
      now: () => now,
      limits: limits({ maxWallMs: 1_000, maxSegments: 2 }),
      review: async ({ deadlineAt }) => {
        reviews += 1;
        now = deadlineAt;
        return continueReview;
      },
      onFrame: (frame) => {
        if (frame.phase === "review") fallbackNext = frame.next;
      },
    })));
    expect(reviews).toBe(1);
    expect(fallbackNext).toBe("Continue the objective.");
    expect(result.code).toBe("session_budget");
  });

  test("work segment frames expose start, review, and one end reason", async () => {
    const frames: WorkSegmentFrame[] = [];
    const result = done(await runWorkSession(makeInput({
      limits: limits({ maxSegments: 1 }),
      onFrame: (frame) => frames.push(frame),
    })));
    expect(result.code).toBe("session_budget");
    expect(frames.map((frame) => frame.phase)).toEqual(["start", "review", "end"]);
    expect(frames[1]).toMatchObject({ reason: "continue", next: "Continue the work." });
    expect(frames[2]).toMatchObject({ reason: "session_budget" });
    expect(frames.every((frame) => frame.session_ms_left >= 0)).toBe(true);
  });

  test("a direct selector result returns immediately", async () => {
    let reviews = 0;
    const result = await runWorkSession(makeInput({
      runSegment: async ({ ledger }) => ({ result: { kind: "direct", subtype: "success", text: "" }, ledger }),
      review: async () => {
        reviews += 1;
        return continueReview;
      },
    }));
    expect(result).toEqual({ kind: "direct" });
    expect(reviews).toBe(0);
  });
});
