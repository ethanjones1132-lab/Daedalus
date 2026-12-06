import { detectDegenerateTail } from "./stream-degeneration";
import { countTokens } from "./tokens";

const DEFAULT_OUTPUT_TOKENS = 4_096;
const MAX_OUTPUT_TOKENS = 32_768;
const DEFAULT_REASONING_TOKENS = 2_048;
const CHAT_TEMPLATE_RESERVE = 128;

export function normalizeLlamaOutputTokens(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_OUTPUT_TOKENS
    ? value
    : DEFAULT_OUTPUT_TOKENS;
}

export function applyLlamaGenerationBounds(
  body: Record<string, unknown>, contextWindow: number, configuredReasoning: unknown,
): number {
  const occupied = countTokens(JSON.stringify(body.messages ?? []))
    + (body.tools ? countTokens(JSON.stringify(body.tools)) : 0) + CHAT_TEMPLATE_RESERVE;
  const context = Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : MAX_OUTPUT_TOKENS;
  const output = Math.min(normalizeLlamaOutputTokens(body.max_tokens), Math.max(1, context - occupied));
  const configured = typeof configuredReasoning === "number" && Number.isSafeInteger(configuredReasoning)
    && configuredReasoning >= 0 ? configuredReasoning : DEFAULT_REASONING_TOKENS;
  const reasoning = Math.min(configured, Math.floor(output * 0.75));
  body.max_tokens = output;
  body.reasoning_budget_tokens = reasoning;
  return reasoning;
}

export class LocalReasoningLimitError extends Error {
  constructor(message = "The local model exhausted its reasoning allowance before producing an answer or a complete tool call.") {
    super(message);
    this.name = "LocalReasoningLimitError";
  }
}

export function createLocalReasoningGuard(requestedTokens: number) {
  // Allow for tokenizer differences and the template's closing tokens.
  const safetyLimit = Math.ceil(requestedTokens * 1.25) + 256;
  let estimatedTokens = 0;
  let pending = "";
  let tail = "";
  let inPhase = false;
  return {
    push(text: string): "started" | "progress" | "repeating" | "over_budget" {
      const started = !inPhase;
      inPhase = true;
      tail = (tail + text).slice(-960);
      if (detectDegenerateTail(tail)) return "repeating";
      pending += text;
      if (pending.length >= 512) {
        estimatedTokens += countTokens(pending);
        pending = "";
        if (estimatedTokens > safetyLimit) return "over_budget";
      }
      return started ? "started" : "progress";
    },
    finishPhase() {
      inPhase = false;
      tail = "";
    },
  };
}
