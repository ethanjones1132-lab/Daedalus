import { describe, expect, test } from "bun:test";
import { createLedger, recordBlocker, recordRead, recordWrite, renderStateCard, setSuggestion } from "./work-ledger";
import { USER_BLOCKING_STOPS } from "./selector-loop";
import { runWorkSession, type WorkSegmentFrame, type WorkSessionFrame, type WorkSessionInput } from "./work-session";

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

  test("the stage engine ends on final without calling review", async () => {
    let reviews = 0;
    const result = done(await runWorkSession(makeInput({
      engine: "stage",
      runSegment: async ({ ledger }) => ({
        result: { kind: "done", subtype: "partial", text: "Outcome: partial — a criterion remains open.", final: true },
        ledger,
      }),
      review: async () => {
        reviews += 1;
        return continueReview;
      },
    })));

    expect(reviews).toBe(0);
    expect(result).toMatchObject({ subtype: "partial", code: "delivered_partial" });
    expect(result.text).toContain("Outcome: partial — a criterion remains open.");
  });

  test("two stage segments without newly passing criteria end delivered_partial", async () => {
    let calls = 0;
    let progressCalls = 0;
    const result = done(await runWorkSession(makeInput({
      engine: "stage",
      limits: limits({ noProgressSegments: 2 }),
      runSegment: async ({ ledger }) => {
        calls += 1;
        return { result: { kind: "done", subtype: "partial", text: `Stage report ${calls}.`, final: false }, ledger };
      },
      stageProgress: async () => {
        progressCalls += 1;
        return [];
      },
    })));

    expect(calls).toBe(2);
    expect(progressCalls).toBe(2);
    expect(result).toMatchObject({ subtype: "partial", code: "delivered_partial" });
    expect(result.text).toContain("Stage report 2.");
  });

  test("a final stage success maps to gate_passed", async () => {
    let reviews = 0;
    const result = done(await runWorkSession(makeInput({
      engine: "stage",
      runSegment: async ({ ledger }) => ({
        result: { kind: "done", subtype: "success", text: "Outcome: done", final: true },
        ledger,
      }),
      review: async () => {
        reviews += 1;
        return continueReview;
      },
    })));

    expect(reviews).toBe(0);
    expect(result).toMatchObject({ subtype: "success", code: "gate_passed", text: "Outcome: done\n\nStop: gate_passed" });
  });

  test("stage engine falls back to selector gate handling when the segment has no stage final", async () => {
    let reviews = 0;
    const result = done(await runWorkSession(makeInput({
      engine: "stage",
      runSegment: async ({ ledger }) => ({
        result: { kind: "done", subtype: "success", text: "Read-only answer." },
        ledger,
      }),
      gate: async () => ({ ok: true, refusal: "" }),
      review: async () => { reviews += 1; return continueReview; },
    })));

    expect(result).toMatchObject({ subtype: "success", code: "gate_passed" });
    expect(reviews).toBe(0);
  });

  test("a segment that ends on segment_budget with progress starts the next segment without user input", async () => {
    let now = 1_000;
    let calls = 0;
    let reviews = 0;
    const segments: number[] = [];
    const deadlines: number[] = [];
    const answerFlags: boolean[] = [];
    const cardBudgets: Array<{ segmentsLeft: number; sessionMsLeft: number }> = [];
    const signal = new AbortController().signal;
    const input: WorkSessionInput = {
      ledger: createLedger({ workId: "w1", sessionId: "s1", objective: "finish the task", workspace: "/repo" }),
      limits: limits(),
      signal,
      now: () => now,
      runSegment: async ({ ledger, segment, deadlineAt, allowAnswer, cardBudget }) => {
        calls += 1;
        segments.push(segment);
        deadlines.push(deadlineAt);
        answerFlags.push(allowAnswer);
        cardBudgets.push({ segmentsLeft: cardBudget.segmentsLeft, sessionMsLeft: cardBudget.sessionMsLeft });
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
    expect(segments).toEqual([1, 2]);
    expect(answerFlags).toEqual([true, false]);
    expect(cardBudgets).toEqual([
      { segmentsLeft: 4, sessionMsLeft: 120_000 },
      { segmentsLeft: 3, sessionMsLeft: 119_000 },
    ]);
    expect(deadlines).toEqual([31_000, 32_000]);
    expect(reviews).toBe(1);
    expect(result.kind).toBe("done");
    if (result.kind !== "done") throw new Error("expected a completed work session");
    expect(result).toMatchObject({ subtype: "success", code: "gate_passed" });
    expect(result.text).toBe("Finished.\n\nStop: gate_passed");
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
      "generation_cut_off",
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
      runSegment: async ({ ledger, deadlineAt }) => {
        wallCalls += 1;
        expect(deadlineAt).toBe(1_100);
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
        const read = recordRead(ledger, { path: "result.txt", sha256: "result-hash", from: 1, to: 1 });
        return {
          result: { kind: "done", subtype: "partial", code: "segment_budget", text: "One segment." },
          ledger: setSuggestion(read, { id: "worker", why: "Finish the result." }),
        };
      },
    })));
    expect(capCalls).toBe(1);
    expect(capResult.code).toBe("session_budget");
    const card = renderStateCard(capResult.ledger, {
      audience: "review",
      budget: { segmentsLeft: 0, segmentMsLeft: 30_000, sessionMsLeft: 120_000 },
    });
    expect(capResult.text).toBe(`One segment.\n\n${card}\n\nMetrics: reads 1 (rereads 0) · writes 0 · checks 0 · run_code 0 · tools/request 0\n\nStop: session_budget`);
  });

  test("approvalWaitMs extends the session wall while approvals are counted", async () => {
    const maxWallMs = 60 * 60 * 1000;
    const approvalWaitMs = 10 * 60 * 1000;
    let now = 1_000;
    let calls = 0;
    const sessionDeadlineAts: number[] = [];
    const result = done(await runWorkSession(makeInput({
      now: () => now,
      limits: limits({ maxWallMs, maxSegments: 2 }),
      approvalWaitMs: () => approvalWaitMs,
      runSegment: ({ ledger, sessionDeadlineAt }) => {
        calls += 1;
        sessionDeadlineAts.push(sessionDeadlineAt);
        // 55 minutes of work plus a 10-minute approval wait: real wall time is
        // 65 minutes, but only 55 minutes of it belongs to the session clock.
        now = 1_000 + 55 * 60 * 1000 + approvalWaitMs;
        return {
          result: { kind: "done", subtype: "partial", code: "segment_budget", text: "Paused." },
          ledger: recordWrite(ledger, { path: `s${calls}.txt`, text: "progress" }),
        };
      },
    })));
    expect(sessionDeadlineAts).toEqual([
      1_000 + maxWallMs + approvalWaitMs,
      1_000 + maxWallMs + approvalWaitMs,
    ]);
    expect(calls).toBe(2);
    expect(result.code).toBe("session_budget");
  });

  test("the session wall stays fixed without approvalWaitMs", async () => {
    const maxWallMs = 60 * 60 * 1000;
    let now = 1_000;
    let calls = 0;
    const sessionDeadlineAts: number[] = [];
    const result = done(await runWorkSession(makeInput({
      now: () => now,
      limits: limits({ maxWallMs, maxSegments: 2 }),
      runSegment: ({ ledger, sessionDeadlineAt }) => {
        calls += 1;
        sessionDeadlineAts.push(sessionDeadlineAt);
        now = 1_000 + 55 * 60 * 1000 + 10 * 60 * 1000;
        return {
          result: { kind: "done", subtype: "partial", code: "segment_budget", text: "Paused." },
          ledger: recordWrite(ledger, { path: `s${calls}.txt`, text: "progress" }),
        };
      },
    })));
    expect(sessionDeadlineAts).toEqual([1_000 + maxWallMs]);
    expect(calls).toBe(1);
    expect(result.code).toBe("session_budget");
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

  test("session usage and maxTokens include activity accumulated across two segments", async () => {
    let calls = 0;
    const result = done(await runWorkSession(makeInput({
      limits: limits({ maxTokens: 250 }),
      runSegment: async ({ ledger }) => {
        calls += 1;
        const segmentRequests = calls === 1 ? 2 : 4;
        const segmentTokens = calls === 1 ? 100 : 200;
        return {
          result: { kind: "done", subtype: "partial", code: "segment_budget", text: "Used tokens." },
          ledger: {
            ...ledger,
            usage: {
              ...ledger.usage,
              requests: ledger.usage.requests + segmentRequests,
              promptTokens: (ledger.usage.promptTokens ?? 0) + segmentTokens,
            },
          },
        };
      },
    })));
    expect(calls).toBe(2);
    expect(result.code).toBe("session_budget");
    expect(result.ledger.usage.requests).toBe(7); // segment review adds the third request after segment one
    expect(result.ledger.usage.promptTokens).toBe(300);
  });

  test("a backend outage retries one segment, then ends user_blocked with an external blocker", async () => {
    let calls = 0;
    const result = done(await runWorkSession(makeInput({
      runSegment: async ({ ledger }) => {
        calls += 1;
        const nextLedger = recordBlocker(ledger, { kind: "backend_unavailable", detail: "llama.cpp is unavailable" });
        return {
          result: { kind: "done", subtype: "partial", code: "selector_failed", text: "Backend call failed." },
          ledger: nextLedger,
        };
      },
    })));
    expect(calls).toBe(2);
    expect(result).toMatchObject({ subtype: "partial", code: "user_blocked" });
    expect(result.ledger.blockers.filter((blocker) => blocker.kind === "backend_unavailable")).toHaveLength(2);
  });

  test.each(["code", "reason"] as const)("an outage reported by selector %s records a blocker", async (field) => {
    const result = done(await runWorkSession(makeInput({
      runSegment: async ({ ledger }) => ({
        result: { kind: "done", subtype: "partial", [field]: "llama_cpp_unavailable", text: "Backend call failed." },
        ledger,
      }),
    })));
    expect(result.code).toBe("user_blocked");
    expect(result.ledger.blockers.map(({ kind }) => kind)).toEqual(["backend_unavailable", "backend_unavailable"]);
  });

  test("model text cannot establish a backend outage", async () => {
    let reviews = 0;
    const result = done(await runWorkSession(makeInput({
      limits: limits({ maxSegments: 2 }),
      runSegment: async ({ ledger }) => ({
        result: { kind: "done", subtype: "partial", code: "selector_failed", text: "The docs mention llama_cpp_unavailable." },
        ledger,
      }),
      review: async () => {
        reviews += 1;
        return continueReview;
      },
    })));
    expect(result.code).toBe("session_budget");
    expect(result.ledger.blockers).toEqual([]);
    expect(reviews).toBe(2);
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

  test("selector success still needs the gate and the review sees the refusal", async () => {
    const events: string[] = [];
    const saved: WorkSessionInput["ledger"][] = [];
    const reviews: { card: string; gate: string; segment: number }[] = [];
    const result = done(await runWorkSession(makeInput({
      runSegment: async ({ ledger, segment }) => {
        events.push(`segment ${segment}`);
        return { result: { kind: "done", subtype: "success", text: "Finished." }, ledger };
      },
      gate: async ({ segment }) => {
        events.push(`gate ${segment}`);
        return segment === 1 ? { ok: false, refusal: "Verification is missing." } : { ok: true };
      },
      review: async ({ card, gate, segment }) => {
        events.push("review");
        reviews.push({ card, gate, segment });
        return continueReview;
      },
      saveLedger: (ledger) => saved.push(ledger),
    })));
    expect(events).toEqual(["segment 1", "gate 1", "review", "segment 2", "gate 2"]);
    expect(reviews).toEqual([{
      card: expect.stringContaining("Refused completion: Verification is missing."),
      gate: expect.stringContaining("Verification is missing."),
      segment: 1,
    }]);
    expect(saved).toEqual([
      expect.objectContaining({ segment: 1, terminalSubtype: "partial", refusal: "Verification is missing." }),
      expect.objectContaining({ segment: 2, terminalSubtype: "success" }),
    ]);
    expect(result).toMatchObject({ subtype: "success", code: "gate_passed" });
  });

  test("a passing gate delivers even when the segment exceeded maxTokens", async () => {
    let reviews = 0;
    const result = done(await runWorkSession(makeInput({
      limits: limits({ maxTokens: 4 }),
      runSegment: async ({ ledger }) => ({
        result: { kind: "done", subtype: "partial", code: "segment_budget", text: "Verified the work." },
        ledger: { ...ledger, usage: { ...ledger.usage, completionTokens: 5 } },
      }),
      gate: async () => ({ ok: true }),
      review: async () => {
        reviews += 1;
        return continueReview;
      },
    })));
    expect(result).toMatchObject({ subtype: "success", code: "gate_passed" });
    expect(reviews).toBe(0);
  });

  test.each(["returns its ledger", "rejects"] as const)("Stop cancels an active segment that %s on abort", async (outcome) => {
    const controller = new AbortController();
    const saved: WorkSessionInput["ledger"][] = [];
    let reviews = 0;
    const result = done(await runWorkSession(makeInput({
      signal: controller.signal,
      runSegment: async ({ ledger, signal }) => {
        expect(signal).toBe(controller.signal);
        return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => {
            if (outcome === "rejects") {
              reject(signal.reason);
              return;
            }
            resolve({
              result: { kind: "done", subtype: "partial", text: "Stopped during the segment." },
              ledger: recordWrite(ledger, { path: "partial.txt", text: "saved" }),
            });
          }, { once: true });
          queueMicrotask(() => controller.abort());
        });
      },
      review: async () => {
        reviews += 1;
        return continueReview;
      },
      saveLedger: (ledger) => saved.push(ledger),
    })));
    expect(result).toMatchObject({ subtype: "partial", code: "cancelled" });
    expect(reviews).toBe(0);
    expect(saved.at(-1)).toEqual(result.ledger);
    if (outcome === "returns its ledger") expect(result.ledger.files[0]?.path).toBe("partial.txt");
  });

  test("Stop cancels an active review without requesting a correction", async () => {
    const controller = new AbortController();
    const saved: WorkSessionInput["ledger"][] = [];
    let reviews = 0;
    const result = done(await runWorkSession(makeInput({
      signal: controller.signal,
      review: async ({ signal }) => {
        reviews += 1;
        expect(signal).toBe(controller.signal);
        if (signal.aborted) return continueReview;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve("interrupted JSON"), { once: true });
          queueMicrotask(() => controller.abort());
        });
      },
      saveLedger: (ledger) => saved.push(ledger),
    })));
    expect(result).toMatchObject({ subtype: "partial", code: "cancelled" });
    expect(reviews).toBe(1);
    expect(saved.at(-1)).toEqual(result.ledger);
  });

  test("a superseding user message stops at the next boundary and saves the ledger", async () => {
    let superseded = false;
    let reviews = 0;
    const saved = [] as WorkSessionInput["ledger"][];
    const result = done(await runWorkSession(makeInput({
      superseded: () => superseded,
      runSegment: async ({ ledger }) => {
        superseded = true;
        return {
          result: { kind: "done", subtype: "partial", code: "segment_budget", text: "Partial work." },
          ledger: recordWrite(ledger, { path: "partial.txt", text: "saved" }),
        };
      },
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

  test("each segment is saved once with the accepted review", async () => {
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
    expect(saved).toEqual([1, 2].map(segment => expect.objectContaining({
      segment, terminalSubtype: "partial", nextAction: "Continue the work.",
    })));
  });

  test("a stale approval blocker does not authorize a segment 2 blocked claim", async () => {
    let calls = 0;
    let reviewReason: string | undefined;
    const ledger = recordBlocker(
      { ...createLedger({ workId: "w1", sessionId: "s1", objective: "finish the task", workspace: "/repo" }), segment: 1 },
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

  test("a current approval blocker authorizes stopping and keeps older blockers", async () => {
    const input = makeInput();
    const oldBlocker = { kind: "tool_unavailable", detail: "An earlier tool was unavailable" } as const;
    const frames: WorkSegmentFrame[] = [];
    const saved: WorkSessionInput["ledger"][] = [];
    const result = done(await runWorkSession({
      ...input,
      ledger: recordBlocker(input.ledger, oldBlocker),
      runSegment: async ({ ledger }) => ({
        result: { kind: "done", subtype: "partial", code: "segment_budget", text: "Waiting for approval." },
        ledger: recordBlocker(ledger, { kind: "approval_denied", detail: "The current approval was denied" }),
      }),
      review: async () => JSON.stringify({ decision: "blocked", kind: "approval", needs_user: "Approve the action." }),
      onFrame: (frame) => { if (frame.type === "work_segment") frames.push(frame); },
      saveLedger: (ledger) => saved.push(ledger),
    }));
    expect(result).toMatchObject({ subtype: "partial", code: "user_blocked" });
    expect(frames.map(({ phase, reason }) => [phase, reason])).toEqual([
      ["start", undefined], ["review", "stop_blocked"], ["end", "user_blocked"],
    ]);
    expect(frames[1]).toMatchObject({ needs_user: "Approve the action." });
    expect(frames[2]).toMatchObject({ needs_user: "Approve the action." });
    expect(result.text).toContain("Needs you (model's words): Approve the action.");
    expect(saved.at(-1)?.blockers.map(({ kind }) => kind)).toEqual(["tool_unavailable", "approval_denied"]);
    expect(result.ledger.usage.requests).toBe(1);
  });

  test("a review that throws continues with the fallback next action", async () => {
    const events: string[] = [];
    const result = done(await runWorkSession(makeInput({
      runSegment: async ({ ledger }) => {
        events.push(`segment ${ledger.segment}`);
        return { result: { kind: "done", subtype: "partial", text: "Worked." }, ledger };
      },
      review: async () => {
        events.push("review");
        throw new Error("Review backend failed.");
      },
      gate: async ({ segment }) => segment === 2 ? { ok: true } : { ok: false, refusal: "Work remains." },
      onFrame: ({ phase, reason, next }) => {
        if (phase === "review") events.push(`${reason}: ${next}`);
      },
    })));
    expect(events).toEqual(["segment 1", "review", "continue: Continue the objective.", "segment 2"]);
    expect(result.code).toBe("gate_passed");
  });

  test.each([true, false])("a done review is accepted only if the gate passes on recheck (%s)", async (passes) => {
    let reviewed = false;
    const frames: WorkSegmentFrame[] = [];
    const result = done(await runWorkSession(makeInput({
      limits: limits({ maxSegments: 1 }),
      gate: async () => reviewed && passes ? { ok: true } : { ok: false, refusal: "Evidence has not been confirmed." },
      review: async () => {
        reviewed = true;
        return JSON.stringify({ decision: "done", evidence: ["The check has passed."] });
      },
      onFrame: (frame) => frames.push(frame),
    })));
    expect(frames.find(({ phase }) => phase === "review")?.reason).toBe(passes ? "deliver" : "continue");
    expect(result.code).toBe(passes ? "gate_passed" : "session_budget");
  });

  test("the review deadline is sixty seconds from review start when the wall allows it", async () => {
    let now = 1_000;
    const deadlines: number[] = [];
    await runWorkSession(makeInput({
      now: () => now,
      limits: limits({ maxSegments: 1 }),
      gate: async () => {
        now = 5_000;
        return { ok: false, refusal: "Work remains." };
      },
      review: async ({ deadlineAt }) => {
        deadlines.push(deadlineAt);
        return continueReview;
      },
    }));
    expect(deadlines).toEqual([65_000]);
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
      onFrame: (frame) => { if (frame.type === "work_segment") frames.push(frame); },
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

  test("a direct selector result after the first segment stops partially without leaving the session", async () => {
    let calls = 0;
    const result = done(await runWorkSession(makeInput({
      runSegment: async ({ ledger }) => {
        calls += 1;
        if (calls === 1) return {
          result: { kind: "done", subtype: "partial", code: "segment_budget", text: "Made progress." },
          ledger: recordWrite(ledger, { path: "result.txt", text: "progress" }),
        };
        return { result: { kind: "direct", subtype: "success", text: "unexpected direct answer" }, ledger };
      },
      review: async () => continueReview,
    })));
    expect(calls).toBe(2);
    expect(result).toMatchObject({ kind: "done", subtype: "partial", code: "no_progress" });
    expect(result.text).not.toContain("unexpected direct answer");
  });

  test("a resumed session never offers an answer, even from a recovered segment-0 ledger", async () => {
    const answerFlags: boolean[] = [];
    const result = done(await runWorkSession(makeInput({
      resumed: true,
      runSegment: async ({ ledger, allowAnswer }) => {
        answerFlags.push(allowAnswer);
        return { result: { kind: "direct", subtype: "success", text: "unexpected direct answer" }, ledger };
      },
      review: async () => continueReview,
    })));
    expect(answerFlags).toEqual([false]);
    expect(result).toMatchObject({ kind: "done", subtype: "partial", code: "no_progress" });
    expect(result.text).not.toContain("unexpected direct answer");
  });
});

describe("work metrics", () => {
  test("one work_metrics frame precedes the end frame and carries the session counters", async () => {
    const frames: WorkSessionFrame[] = [];
    const result = done(await runWorkSession(makeInput({
      limits: limits({ maxSegments: 1 }),
      runSegment: async ({ ledger }) => ({
        result: { kind: "done", subtype: "partial", code: "segment_budget", text: "One segment." },
        ledger: recordRead(recordRead(ledger, { path: "a.js", sha256: "h", from: 1, to: 9 }), { path: "a.js", sha256: "h", from: 10, to: 20 }),
      }),
      onFrame: (frame) => { frames.push(frame); },
    })));
    expect(result.code).toBe("session_budget");
    const metricsFrames = frames.filter((frame) => frame.type === "work_metrics");
    expect(metricsFrames).toHaveLength(1);
    expect(metricsFrames[0]).toMatchObject({ type: "work_metrics", reads: 2, rereads: 0, writes: 0, segments: 1, code: "session_budget" });
    const types = frames.map((frame) => frame.type === "work_segment" ? frame.phase : frame.type);
    expect(types.slice(-2)).toEqual(["work_metrics", "end"]);
    expect(result.text).toContain("Metrics: reads 2 (rereads 0)");
  });

  test("a successful session emits metrics but adds no metrics line to the answer", async () => {
    const frames: WorkSessionFrame[] = [];
    const result = done(await runWorkSession(makeInput({
      runSegment: async ({ ledger }) => ({ result: { kind: "done", subtype: "success", text: "Finished." }, ledger }),
      gate: async () => ({ ok: true }),
      onFrame: (frame) => { frames.push(frame); },
    })));
    expect(result.code).toBe("gate_passed");
    expect(frames.some((frame) => frame.type === "work_metrics")).toBe(true);
    expect(result.text).not.toContain("Metrics:");
  });
});
