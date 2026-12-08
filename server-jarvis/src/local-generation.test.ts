import { expect, test } from "bun:test";
import { applyLlamaGenerationBounds, createLocalReasoningGuard, normalizeLlamaOutputTokens } from "./local-generation";

test("repairs invalid disk limits and honors a small completion request", () => {
  expect(normalizeLlamaOutputTokens(200_000)).toBe(4_096);
  expect(normalizeLlamaOutputTokens(0)).toBe(4_096);
  expect(normalizeLlamaOutputTokens(256)).toBe(256);
  const request = { max_tokens: 256, messages: [{ role: "user", content: "Hello" }] };
  expect(applyLlamaGenerationBounds(request, 32_768, 4_096)).toBe(192);
  expect(request).toMatchObject({ max_tokens: 256, reasoning_budget_tokens: 192 });
});

test("the configured completion cap is unchanged", () => {
  const configuredCap = 3_072;
  const request = { max_tokens: configuredCap, messages: [{ role: "user", content: "Make one small edit" }] };
  applyLlamaGenerationBounds(request, 32_768, 1_024);
  expect(request.max_tokens).toBe(configuredCap);
  expect(normalizeLlamaOutputTokens(request.max_tokens)).toBe(configuredCap);
});

test("reserves prompt and answer space and bounds unlimited reasoning", () => {
  const request = {
    max_tokens: 32_768,
    messages: [{ role: "user", content: "Hello" }],
    tools: [{ description: "tool ".repeat(1_300) }],
  };
  const budget = applyLlamaGenerationBounds(request, 2_048, -1);
  expect(request.max_tokens).toBeLessThan(600);
  expect(request.max_tokens).toBeGreaterThan(0);
  expect(budget).toBeGreaterThan(0);
  expect(budget).toBeLessThan(request.max_tokens);
});

test("zero is an explicit reasoning budget", () => {
  const request = { max_tokens: 1_000 };
  expect(applyLlamaGenerationBounds(request, 32_768, 0)).toBe(0);
  expect(request).toMatchObject({ reasoning_budget_tokens: 0 });
});

test("signals once per reasoning phase and catches repeated private deltas", () => {
  const guard = createLocalReasoningGuard(4_096);
  expect(guard.push("First I will inspect the file.")).toBe("started");
  expect(guard.push("The expected behavior is clear.")).toBe("progress");
  guard.finishPhase();
  expect(guard.push("We need to analyze this issue. ".repeat(200))).toBe("repeating");
});

test("stops hidden generation when the backend ignores its requested bound", () => {
  const guard = createLocalReasoningGuard(10);
  const varied = Array.from({ length: 600 }, (_, i) => `fact_${i.toString(36)} delta_${i * 19}`).join(" ");
  expect(guard.push(varied)).toBe("over_budget");
});
