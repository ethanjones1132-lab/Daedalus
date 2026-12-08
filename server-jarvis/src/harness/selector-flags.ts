/** Independent switches so each rollout can be measured and disabled on its own. */
export interface SelectorTrialFlags {
  checkpoints: boolean;
  stableCache: boolean;
  readBundle: boolean;
  fusedFirstAction: boolean;
  continueConversation: boolean;
  codeMode: boolean;
}

export const DEFAULT_SELECTOR_TRIAL_FLAGS: SelectorTrialFlags = {
  checkpoints: true,
  stableCache: true,
  readBundle: true,
  fusedFirstAction: false,
  continueConversation: false,
  codeMode: false,
};

export function resolveSelectorFlags(flags?: Partial<SelectorTrialFlags>): SelectorTrialFlags {
  return { ...DEFAULT_SELECTOR_TRIAL_FLAGS, ...flags };
}
