/**
 * Fake-model probe guard. The first maker request must carry the selector's
 * state card, not just the task text. `renderStateCard` emits `Objective: ...`
 * for every audience as a protected line, so that line is a stable marker that
 * the maker prompt came through the production `makerPrompt` wiring.
 */

export const MAKER_STATE_CARD_LINE = /^Objective: /m;

function messageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (!part || typeof part !== "object") return "";
      const text = (part as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    }).join("\n");
  }
  return "";
}

/** The messages of a model request, or undefined for a probe request (e.g. `/props`). */
export function makerRequestMessages(init: RequestInit): unknown[] | undefined {
  if (init.method === "GET" || typeof init.body !== "string") return undefined;
  try {
    const payload = JSON.parse(init.body) as { messages?: unknown };
    return Array.isArray(payload.messages) ? payload.messages : undefined;
  } catch {
    return undefined;
  }
}

/** Fail a fake-model probe whose maker never received the selector's state card. */
export function assertMakerStateCard(messages: readonly unknown[] | undefined): void {
  const text = messages?.map(messageText).join("\n") ?? "";
  if (!MAKER_STATE_CARD_LINE.test(text)) {
    throw new Error(
      "fake-model maker request is missing the selector state card (no \"Objective: \" line from renderStateCard)",
    );
  }
}
