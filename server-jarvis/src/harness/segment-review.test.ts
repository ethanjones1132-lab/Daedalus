import { describe, expect, it } from "bun:test";
import { inferenceMetricsSnapshot } from "../inference-metrics";
import { LOCAL_HARNESS_PREFIX } from "./selector-model";
import { parseSegmentReview, requestSegmentReview } from "./segment-review";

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
});

describe("segment review request", () => {
  it("uses a fixed system prefix, thinking off, a JSON schema response format, and a 400-token cap", async () => {
    let requestBody: Record<string, any> | undefined;
    let usage: { prompt: number | null; completion: number | null } | undefined;
    const model = "segment-review-request-contract";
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
          choices: [{ finish_reason: "stop", message: { content: '{"decision":"done","evidence":[]}' } }],
          usage: { prompt_tokens: 21, completion_tokens: 8 },
        });
      },
    });

    expect(result).toBe('{"decision":"done","evidence":[]}');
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
    expect(branches[1].properties.evidence.maxItems).toBe(12);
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
