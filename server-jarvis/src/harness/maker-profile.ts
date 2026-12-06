/**
 * One effective template mode for a whole maker trajectory.
 * Qwen4 reuses its prefix only while reasoning effort stays put, so the
 * stable profile holds `high` and varies the numerical budget alone. The
 * first action needs room for a complete write_file JSON payload; reasoning
 * stays bounded so that capacity is spent on a runnable first slice.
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
    output: 8192,
    reasoning: 256,
    fallbackOutput: 12288,
    fallbackReasoning: 256,
  };
}
