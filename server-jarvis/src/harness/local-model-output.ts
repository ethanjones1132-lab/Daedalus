export interface LocalModelOutput {
  requestId: string;
  channel: "reasoning" | "response";
  /** Latest text returned by this model request, bounded for the desktop timeline. */
  text: string;
}

export function bufferLocalModelOutput(onSnapshot?: (snapshot: LocalModelOutput) => Promise<void> | void) {
  const requestId = crypto.randomUUID();
  const text = { reasoning: "", response: "" };
  const sent = { reasoning: 0, response: 0 };
  const dirty = new Set<LocalModelOutput["channel"]>();
  async function display(channel: LocalModelOutput["channel"], final = false) {
    if (!onSnapshot || !dirty.has(channel)) return;
    const now = Date.now();
    if (!final && now - sent[channel] < 250) return;
    dirty.delete(channel);
    sent[channel] = now;
    try { await onSnapshot({ requestId, channel, text: text[channel] }); }
    catch { /* Rendering is independent of model execution. */ }
  }
  return {
    async push(channel: LocalModelOutput["channel"], chunk?: string) {
      if (!onSnapshot || !chunk) return;
      text[channel] = (text[channel] + chunk).slice(-8192);
      dirty.add(channel);
      await display(channel);
    },
    async flush() { await display("reasoning", true); await display("response", true); },
  };
}
