/**
 * One effective template mode for a whole maker trajectory.
 * Qwen4 reuses its prefix only while reasoning effort stays put, so the
 * stable profile holds `high` and varies the numerical budget alone.
 */
export interface MakerInferenceProfile {
  id: string;
  effort: "high";
  output: number;
  reasoning: number;
  fallbackOutput: number;
  fallbackReasoning: number;
}

export function stableMakerProfile(model: string): MakerInferenceProfile | undefined {
  const id = model.trim().toLowerCase();
  if (!id.includes("qwen") && !id.includes("inkling-2-mini")) return undefined;
  return {
    id: "qwen4-high-stable",
    effort: "high",
    output: 1024,
    reasoning: 768,
    fallbackOutput: 3072,
    fallbackReasoning: 2560,
  };
}
