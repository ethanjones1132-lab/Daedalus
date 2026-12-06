import type { HarnessModule } from "../module";

/**
 * Read-only look at the work already done. The chat selector offers this when
 * a change needs a fresh read-back or a full check. It cannot edit.
 */
export const verify: HarnessModule = {
  id: "verify",
  version: "1.0.0",
  description: "Read back the change and run the full check without editing.",
  good_for: ["a read-back after edits", "a review", "work that lacks a current full check"],
  bad_for: ["the first implementation of a change", "a failure that still needs an edit"],
  params_schema: { type: "object", properties: {}, additionalProperties: false },
  limits: { max_rounds: 1 },
  tool_access: "read_only",
  beforeRound: () => ({
    instructions: [
      "Read back the changed paths, trace the normal entry point, and inspect the tests against the user's requirements.",
      "Report missing behavior or weakened tests with a concrete file or check reference.",
    ].join(" "),
  }),
  afterSensors: () => ({ kind: "continue" }),
};
