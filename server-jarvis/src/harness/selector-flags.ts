/** Independent switches so each rollout can be measured and disabled on its own. */
export interface SelectorTrialFlags {
  checkpoints: boolean;
  stableCache: boolean;
  readBundle: boolean;
  fusedFirstAction: boolean;
  continueConversation: boolean;
  codeMode: boolean;
  quickFixes: boolean;
  midWorkChecks: boolean;
  stageEngine: boolean;
  qualityCore: boolean;
  frontStages: boolean;
  frontExamples: boolean;
  reviewVerdicts: boolean;
}

export const DEFAULT_SELECTOR_TRIAL_FLAGS: SelectorTrialFlags = {
  checkpoints: true,
  stableCache: true,
  readBundle: true,
  fusedFirstAction: false,
  continueConversation: false,
  codeMode: false,
  quickFixes: false,
  midWorkChecks: false,
  stageEngine: false,
  qualityCore: false,
  frontStages: false,
  frontExamples: false,
  reviewVerdicts: false,
};

export function resolveSelectorFlags(flags?: Partial<SelectorTrialFlags>): SelectorTrialFlags {
  return { ...DEFAULT_SELECTOR_TRIAL_FLAGS, ...flags };
}
