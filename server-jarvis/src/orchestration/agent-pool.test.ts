import { beforeEach, describe, expect, test } from "bun:test";
import {
  AgentPool,
  DEFAULT_LOCAL_STAGE_MODELS,
  DEFAULT_ORCHESTRATOR_AGENTS,
  firstTokenTimeoutFor,
  formatPoolDiversity,
  LOCAL_STAGE_MIN_WINDOW_MS,
  localStageAgent,
  orchestrationRoutingTier,
  preferLocalForStage,
  runRolloutLocalOnly,
  type OrchestratorAgent,
} from "./agent-pool";
import { getLearnedPoolState } from "../self-tuning/learned-pool-state";
import {
  __resetModelHealthForTests,
  MIN_NO_TOOL_SAMPLE,
  recordExecutorTurn,
} from "./model-health";

const agents: OrchestratorAgent[] = [
  {
    id: "fast-router",
    provider: "openrouter",
    model_id: "openrouter/free",
    capabilities: { code: 0.35, reasoning: 0.45, speed: 0.95, cost: 0.95, json_reliability: 0.7 },
    default_for: ["coordinator", "planner"],
    enabled: true,
  },
  {
    id: "code-worker",
    provider: "openrouter",
    model_id: "qwen/qwen3-coder:free",
    capabilities: { code: 0.95, reasoning: 0.7, speed: 0.55, cost: 0.85, json_reliability: 0.75 },
    default_for: ["executor"],
    enabled: true,
  },
  {
    id: "verifier",
    provider: "openrouter",
    model_id: "nvidia/llama-3.1-nemotron-ultra-253b-v1:free",
    capabilities: { code: 0.55, reasoning: 0.9, speed: 0.45, cost: 0.8, json_reliability: 0.85 },
    default_for: ["reviewer", "synthesizer"],
    enabled: true,
  },
  {
    id: "disabled-paid",
    provider: "openrouter",
    model_id: "anthropic/claude-sonnet-4",
    capabilities: { code: 1, reasoning: 1, speed: 0.4, cost: 0.1, json_reliability: 0.95 },
    default_for: ["executor"],
    enabled: false,
  },
];

describe("AgentPool", () => {
  test("free OpenRouter and Zen capacity outranks an OpenCode Go stage pin", () => {
    const pool = new AgentPool([
      {
        id: "go-pinned",
        provider: "opencode_go",
        model_id: "deepseek-v4-flash",
        capabilities: { code: 1, reasoning: 1, speed: 1, cost: 1, json_reliability: 1 },
        default_for: ["synthesizer"],
        enabled: true,
        cost_rank: 1,
      },
      {
        id: "zen-free",
        provider: "opencode_zen",
        model_id: "mimo-v2.5-free",
        capabilities: { code: 0.7, reasoning: 0.8, speed: 0.7, cost: 1, json_reliability: 0.75 },
        default_for: [],
        enabled: true,
      },
      {
        id: "router-free",
        provider: "openrouter",
        model_id: "vendor/live-zero-cost",
        capabilities: { code: 0.92, reasoning: 0.75, speed: 0.62, cost: 1, json_reliability: 0.8 },
        default_for: [],
        enabled: true,
        billing_tier: "free",
      },
    ]);

    const picked = pool.pickFor("synthesizer", "general");
    expect(picked?.provider).not.toBe("opencode_go");
    expect(["opencode_zen", "openrouter"]).toContain(picked?.provider);
  });

  test("fallbacks exhaust every enabled free model before OpenCode Go, then order Go by cost", () => {
    const freeZen: OrchestratorAgent = {
      id: "zen-free",
      provider: "opencode_zen",
      model_id: "deepseek-v4-flash-free",
      capabilities: { code: 0.8, reasoning: 0.8, speed: 0.8, cost: 1, json_reliability: 0.8 },
      default_for: [],
      enabled: true,
    };
    const freeRouter: OrchestratorAgent = {
      ...freeZen,
      id: "router-free",
      provider: "openrouter",
      model_id: "meta-llama/llama-3.3-70b-instruct:free",
    };
    const expensiveGo: OrchestratorAgent = {
      ...freeZen,
      id: "go-expensive",
      provider: "opencode_go",
      model_id: "glm-5.2",
      cost_rank: 90,
    };
    const cheapGo: OrchestratorAgent = {
      ...freeZen,
      id: "go-cheap",
      provider: "opencode_go",
      model_id: "deepseek-v4-flash",
      default_for: ["executor"],
      cost_rank: 1,
    };
    const mediumGo: OrchestratorAgent = {
      ...freeZen,
      id: "go-medium",
      provider: "opencode_go",
      model_id: "minimax-m3",
      cost_rank: 20,
    };
    const pool = new AgentPool([expensiveGo, freeZen, mediumGo, freeRouter, cheapGo]);

    const selected = pool.pickFor("executor", "debug")!;
    const chain = pool.fallbackChain(selected, "executor", "debug");
    const firstGo = chain.findIndex((agent) => agent.provider === "opencode_go");
    expect(firstGo).toBe(2);
    expect(chain.slice(0, firstGo).every((agent) => agent.provider !== "opencode_go")).toBe(true);
    expect(chain.slice(firstGo).map((agent) => agent.model_id)).toEqual([
      "deepseek-v4-flash",
      "minimax-m3",
      "glm-5.2",
    ]);
  });

  test("cheap and strong cascades stay inside the free tier until it is excluded", () => {
    const pool = new AgentPool([
      {
        id: "free-fast",
        provider: "opencode_zen",
        model_id: "deepseek-v4-flash-free",
        capabilities: { code: 0.75, reasoning: 0.78, speed: 0.95, cost: 1, json_reliability: 0.85 },
        default_for: [],
        enabled: true,
      },
      {
        id: "free-strong",
        provider: "openrouter",
        model_id: "qwen/qwen3-coder:free",
        capabilities: { code: 0.96, reasoning: 0.9, speed: 0.5, cost: 1, json_reliability: 0.9 },
        default_for: [],
        enabled: true,
      },
      {
        id: "go-perfect",
        provider: "opencode_go",
        model_id: "deepseek-v4-pro",
        capabilities: { code: 1, reasoning: 1, speed: 1, cost: 1, json_reliability: 1 },
        default_for: ["executor"],
        enabled: true,
        cost_rank: 10,
      },
    ]);

    expect(pool.cascadeChain("executor", "debug").map((agent) => agent.id)).toEqual([
      "free-fast",
      "free-strong",
    ]);
    expect(pool.cascadeChain("executor", "debug", new Set(["opencode_zen:*", "openrouter:*"]))
      .map((agent) => agent.id)).toEqual(["go-perfect"]);
  });

  test("system_prompt field round-trips through AgentPool.add/list (T3.2)", () => {
    const pool = new AgentPool([]);
    pool.add({
      id: "with-prompt",
      provider: "openrouter",
      model_id: "m",
      capabilities: { code: 0.5, reasoning: 0.5, speed: 0.5, cost: 0.5, json_reliability: 0.5 },
      default_for: [],
      enabled: true,
      system_prompt: "Prefer bullet lists.",
    });
    expect(pool.list().find((a) => a.id === "with-prompt")?.system_prompt).toBe("Prefer bullet lists.");
  });

  test("pickFor prefers an enabled default_for agent for the stage", () => {
    const pool = new AgentPool(agents);

    expect(pool.pickFor("executor", "refactor")?.id).toBe("code-worker");
    expect(pool.pickFor("reviewer", "debug")?.id).toBe("verifier");
  });

  test("provider wildcard exclusions skip every model on a rate-limited endpoint", () => {
    const pool = new AgentPool([
      { ...agents[1], id: "go-pro", provider: "opencode_go", model_id: "deepseek-v4-pro" },
      { ...agents[1], id: "go-flash", provider: "opencode_go", model_id: "deepseek-v4-flash" },
      { ...agents[2], id: "zen-fallback", provider: "opencode_zen", model_id: "deepseek-v4-flash-free", default_for: [] },
    ]);

    expect(pool.pickFor("executor", "debug", new Set(["opencode_go:*"]))?.id).toBe("zen-fallback");
    expect(pool.cascadeChain("executor", "debug", new Set(["opencode_go:*"])).every((agent) => agent.provider !== "opencode_go")).toBe(true);
  });

  test("pickFor keeps a healthy stage default despite a negative learned score", () => {
    const pool = new AgentPool([
      {
        ...agents[0],
        id: "synth-default",
        default_for: ["synthesizer"],
        capabilities: { ...agents[0].capabilities, speed: 0.9 },
      },
      {
        ...agents[2],
        id: "learned-alternative",
        default_for: [],
        capabilities: { ...agents[2].capabilities, reasoning: 1, speed: 0.8 },
      },
    ]);

    const state = getLearnedPoolState();
    // Model-wide delta alone does not demote a pin (T1.6 is stage-scoped).
    state.modelRoutingScoreDeltas.set("openrouter:openrouter/free", -0.25);
    try {
      expect(pool.pickFor("synthesizer", "general")?.id).toBe("synth-default");
    } finally {
      state.modelRoutingScoreDeltas.delete("openrouter:openrouter/free");
    }
  });

  // T1.6: heavy stage-scoped delta demotes the default_for pin.
  test("pickFor demotes default_for pin when stage-scoped delta is heavily negative", () => {
    const pool = new AgentPool([
      {
        ...agents[0],
        id: "coord-default",
        model_id: "bad-coord",
        default_for: ["coordinator"],
        capabilities: { ...agents[0].capabilities, json_reliability: 0.5, speed: 0.5 },
      },
      {
        ...agents[2],
        id: "coord-alt",
        model_id: "good-coord",
        default_for: [],
        capabilities: { ...agents[2].capabilities, json_reliability: 0.95, speed: 0.8 },
      },
    ]);
    const state = getLearnedPoolState();
    // stageModelFeedbackKey = `${provider}:${modelId}:${stage}`
    const key = "openrouter:bad-coord:coordinator";
    state.stageModelRoutingScoreDeltas.set(key, -0.20);
    try {
      const picked = pool.pickFor("coordinator", "general");
      expect(picked?.id).not.toBe("coord-default");
      expect(picked?.id).toBe("coord-alt");
    } finally {
      state.stageModelRoutingScoreDeltas.delete(key);
    }
  });

  test("pickFor keeps pin when stage-scoped delta is only mildly negative", () => {
    const pool = new AgentPool([
      {
        ...agents[0],
        id: "coord-mild",
        model_id: "mild-coord",
        default_for: ["coordinator"],
        capabilities: { ...agents[0].capabilities, json_reliability: 0.9 },
      },
      {
        ...agents[2],
        id: "coord-other",
        model_id: "other-coord",
        default_for: [],
        capabilities: { ...agents[2].capabilities, json_reliability: 0.95 },
      },
    ]);
    const state = getLearnedPoolState();
    const key = "openrouter:mild-coord:coordinator";
    state.stageModelRoutingScoreDeltas.set(key, -0.10); // above demote threshold
    try {
      expect(pool.pickFor("coordinator", "general")?.id).toBe("coord-mild");
    } finally {
      state.stageModelRoutingScoreDeltas.delete(key);
    }
  });

  test("pickFor falls back to capability match when no stage default exists", () => {
    const pool = new AgentPool(agents);

    expect(pool.pickFor("rewriter", "refactor")?.id).toBe("code-worker");
    expect(pool.pickFor("rewriter", "research")?.id).toBe("verifier");
  });

  test("pickFor honors an exclude set keyed by provider:model_id", () => {
    const pool = new AgentPool(agents);
    // The default-for-executor is code-worker. Excluding it must produce a
    // different agent (the next-best by score).
    const exclude = new Set<string>(["openrouter:qwen/qwen3-coder:free"]);
    const picked = pool.pickFor("executor", "refactor", exclude);
    expect(picked?.id).not.toBe("code-worker");
    expect(picked).toBeDefined();
    expect(exclude.has(`${picked!.provider}:${picked!.model_id}`)).toBe(false);
  });

  test("high-complexity planner/executor selection prefers the strongest active-tier brain", () => {
    const pool = new AgentPool([
      {
        id: "default-fast",
        provider: "openrouter",
        model_id: "fast-default:free",
        capabilities: { code: 0.62, reasoning: 0.62, speed: 0.95, cost: 1, json_reliability: 0.8 },
        default_for: ["planner", "executor"],
        enabled: true,
      },
      {
        id: "strong-free",
        provider: "openrouter",
        model_id: "nemotron-strong:free",
        capabilities: { code: 0.95, reasoning: 0.96, speed: 0.45, cost: 1, json_reliability: 0.9 },
        default_for: [],
        enabled: true,
      },
      {
        id: "strong-go",
        provider: "opencode_go",
        model_id: "deepseek-v4-pro",
        capabilities: { code: 1, reasoning: 1, speed: 0.5, cost: 0.8, json_reliability: 0.95 },
        default_for: [],
        enabled: true,
      },
    ]);

    expect(pool.pickFor("planner", "debug", undefined, { complexity: "medium" })?.id).toBe("default-fast");
    expect(pool.pickFor("planner", "debug", undefined, { complexity: "high" })?.id).toBe("strong-free");
    expect(pool.pickFor("executor", "debug", undefined, { complexity: "high" })?.id).toBe("strong-free");
    // Cost policy remains authoritative: high complexity biases within the
    // active tier and only reaches Go when the free tier is excluded.
    expect(pool.pickFor("executor", "debug", new Set(["openrouter:*"]), { complexity: "high" })?.id).toBe("strong-go");
  });

  test("reviewer default is cross-family from the deepseek executor defaults", () => {
    const executor = DEFAULT_ORCHESTRATOR_AGENTS.find((agent) => agent.default_for.includes("executor"));
    const reviewer = DEFAULT_ORCHESTRATOR_AGENTS.find((agent) => agent.default_for.includes("reviewer"));
    expect(executor?.model_id).toContain("deepseek");
    expect(reviewer?.model_id).toContain("nemotron");
    expect(reviewer?.model_id).not.toBe(executor?.model_id);
  });

  test("pickFor returns undefined when exclude set covers every enabled agent", () => {
    const pool = new AgentPool(agents);
    const exclude = new Set<string>([
      "openrouter:openrouter/free",
      "openrouter:qwen/qwen3-coder:free",
      "openrouter:nvidia/llama-3.1-nemotron-ultra-253b-v1:free",
    ]);
    expect(pool.pickFor("executor", "refactor", exclude)).toBeUndefined();
    expect(pool.pickFor("coordinator", "general", exclude)).toBeUndefined();
  });

  test("cascadeChain honors an exclude set and skips the excluded agent", () => {
    const pool = new AgentPool([
      {
        id: "cheap-fast",
        provider: "openrouter",
        model_id: "cheap-fast:free",
        capabilities: { code: 0.6, reasoning: 0.6, speed: 0.95, cost: 0.95, json_reliability: 0.7 },
        default_for: [],
        enabled: true,
      },
      {
        id: "strong-worker",
        provider: "openrouter",
        model_id: "strong:free",
        capabilities: { code: 0.95, reasoning: 0.85, speed: 0.4, cost: 0.5, json_reliability: 0.85 },
        default_for: [],
        enabled: true,
      },
    ]);

    // Sanity: cheap-fast wins the cheap tier (high speed + cost); strong-worker
    // is the strong tier (high code/reasoning). The cheap-score floor requires
    // code OR reasoning ≥ 0.55.
    const baseline = pool.cascadeChain("executor", "debug");
    expect(baseline.map((agent) => agent.id)).toEqual(["cheap-fast", "strong-worker"]);

    // Excluding cheap-fast should drop it from the chain — the strong tier
    // (strong-worker) is the only one left that meets the cheap floor.
    const exclude = new Set<string>(["openrouter:cheap-fast:free"]);
    const chain = pool.cascadeChain("executor", "debug", exclude);
    expect(chain.map((agent) => agent.id)).not.toContain("cheap-fast");
    expect(chain.map((agent) => agent.id)).toContain("strong-worker");
  });

  test("fallbackChain starts with the selected agent and excludes disabled agents", () => {
    const pool = new AgentPool(agents);
    const chain = pool.fallbackChain(pool.pickFor("executor", "refactor")!);

    expect(chain.map((a) => a.id)[0]).toBe("code-worker");
    expect(chain.map((a) => a.id)).not.toContain("disabled-paid");
    expect(chain.length).toBe(3);
  });

  test("cascadeChain returns a cheap fast agent before a stronger executor", () => {
    const pool = new AgentPool([
      {
        id: "cheap-fast",
        provider: "openrouter",
        model_id: "openrouter/free",
        capabilities: { code: 0.62, reasoning: 0.55, speed: 0.96, cost: 1, json_reliability: 0.7 },
        default_for: ["executor"],
        enabled: true,
      },
      {
        id: "strong-worker",
        provider: "openrouter",
        model_id: "deepseek/deepseek-v4-flash:free",
        capabilities: { code: 0.95, reasoning: 0.88, speed: 0.62, cost: 0.45, json_reliability: 0.85 },
        default_for: ["executor"],
        enabled: true,
      },
    ]);

    expect(pool.cascadeChain("executor", "debug").map((agent) => agent.id)).toEqual([
      "cheap-fast",
      "strong-worker",
    ]);
  });

  test("add, remove, and disable update available agents", () => {
    const pool = new AgentPool([]);
    pool.add(agents[0]);
    pool.add(agents[1]);
    expect(pool.pickFor("executor", "refactor")?.id).toBe("code-worker");

    pool.disable("code-worker");
    expect(pool.pickFor("executor", "refactor")?.id).toBe("fast-router");

    pool.remove("fast-router");
    expect(pool.pickFor("planner", "general")).toBeUndefined();
  });

  test("coverage reports diversity counts and capability gaps", () => {
    const pool = new AgentPool(agents);
    const coverage = pool.coverage();

    expect(coverage.enabled).toBe(3);
    expect(coverage.diversity.code_strong).toBe(1);
    expect(coverage.diversity.reasoning_strong).toBe(1);
    expect(coverage.diversity.fast).toBe(1);
    expect(coverage.diversity.cheap).toBe(3);
    expect(coverage.stage_gaps).toContain("rewriter");
    expect(coverage.stage_gaps).not.toContain("executor");
  });

  // Task 3.4: a provider_diversity of 1 is the monoculture that amplified
  // the 2026-07-11 latency incident (every stage funneled to one slow
  // provider after the others lost eligibility). The coverage surface must
  // make that state visible.
  test("coverage reports per-provider counts and flags a single-provider monoculture", () => {
    const singleProvider = new AgentPool(agents); // fixtures are all openrouter
    const mono = singleProvider.coverage();
    expect(mono.providers).toEqual({ openrouter: 3 });
    expect(mono.provider_diversity).toBe(1);

    const mixed = new AgentPool([
      ...agents,
      {
        id: "go-worker",
        provider: "opencode_go",
        model_id: "deepseek-v4-pro",
        capabilities: { code: 0.9, reasoning: 0.85, speed: 0.5, cost: 0.9, json_reliability: 0.8 },
        default_for: ["executor"],
        enabled: true,
      },
    ]);
    const diverse = mixed.coverage();
    expect(diverse.provider_diversity).toBe(2);
    expect(diverse.providers.opencode_go).toBe(1);
  });

  test("formatPoolDiversity produces the compact metric from the roadmap", () => {
    const pool = new AgentPool(agents);

    expect(formatPoolDiversity(pool.coverage())).toBe("1 code-strong, 1 reasoning-strong, 1 fast, 3 cheap");
  });

  test("default pool wires the provider/model set from the attached agent pool", () => {
    const byModel = new Set(DEFAULT_ORCHESTRATOR_AGENTS.map((agent) => agent.model_id));

    // OpenCode Zen (bare ids, OpenAI-compatible)
    expect(byModel).toContain("mimo-v2.5-free");
    expect(byModel).toContain("nemotron-3-ultra-free");
    expect(byModel).toContain("north-mini-code-free");
    expect(byModel).toContain("deepseek-v4-flash-free");
    // OpenCode Go (bare ids, OpenAI-compatible; minimax-m3 included via /chat/completions)
    expect(byModel).toContain("mimo-v2.5");
    expect(byModel).toContain("deepseek-v4-pro");
    expect(byModel).toContain("minimax-m3");
    // OpenRouter (namespaced ids)
    expect(byModel).toContain("openrouter/free");
    expect(byModel).toContain("nvidia/nemotron-3-ultra-550b-a55b:free");
    expect(byModel).toContain("cohere/north-mini-code:free");
    expect(byModel).toContain("deepseek/deepseek-v4-flash");
    expect(byModel).toContain("inclusionai/ling-2.6-flash");
    expect(byModel).toContain("google/gemma-4-31b-it:free");

    // All three HTTP providers are represented so the fallback cascade can
    // hop across providers when one is rate-limited.
    const providers = new Set(DEFAULT_ORCHESTRATOR_AGENTS.map((a) => a.provider));
    expect(providers).toContain("opencode_zen");
    expect(providers).toContain("opencode_go");
    expect(providers).toContain("openrouter");
  });

  test("stage defaults use runnable OpenCode Go models, not stale free Zen ids", () => {
    // The free router caused multi-minute stalls on the coordinator/planner
    // stages (post-hang diagnosis 2026-06-24). Both stages now default to
    // OpenCode Zen models with dedicated keys.
    const coordinator = DEFAULT_ORCHESTRATOR_AGENTS.find((agent) => agent.default_for.includes("coordinator"));
    const planner = DEFAULT_ORCHESTRATOR_AGENTS.find((agent) => agent.default_for.includes("planner"));
    const executor = DEFAULT_ORCHESTRATOR_AGENTS.find((agent) => agent.default_for.includes("executor"));
    const rewriter = DEFAULT_ORCHESTRATOR_AGENTS.find((agent) => agent.default_for.includes("rewriter"));
    const synthesizer = DEFAULT_ORCHESTRATOR_AGENTS.find((agent) => agent.default_for.includes("synthesizer"));

    expect(coordinator).toBeDefined();
    expect(coordinator?.provider).toBe("opencode_go");
    // Non-reasoning, terminal-JSON model — reasoning-heavy models emit no
    // `content` for short coordinator prompts and break routing.
    expect(coordinator?.model_id).toBe("deepseek-v4-flash");

    expect(planner).toBeDefined();
    expect(planner?.provider).toBe("opencode_go");
    expect(planner?.model_id).toBe("deepseek-v4-pro");
    expect(executor?.model_id).toBe("deepseek-v4-pro");
    expect(rewriter?.model_id).toBe("deepseek-v4-pro");
    expect(synthesizer?.model_id).toBe("deepseek-v4-flash");
  });

  test("deepseek-v4-pro keeps a cold-start first-token allowance", () => {
    const pool = new AgentPool(DEFAULT_ORCHESTRATOR_AGENTS);
    expect(firstTokenTimeoutFor(pool, "deepseek-v4-pro", 30_000)).toBe(45_000);
  });

  test("no stage defaults to the unreliable openrouter/free router model", () => {
    const stages = ["coordinator", "planner", "executor", "reviewer", "rewriter", "synthesizer"];
    for (const stage of stages) {
      const def = DEFAULT_ORCHESTRATOR_AGENTS.find((agent) => agent.default_for.includes(stage));
      expect(def, `stage ${stage} has a default agent`).toBeDefined();
      expect(def?.model_id, `stage ${stage} must not default to openrouter/free`).not.toBe("openrouter/free");
    }
  });

  test("synthesizer still uses free capacity when an OpenCode Go model is excluded", () => {
    const pool = new AgentPool(DEFAULT_ORCHESTRATOR_AGENTS);
    const picked = pool.pickFor(
      "synthesizer",
      "general",
      new Set(["opencode_go:deepseek-v4-flash"]),
    );
    expect(["openrouter", "opencode_zen"]).toContain(picked?.provider);
  });

  test("stale Zen Nemotron remains disabled with its documented first-token override", () => {
    // The live diagnosis named `nemotron-3-ultra-free` as a model that
    // hits the 30s first-token watchdog right as valid content begins
    // streaming. The override is the seam that prevents the chain from
    // aborting that turn.
    const planner = DEFAULT_ORCHESTRATOR_AGENTS.find((a) => a.default_for.includes("planner"));
    const synth = DEFAULT_ORCHESTRATOR_AGENTS.find((a) => a.default_for.includes("synthesizer"));
    const nemotron = DEFAULT_ORCHESTRATOR_AGENTS.find((a) => a.model_id === "nemotron-3-ultra-free");
    expect(planner?.model_id).not.toBe("nemotron-3-ultra-free");
    expect(synth?.model_id).not.toBe("nemotron-3-ultra-free");
    expect(nemotron?.enabled).toBe(false);
    expect(nemotron?.first_token_timeout_ms).toBe(55_000);
  });

  test("firstTokenTimeoutFor does not resurrect disabled DEFAULT Zen Nemotron", () => {
    // Regression guard for the 2026-06-27 first-token watchdog bug. The
    // orchestrator and agent-loop call sites in `index.ts` used to compute
    // the per-model override value but pass the global 30_000 constant to
    // `setTimeout(...)` — so slow cold-starts were still aborted at 30s
    // despite the override being "in effect". The fix is for each call
    // site to use `firstTokenTimeoutFor(pool, model, MODEL_FIRST_TOKEN_TIMEOUT_MS)`
    // as the *delay* itself, not just the log message. This test pins the
    // resolution so any future regression in the call site (e.g. someone
    // re-uses the global constant instead of the resolved value) is caught
    // by the helper's contract.
    const defaultPool = new AgentPool(DEFAULT_ORCHESTRATOR_AGENTS);
    const nemotron = DEFAULT_ORCHESTRATOR_AGENTS.find((a) => a.model_id === "nemotron-3-ultra-free");
    // 55_000 must be the resolved value — not 30_000 — so the call site
    // genuinely grants the wider window.
    expect(firstTokenTimeoutFor(defaultPool, nemotron!.model_id, 30_000)).toBe(30_000);
  });
});

describe("pickFor synthesizer fast-prose preference (2026-07-03 incident)", () => {
  // The live config had `zen-nemotron-ultra-free` (speed 0.55) as
  // `default_for: ["planner", "synthesizer"]` — a slow reasoning model
  // sitting on the user-visible answer stage. The synthesizer should prefer
  // a fast candidate when one is available, without touching other stages.
  const slowSynthDefault: OrchestratorAgent = {
    id: "slow-synth-default",
    provider: "opencode_zen",
    model_id: "nemotron-3-ultra-free",
    capabilities: { code: 0.8, reasoning: 0.95, speed: 0.55, cost: 1, json_reliability: 0.88 },
    default_for: ["planner", "synthesizer"],
    enabled: true,
  };
  const fastSynthCandidate: OrchestratorAgent = {
    id: "fast-synth-candidate",
    provider: "opencode_zen",
    model_id: "deepseek-v4-flash-free",
    capabilities: { code: 0.9, reasoning: 0.86, speed: 0.82, cost: 1, json_reliability: 0.9 },
    default_for: [],
    enabled: true,
  };

  test("picks the faster candidate for synthesizer when the default is slow (speed < 0.7)", () => {
    const pool = new AgentPool([slowSynthDefault, fastSynthCandidate]);
    const picked = pool.pickFor("synthesizer", "general");
    expect(picked?.id).toBe("fast-synth-candidate");
  });

  test("keeps the original slow default when no candidate clears the speed >= 0.7 bar", () => {
    const onlySlow = new AgentPool([slowSynthDefault]);
    const picked = onlySlow.pickFor("synthesizer", "general");
    expect(picked?.id).toBe("slow-synth-default");
  });

  test("does not affect other stages with a slow default (e.g. planner)", () => {
    const pool = new AgentPool([slowSynthDefault, fastSynthCandidate]);
    const picked = pool.pickFor("planner", "general");
    expect(picked?.id).toBe("slow-synth-default");
  });

  test("leaves the slow model in the pool as a fallback/cascade candidate", () => {
    const pool = new AgentPool([slowSynthDefault, fastSynthCandidate]);
    const picked = pool.pickFor("synthesizer", "general")!;
    const chain = pool.fallbackChain(picked, "synthesizer", "general");
    expect(chain.map((a) => a.id)).toContain("slow-synth-default");
  });

  test("returns the slow default when the exclude set removes the only fast candidate", () => {
    // Exclusion happens BEFORE the fast-prose demotion, so a fast candidate
    // that just failed (rate limit / empty completion) is not re-selected —
    // and with no fast candidate left, the slow default keeps the stage
    // covered rather than leaving it empty.
    const pool = new AgentPool([slowSynthDefault, fastSynthCandidate]);
    const exclude = new Set<string>([
      `${fastSynthCandidate.provider}:${fastSynthCandidate.model_id}`,
    ]);
    expect(pool.pickFor("synthesizer", "general", exclude)?.id).toBe("slow-synth-default");
  });

  test("does not demote the synthesizer default when it already clears speed >= 0.7", () => {
    const fastDefault: OrchestratorAgent = {
      id: "fast-synth-default",
      provider: "opencode_zen",
      model_id: "deepseek-v4-flash-free",
      capabilities: { code: 0.9, reasoning: 0.86, speed: 0.82, cost: 1, json_reliability: 0.9 },
      default_for: ["synthesizer"],
      enabled: true,
    };
    const pool = new AgentPool([fastDefault, fastSynthCandidate]);
    expect(pool.pickFor("synthesizer", "general")?.id).toBe("fast-synth-default");
  });
});

describe("firstTokenTimeoutFor", () => {
  const poolAgents: OrchestratorAgent[] = [
    {
      id: "swift",
      provider: "openrouter",
      model_id: "openrouter/free",
      capabilities: { code: 0.5, reasoning: 0.5, speed: 0.95, cost: 1, json_reliability: 0.7 },
      default_for: [],
      enabled: true,
    },
    {
      id: "nemotron",
      provider: "opencode_zen",
      model_id: "nemotron-3-ultra-free",
      capabilities: { code: 0.8, reasoning: 0.95, speed: 0.55, cost: 1, json_reliability: 0.88 },
      default_for: ["planner", "synthesizer"],
      first_token_timeout_ms: 55_000,
      enabled: true,
    },
    {
      id: "nemotron-disabled",
      provider: "openrouter",
      model_id: "nvidia/nemotron-3-ultra-550b-a55b:free",
      capabilities: { code: 0.78, reasoning: 0.96, speed: 0.42, cost: 1, json_reliability: 0.88 },
      default_for: [],
      first_token_timeout_ms: 55_000,
      enabled: false,
    },
  ];
  const pool = new AgentPool(poolAgents);

  test("returns the per-model override when the model is in the pool and enabled", () => {
    expect(firstTokenTimeoutFor(pool, "nemotron-3-ultra-free", 30_000)).toBe(55_000);
  });

  test("returns baseMs when the model is in the pool but has no override", () => {
    expect(firstTokenTimeoutFor(pool, "openrouter/free", 30_000)).toBe(30_000);
  });

  test("returns baseMs when the model is not in the pool at all", () => {
    expect(firstTokenTimeoutFor(pool, "some/unknown-model:free", 30_000)).toBe(30_000);
  });

  test("returns baseMs when the pool reference is missing", () => {
    expect(firstTokenTimeoutFor(undefined, "nemotron-3-ultra-free", 30_000)).toBe(30_000);
  });

  test("returns baseMs when the modelId is missing", () => {
    expect(firstTokenTimeoutFor(pool, undefined, 30_000)).toBe(30_000);
  });

  test("ignores overrides on disabled agents — fall back to the global default", () => {
    // The override is on the agent record, but the agent is `enabled: false`.
    // The watchdog should not silently trust an override for a model the pool
    // considers off; fall back to the global base.
    expect(firstTokenTimeoutFor(pool, "nvidia/nemotron-3-ultra-550b-a55b:free", 30_000)).toBe(30_000);
  });

  test("clamps the override to the supplied cap", () => {
    const cap = 40_000;
    expect(firstTokenTimeoutFor(pool, "nemotron-3-ultra-free", 30_000, cap)).toBe(40_000);
  });

  test("clamps the override to the 1s floor (no zero/negative values)", () => {
    const agentsZero: OrchestratorAgent[] = [{
      id: "evil",
      provider: "openrouter",
      model_id: "evil/model",
      capabilities: { code: 0.5, reasoning: 0.5, speed: 0.5, cost: 0.5, json_reliability: 0.5 },
      default_for: [],
      first_token_timeout_ms: 0,
      enabled: true,
    }];
    const p = new AgentPool(agentsZero);
    expect(firstTokenTimeoutFor(p, "evil/model", 30_000)).toBe(1_000);
  });

  test("returns baseMs clamped to 1s floor when baseMs itself is bogus", () => {
    // Defensive: a misconfigured `baseMs` (NaN, negative) must not produce
    // a zero/negative timeout, which would mean "abort immediately."
    expect(firstTokenTimeoutFor(pool, "openrouter/free", Number.NaN)).toBe(30_000);
    expect(firstTokenTimeoutFor(pool, "openrouter/free", -5)).toBe(1_000);
  });

  describe("DEFAULT pool fallback (2026-07-03 incident, session 1d4727cf)", () => {
    // A custom config pool with 16 agents, none carrying
    // `first_token_timeout_ms` for nemotron-3-ultra-free — this reproduces
    // the live user config that caused the 30s abort on a model with a
    // known 55s cold-start profile.
    const customAgents: OrchestratorAgent[] = [
      {
        id: "custom-nemotron",
        provider: "opencode_zen",
        model_id: "nemotron-3-ultra-free",
        capabilities: { code: 0.8, reasoning: 0.95, speed: 0.55, cost: 1, json_reliability: 0.88 },
        default_for: ["synthesizer"],
        // No first_token_timeout_ms — mirrors the live custom config.
        enabled: true,
      },
      {
        id: "custom-fast",
        provider: "opencode_zen",
        model_id: "deepseek-v4-flash-free",
        capabilities: { code: 0.9, reasoning: 0.86, speed: 0.82, cost: 1, json_reliability: 0.9 },
        default_for: ["coordinator"],
        enabled: true,
      },
    ];
    const customPool = new AgentPool(customAgents);

    test("inherits the DEFAULT pool's override by model_id when the active pool omits it", () => {
      // DEFAULT_ORCHESTRATOR_AGENTS carries first_token_timeout_ms: 55_000 for
      // nemotron-3-ultra-free — the active (custom) pool doesn't set it, so
      // the lookup must inherit it rather than fall through to baseMs.
      expect(firstTokenTimeoutFor(customPool, "nemotron-3-ultra-free", 30_000)).toBe(55_000);
    });

    test("a model unknown to both pools still returns the passed default", () => {
      expect(firstTokenTimeoutFor(customPool, "totally/unknown-model", 30_000)).toBe(30_000);
    });

    test("an explicit override in the active pool still wins over the DEFAULT pool's", () => {
      const overridingAgents: OrchestratorAgent[] = [
        {
          id: "custom-nemotron-tuned",
          provider: "opencode_zen",
          model_id: "nemotron-3-ultra-free",
          capabilities: { code: 0.8, reasoning: 0.95, speed: 0.55, cost: 1, json_reliability: 0.88 },
          default_for: ["synthesizer"],
          first_token_timeout_ms: 20_000,
          enabled: true,
        },
      ];
      const overridingPool = new AgentPool(overridingAgents);
      expect(firstTokenTimeoutFor(overridingPool, "nemotron-3-ultra-free", 30_000)).toBe(20_000);
    });

    test("DEFAULT pool inheritance is still clamped to the supplied cap", () => {
      expect(firstTokenTimeoutFor(customPool, "nemotron-3-ultra-free", 30_000, 40_000)).toBe(40_000);
    });

    test("a model disabled in the active pool (no enabled duplicate) does NOT inherit the DEFAULT override", () => {
      // Disabling is an intentional "don't trust this model" signal — the
      // DEFAULT pool's tuning must not silently resurrect it.
      const disabledOnly = new AgentPool([
        {
          id: "custom-nemotron-off",
          provider: "opencode_zen",
          model_id: "nemotron-3-ultra-free",
          capabilities: { code: 0.8, reasoning: 0.95, speed: 0.55, cost: 1, json_reliability: 0.88 },
          default_for: [],
          enabled: false,
        },
      ]);
      expect(firstTokenTimeoutFor(disabledOnly, "nemotron-3-ultra-free", 30_000)).toBe(30_000);
    });

    test("a disabled duplicate model_id does not suppress inheritance for the enabled copy", () => {
      // The pool is keyed by agent `id`, so the same model_id can appear
      // once enabled (no override) and once disabled. The enabled copy is
      // live, so DEFAULT-pool inheritance must still apply — a stale
      // disabled duplicate must not resurrect the 30s-abort bug.
      const duplicatePool = new AgentPool([
        {
          id: "custom-nemotron-on",
          provider: "opencode_zen",
          model_id: "nemotron-3-ultra-free",
          capabilities: { code: 0.8, reasoning: 0.95, speed: 0.55, cost: 1, json_reliability: 0.88 },
          default_for: ["synthesizer"],
          enabled: true,
        },
        {
          id: "custom-nemotron-off",
          provider: "openrouter",
          model_id: "nemotron-3-ultra-free",
          capabilities: { code: 0.8, reasoning: 0.95, speed: 0.55, cost: 1, json_reliability: 0.88 },
          default_for: [],
          enabled: false,
        },
      ]);
      expect(firstTokenTimeoutFor(duplicatePool, "nemotron-3-ultra-free", 30_000)).toBe(55_000);
    });
  });
});

describe("raceCandidates", () => {
  test("returns at most two healthy lanes on distinct providers", () => {
    const pool = new AgentPool(DEFAULT_ORCHESTRATOR_AGENTS);
    const candidates = pool.raceCandidates("planner", "refactor");
    expect(candidates.length).toBeGreaterThanOrEqual(1);
    expect(candidates.length).toBeLessThanOrEqual(2);
    const providers = candidates.map((agent) => agent.provider);
    expect(new Set(providers).size).toBe(providers.length);
  });

  test("never races onto a disabled agent", () => {
    const pool = new AgentPool(
      DEFAULT_ORCHESTRATOR_AGENTS.map((agent) => ({ ...agent, enabled: false })),
    );
    expect(pool.raceCandidates("planner", "refactor")).toEqual([]);
  });

  // 2026-07-29 (cron: afternoon) — B2 wiring-readiness regression pins. The
  // 2026-07-29 orchestrator-latency-and-completion plan's B2 wiring note
  // says the stage dispatch will pass `pool.raceCandidates(stage, taskType)`
  // into `raceFirstToken` for `planner` and `synthesizer` only. These cases
  // lock the observable shape a future refactor cannot silently regress.
  // All assertions are GROUNDED IN ACTUAL MEASURED BEHAVIOR (probed against
  // the current build before writing) — not in what we thought the code
  // did. The interesting observation: with the default agent pool, every
  // stage resolves to a single openrouter lane, so `raceCandidates` is
  // intentionally single-element for the default config. The wiring has
  // to handle the single-lane case via `raceFirstToken`'s `raced:false`
  // path; the test contract is therefore "the FIRST element of
  // raceCandidates always matches the cascade chain's first pick" (not
  // "always returns 2").

  test("the first picked agent is the top of the cascade chain", () => {
    const pool = new AgentPool(DEFAULT_ORCHESTRATOR_AGENTS);
    const candidates = pool.raceCandidates("planner", "refactor");
    const chain = pool.cascadeChain("planner", "refactor");
    expect(candidates.length).toBeGreaterThanOrEqual(1);
    expect(chain.length).toBeGreaterThanOrEqual(1);
    // The first picked is the cascade chain's first pick — the primary
    // lane raceFirstToken will commit to if it wins. This is the
    // wiring-readiness contract: changing which lane is the primary
    // means changing the cascade order, not the race function.
    expect(candidates[0]?.id).toBe(chain[0]?.id);
  });

  test("the default pool returns a single-element race list for planner (only one provider present)", () => {
    // The default agent pool is openrouter-only for these stages, so
    // the second-pick distinct-provider step finds nothing and the
    // wiring code MUST take the no-race path (`raced:false` inside
    // raceFirstToken). Pin this so a future "always race 2 lanes"
    // refactor can't silently degrade to a same-provider double-shot
    // (which is exactly what raceCandidates is documented to AVOID).
    const pool = new AgentPool(DEFAULT_ORCHESTRATOR_AGENTS);
    const candidates = pool.raceCandidates("planner", "refactor");
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.provider).toBe("openrouter");
  });

  test("with 2 distinct providers in the same routing tier the race list has 2 entries on those 2 providers", () => {
    // Two healthy planner candidates in the same routing tier:
    // openrouter `<model>:free` is tier 0 (note the colon, not hyphen
    // — the routing-tier function checks `endsWith(":free")` for
    // openrouter). opencode_zen `-free` is tier 0 too. The cascade
    // chain picks the strongest reasoner on each tier, and
    // raceCandidates keeps the first distinct-provider entry from
    // each. An ollama or go agent is tier 1+, so it would be excluded
    // by the tier policy — pin that the race list only contains
    // same-tier agents.
    const pool = new AgentPool([
      {
        id: "or-planner",
        provider: "openrouter",
        model_id: "test:free",
        capabilities: { code: 0.5, reasoning: 0.8, speed: 0.7, cost: 0.9, json_reliability: 0.8 },
        default_for: ["planner"],
        enabled: true,
      },
      {
        id: "zen-planner",
        provider: "opencode_zen",
        model_id: "test-free",
        capabilities: { code: 0.5, reasoning: 0.7, speed: 0.6, cost: 0.8, json_reliability: 0.7 },
        default_for: [],
        enabled: true,
      },
    ]);
    const candidates = pool.raceCandidates("planner", "general");
    expect(candidates).toHaveLength(2);
    const providers = candidates.map((agent) => agent.provider);
    expect(new Set(providers).size).toBe(2);
    expect(providers).toContain("openrouter");
    expect(providers).toContain("opencode_zen");
  });

  test("agents in different routing tiers are not paired in a single race list", () => {
    // The cost/capacity policy is a hard boundary: the active tier is
    // the MINIMUM tier number, and only same-tier candidates are
    // eligible. So `openrouter/free` (tier 0) is the active tier when
    // it exists, and an opencode_go agent (tier 1) is excluded — the
    // race list contains ONLY the free-tier openrouter agent. Pin
    // this so a future "race the next-cheapest tier as a second lane"
    // refactor can't silently break the cost/capacity policy by
    // pairing a free lane with a paid lane.
    const pool = new AgentPool([
      {
        id: "or-planner",
        provider: "openrouter",
        model_id: "openrouter/free",
        capabilities: { code: 0.5, reasoning: 0.8, speed: 0.7, cost: 0.9, json_reliability: 0.8 },
        default_for: ["planner"],
        enabled: true,
      },
      {
        id: "go-planner",
        provider: "opencode_go",
        model_id: "go-model",
        capabilities: { code: 0.5, reasoning: 0.7, speed: 0.6, cost: 0.8, json_reliability: 0.7 },
        default_for: [],
        enabled: true,
      },
    ]);
    const candidates = pool.raceCandidates("planner", "general");
    // The active tier is 0 (openrouter/free); the go-tier agent is
    // excluded. Race list = free-tier openrouter lane only.
    const providers = candidates.map((agent) => agent.provider);
    expect(providers).toEqual(["openrouter"]);
  });

  test("a single-distinct-provider pool returns a single-element array (the no-race path)", () => {
    // All healthy planner candidates on openrouter. The wiring code
    // does `if (candidates.length === 1) { /* no-race path */ }`, so
    // the return shape MUST be a single-element array (NOT two
    // openrouter duplicates, NOT []). Two openrouter lanes behind the
    // same queue is exactly what race-first-token is documented to
    // AVOID — racing them buys nothing because they share a queue.
    const pool = new AgentPool([
      {
        id: "or-planner-a",
        provider: "openrouter",
        model_id: "model-a",
        capabilities: { code: 0.5, reasoning: 0.8, speed: 0.7, cost: 0.9, json_reliability: 0.8 },
        default_for: ["planner"],
        enabled: true,
      },
      {
        id: "or-planner-b",
        provider: "openrouter",
        model_id: "model-b",
        capabilities: { code: 0.5, reasoning: 0.7, speed: 0.7, cost: 0.9, json_reliability: 0.8 },
        default_for: ["planner"],
        enabled: true,
      },
      {
        id: "or-planner-c",
        provider: "openrouter",
        model_id: "model-c",
        capabilities: { code: 0.4, reasoning: 0.6, speed: 0.7, cost: 0.9, json_reliability: 0.7 },
        default_for: ["planner"],
        enabled: true,
      },
    ]);
    const candidates = pool.raceCandidates("planner", "general");
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.provider).toBe("openrouter");
  });

  test("agents below the cascade capability floor are excluded from the race list", () => {
    // cascadeChain applies `code >= 0.55 || reasoning >= 0.55` as a
    // hard floor. A weak model (reasoning 0.4) is dropped BEFORE the
    // race step. Pin this so a future "loosen the floor" or "skip the
    // floor" refactor can't silently start racing weak lanes.
    const pool = new AgentPool([
      {
        id: "strong",
        provider: "openrouter",
        model_id: "strong",
        capabilities: { code: 0.5, reasoning: 0.8, speed: 0.7, cost: 0.9, json_reliability: 0.8 },
        default_for: ["planner"],
        enabled: true,
      },
      {
        id: "weak",
        // Same tier as "strong" (both non-free openrouter) is the point:
        // this pins the floor filter specifically, not the tier filter.
        // (Pre-2026-07-29 this fixture used provider "ollama" for "weak",
        // which incidentally relied on ollama being the tier-3 catch-all —
        // that coupling broke when ollama was promoted to tier 0 alongside
        // free lanes, since local models have no cost or rate limit either.)
        provider: "openrouter",
        model_id: "weak",
        capabilities: { code: 0.3, reasoning: 0.4, speed: 0.4, cost: 1, json_reliability: 0.4 },
        default_for: [],
        enabled: true,
      },
    ]);
    const candidates = pool.raceCandidates("planner", "general");
    // Only the strong lane clears the floor; the weak lane (same tier)
    // is excluded by the floor, leaving a single-element list.
    const ids = candidates.map((a) => a.id);
    expect(ids).toContain("strong");
    expect(ids).not.toContain("weak");
  });

  test("a fully-disabled pool returns [] (the wiring must short-circuit, not throw)", () => {
    // The wiring code runs `raceFirstToken([...raceCandidates(...)])`
    // — if raceCandidates throws when every agent is disabled, the
    // stage would never run on a misconfigured cold start. Empty array
    // is the only safe shape.
    const pool = new AgentPool(
      DEFAULT_ORCHESTRATOR_AGENTS.map((agent) => ({ ...agent, enabled: false })),
    );
    expect(pool.raceCandidates("planner", "refactor")).toEqual([]);
  });
});

describe("orchestrationRoutingTier — local ollama lane", () => {
  test("an ollama-provider agent is tier 0 (free + no rate limit), not the tier-3 catch-all", () => {
    // 2026-07-29 live incident: `local-qwythos-reviewer` (provider "ollama")
    // was added to the live pool with `default_for: ["reviewer"]`, but
    // orchestrationRoutingTier had no branch for "ollama" — it fell through
    // to the final `return 3` catch-all, below free (0), opencode_go (1),
    // and even paid openrouter/zen (2). Since the pool always has several
    // enabled tier-0 free agents, `activeTier` in `pickFor` was always 0 and
    // `tierCandidates` excluded the ollama agent entirely — the pin could
    // never be selected. Confirmed live via `server-jarvis.log`: the
    // reviewer stage resolved to `zen-deepseek-v4-flash-free` post-restart,
    // never the local agent. A local model costs nothing and has no
    // provider queue, so it belongs in tier 0 alongside remote free lanes.
    const localAgent: OrchestratorAgent = {
      id: "local-test",
      provider: "ollama",
      model_id: "some-local-model:latest",
      capabilities: { code: 0.7, reasoning: 0.7, speed: 0.9, cost: 1, json_reliability: 0.75 },
      default_for: [],
      enabled: true,
    };
    expect(orchestrationRoutingTier(localAgent)).toBe(0);
  });

  test("a self-hosted vLLM agent is tier 0 alongside Ollama", () => {
    const localAgent: OrchestratorAgent = {
      id: "vllm-local",
      provider: "vllm",
      model_id: "qwen-local",
      capabilities: { code: 0.7, reasoning: 0.7, speed: 0.9, cost: 1, json_reliability: 0.75 },
      default_for: [],
      enabled: true,
    };
    expect(orchestrationRoutingTier(localAgent)).toBe(0);
  });

  test("an ollama default_for pin is actually selected alongside enabled remote free-tier agents", () => {
    // Direct regression pin for the live incident above: with a mixed pool
    // of remote free-tier agents (no stage pin) and one local ollama agent
    // pinned to "reviewer", pickFor must return the local agent — not silently
    // exclude it because it landed in a lower-priority tier than the remote
    // free lanes.
    const pool = new AgentPool([
      {
        id: "zen-deepseek-v4-flash-free",
        provider: "opencode_zen",
        model_id: "deepseek-v4-flash-free",
        capabilities: { code: 0.9, reasoning: 0.86, speed: 0.82, cost: 1, json_reliability: 0.9 },
        default_for: [],
        enabled: true,
      },
      {
        id: "or-openrouter-free",
        provider: "openrouter",
        model_id: "openrouter/free",
        capabilities: { code: 0.55, reasoning: 0.65, speed: 0.8, cost: 1, json_reliability: 0.72 },
        default_for: [],
        enabled: true,
      },
      {
        id: "local-qwythos-reviewer",
        provider: "ollama",
        model_id: "qwythos9b-conductor:latest",
        capabilities: { code: 0.65, reasoning: 0.7, speed: 0.9, cost: 1, json_reliability: 0.75 },
        default_for: ["reviewer"],
        enabled: true,
      },
    ]);
    const picked = pool.pickFor("reviewer", "general");
    expect(picked?.id).toBe("local-qwythos-reviewer");
  });
});

describe("M1b preferLocalForStage + local-first pick", () => {
  test("preferLocalForStage is true for planner and reviewer only", () => {
    expect(preferLocalForStage("planner")).toBe(true);
    expect(preferLocalForStage("reviewer")).toBe(true);
    expect(preferLocalForStage("executor")).toBe(false);
    expect(preferLocalForStage("synthesizer")).toBe(false);
    expect(preferLocalForStage("coordinator")).toBe(false);
    expect(preferLocalForStage("rewriter")).toBe(false);
  });

  test("localStageAgent builds an enabled ollama provider agent", () => {
    const agent = localStageAgent("qwen3.5:4b");
    expect(agent.provider).toBe("ollama");
    expect(agent.model_id).toBe("qwen3.5:4b");
    expect(agent.enabled).toBe(true);
    expect(agent.default_for).toEqual([]);
  });

  test("localStageAgent carries system_prompt for known corrective models", () => {
    const agent = localStageAgent("ornith-1.0-9b:latest");
    expect(agent.system_prompt).toBeDefined();
    expect(agent.system_prompt!).toContain("old_string");
    expect(agent.system_prompt!.length).toBeLessThanOrEqual(600);
  });

  test("localStageAgent omits system_prompt for unknown local models", () => {
    const agent = localStageAgent("qwen3.5:4b");
    expect(agent.system_prompt).toBeUndefined();
  });

  test("pool pick with ollamaAvailable puts local model first for planner", () => {
    // Remote free pin would otherwise win the planner stage; M1b injects the
    // portable local pair and prefers ollama when the health gate is open.
    const pool = new AgentPool([
      {
        id: "remote-planner",
        provider: "openrouter",
        model_id: "nvidia/nemotron-3-ultra-550b-a55b:free",
        capabilities: { code: 0.78, reasoning: 0.96, speed: 0.42, cost: 1, json_reliability: 0.88 },
        default_for: ["planner"],
        enabled: true,
      },
      {
        id: "remote-free",
        provider: "openrouter",
        model_id: "openrouter/free",
        capabilities: { code: 0.55, reasoning: 0.65, speed: 0.8, cost: 1, json_reliability: 0.72 },
        default_for: [],
        enabled: true,
      },
    ]);
    const withoutLocal = pool.pickFor("planner", "general");
    expect(withoutLocal?.provider).not.toBe("ollama");

    const withLocal = pool.pickFor("planner", "general", undefined, {
      ollamaAvailable: true,
    });
    expect(withLocal?.provider).toBe("ollama");
    expect(withLocal?.model_id).toBe(DEFAULT_LOCAL_STAGE_MODELS[0]);
  });

  test("pool pick with ollamaAvailable puts local model first for reviewer", () => {
    const pool = new AgentPool([
      {
        id: "remote-reviewer",
        provider: "openrouter",
        model_id: "nvidia/nemotron-3-ultra-550b-a55b:free",
        capabilities: { code: 0.78, reasoning: 0.96, speed: 0.42, cost: 1, json_reliability: 0.88 },
        default_for: ["reviewer"],
        enabled: true,
      },
    ]);
    const withLocal = pool.pickFor("reviewer", "code_review", undefined, {
      ollamaAvailable: true,
      localModels: ["qwen3:8b", "qwen3.5:4b"],
    });
    expect(withLocal?.provider).toBe("ollama");
    expect(withLocal?.model_id).toBe("qwen3:8b");
  });

  test("a pinned self-hosted vLLM agent participates in local-first selection", () => {
    const pool = new AgentPool([
      {
        id: "remote-reviewer",
        provider: "openrouter",
        model_id: "openrouter/free",
        capabilities: { code: 0.78, reasoning: 0.96, speed: 0.42, cost: 1, json_reliability: 0.88 },
        default_for: ["reviewer"],
        enabled: true,
      },
      {
        id: "vllm-reviewer",
        provider: "vllm",
        model_id: "qwen-local",
        capabilities: { code: 0.7, reasoning: 0.7, speed: 0.9, cost: 1, json_reliability: 0.75 },
        default_for: ["reviewer"],
        enabled: true,
      },
    ]);
    expect(pool.pickFor("reviewer", "code_review", undefined, {
      ollamaAvailable: true,
      localModels: [],
    })?.id).toBe("vllm-reviewer");
  });

  test("executor and synthesizer ignore ollamaAvailable (no local-first)", () => {
    const pool = new AgentPool([
      {
        id: "remote-executor",
        provider: "openrouter",
        model_id: "openrouter/free",
        capabilities: { code: 0.9, reasoning: 0.7, speed: 0.8, cost: 1, json_reliability: 0.8 },
        default_for: ["executor", "synthesizer"],
        enabled: true,
      },
    ]);
    expect(pool.pickFor("executor", "refactor", undefined, { ollamaAvailable: true })?.provider)
      .toBe("openrouter");
    expect(pool.pickFor("synthesizer", "general", undefined, { ollamaAvailable: true })?.provider)
      .toBe("openrouter");
  });

  test("operator-pinned ollama default_for wins over injected portable locals", () => {
    const pool = new AgentPool([
      {
        id: "local-qwythos-reviewer",
        provider: "ollama",
        model_id: "qwythos9b-conductor:latest",
        capabilities: { code: 0.65, reasoning: 0.7, speed: 0.9, cost: 1, json_reliability: 0.75 },
        default_for: ["reviewer"],
        enabled: true,
      },
      {
        id: "remote-free",
        provider: "openrouter",
        model_id: "openrouter/free",
        capabilities: { code: 0.55, reasoning: 0.65, speed: 0.8, cost: 1, json_reliability: 0.72 },
        default_for: [],
        enabled: true,
      },
    ]);
    const picked = pool.pickFor("reviewer", "general", undefined, {
      ollamaAvailable: true,
      localModels: ["qwen3.5:4b"],
    });
    expect(picked?.id).toBe("local-qwythos-reviewer");
  });

  test("excluded local advances to next local then remote", () => {
    const pool = new AgentPool([
      {
        id: "remote-planner",
        provider: "openrouter",
        model_id: "openrouter/free",
        capabilities: { code: 0.55, reasoning: 0.65, speed: 0.8, cost: 1, json_reliability: 0.72 },
        default_for: ["planner"],
        enabled: true,
      },
    ]);
    const first = pool.pickFor("planner", "plan", undefined, {
      ollamaAvailable: true,
      localModels: ["qwen3.5:4b", "qwen3:8b"],
    });
    expect(first?.model_id).toBe("qwen3.5:4b");

    const second = pool.pickFor(
      "planner",
      "plan",
      new Set([`ollama:${first!.model_id}`]),
      { ollamaAvailable: true, localModels: ["qwen3.5:4b", "qwen3:8b"] },
    );
    expect(second?.provider).toBe("ollama");
    expect(second?.model_id).toBe("qwen3:8b");

    const remote = pool.pickFor(
      "planner",
      "plan",
      new Set(["ollama:qwen3.5:4b", "ollama:qwen3:8b"]),
      { ollamaAvailable: true, localModels: ["qwen3.5:4b", "qwen3:8b"] },
    );
    expect(remote?.provider).toBe("openrouter");
    expect(remote?.model_id).toBe("openrouter/free");
  });

  test("ollamaAvailable false leaves remote stage pin in place", () => {
    const pool = new AgentPool([
      {
        id: "remote-planner",
        provider: "openrouter",
        model_id: "openrouter/free",
        capabilities: { code: 0.55, reasoning: 0.65, speed: 0.8, cost: 1, json_reliability: 0.72 },
        default_for: ["planner"],
        enabled: true,
      },
    ]);
    const picked = pool.pickFor("planner", "general", undefined, {
      ollamaAvailable: false,
    });
    expect(picked?.id).toBe("remote-planner");
  });
});

describe("local stage picks respect the remaining stage window", () => {
  test("refuses a local pick when the window cannot fit a local attempt", () => {
    const pool = new AgentPool(DEFAULT_ORCHESTRATOR_AGENTS);
    const pick = pool.pickFor("reviewer", "refactor", undefined, {
      ollamaAvailable: true,
      localModels: ["qwen3.5:4b"],
      remainingStageMs: LOCAL_STAGE_MIN_WINDOW_MS - 1,
    });
    expect(pick?.provider).not.toBe("ollama");
  });

  test("allows a local pick when the window is wide enough", () => {
    const pool = new AgentPool(DEFAULT_ORCHESTRATOR_AGENTS);
    const pick = pool.pickFor("reviewer", "refactor", undefined, {
      ollamaAvailable: true,
      localModels: ["qwen3.5:4b"],
      remainingStageMs: LOCAL_STAGE_MIN_WINDOW_MS + 1,
    });
    expect(pick?.provider).toBe("ollama");
  });

  test("an unspecified window still allows local (no regression for callers without budgets)", () => {
    const pool = new AgentPool(DEFAULT_ORCHESTRATOR_AGENTS);
    const pick = pool.pickFor("reviewer", "refactor", undefined, {
      ollamaAvailable: true,
      localModels: ["qwen3.5:4b"],
    });
    expect(pick?.provider).toBe("ollama");
  });
});

describe("pickFor M5 reliability/latency ranking", () => {
  const freeAgents: OrchestratorAgent[] = [
    {
      id: "slow-reliable",
      provider: "openrouter",
      model_id: "vendor/slow-reliable:free",
      capabilities: { code: 0.95, reasoning: 0.9, speed: 0.4, cost: 1, json_reliability: 0.9 },
      default_for: [],
      enabled: true,
      billing_tier: "free",
    },
    {
      id: "fast-ok",
      provider: "openrouter",
      model_id: "vendor/fast-ok:free",
      capabilities: { code: 0.7, reasoning: 0.7, speed: 0.9, cost: 1, json_reliability: 0.75 },
      default_for: [],
      enabled: true,
      billing_tier: "free",
    },
  ];

  test("refuses a graded model whose p50 first_token exceeds remainingStageMs", () => {
    const pool = new AgentPool(freeAgents).withReliabilityStats((agent) => {
      if (agent.id === "slow-reliable") {
        return {
          key: `${agent.provider}:${agent.model_id}`,
          sampleCount: 8,
          successRate: 1,
          p50FirstTokenMs: 25_000,
        };
      }
      return {
        key: `${agent.provider}:${agent.model_id}`,
        sampleCount: 8,
        successRate: 0.85,
        p50FirstTokenMs: 1_500,
      };
    });

    const picked = pool.pickFor("executor", "refactor", undefined, {
      remainingStageMs: 5_000,
    });
    expect(picked?.id).toBe("fast-ok");
  });

  test("ranks measured peers by successRate / latency when no stage pin", () => {
    const pool = new AgentPool(freeAgents).withReliabilityStats((agent) => {
      if (agent.id === "slow-reliable") {
        return {
          key: `${agent.provider}:${agent.model_id}`,
          sampleCount: 10,
          successRate: 1,
          p50FirstTokenMs: 12_000,
        };
      }
      return {
        key: `${agent.provider}:${agent.model_id}`,
        sampleCount: 10,
        successRate: 0.9,
        p50FirstTokenMs: 800,
      };
    });

    // Budget generous enough that neither is refused — ranking should prefer fast.
    const picked = pool.pickFor("executor", "refactor", undefined, {
      remainingStageMs: 60_000,
    });
    expect(picked?.id).toBe("fast-ok");
  });

  test("does not empty the tier when every graded model exceeds budget", () => {
    const pool = new AgentPool(freeAgents).withReliabilityStats((agent) => ({
      key: `${agent.provider}:${agent.model_id}`,
      sampleCount: 8,
      successRate: 0.9,
      p50FirstTokenMs: 50_000,
    }));

    const picked = pool.pickFor("executor", "refactor", undefined, {
      remainingStageMs: 1_000,
    });
    // Fail-open: keep original tier rather than leave the stage uncovered.
    expect(picked).toBeDefined();
  });
});

describe("pickFor no-tool demotion (W3.4)", () => {
  beforeEach(() => {
    __resetModelHealthForTests();
  });

  const pair: OrchestratorAgent[] = [
    {
      id: "no-tool-heavy",
      provider: "openrouter",
      model_id: "vendor/no-tool:free",
      capabilities: { code: 0.99, reasoning: 0.9, speed: 0.9, cost: 1, json_reliability: 0.9 },
      default_for: ["executor"],
      enabled: true,
      billing_tier: "free",
    },
    {
      id: "tool-healthy",
      provider: "openrouter",
      model_id: "vendor/tools:free",
      capabilities: { code: 0.7, reasoning: 0.7, speed: 0.7, cost: 1, json_reliability: 0.7 },
      default_for: [],
      enabled: true,
      billing_tier: "free",
    },
  ];

  test("demotes a high no-tool model from preferred executor picks", () => {
    for (let i = 0; i < MIN_NO_TOOL_SAMPLE + 4; i++) {
      // >60% no-tool over sample floor.
      recordExecutorTurn("openrouter", "vendor/no-tool:free", i % 5 === 0);
    }
    const pool = new AgentPool(pair);
    // Without demotion the default_for pin would win; demotion must fall through.
    expect(pool.pickFor("executor", "refactor")?.id).toBe("tool-healthy");
  });

  test("never empties the pool when every candidate is demoted", () => {
    for (const agent of pair) {
      for (let i = 0; i < MIN_NO_TOOL_SAMPLE + 2; i++) {
        recordExecutorTurn(agent.provider, agent.model_id, false);
      }
    }
    const pool = new AgentPool(pair);
    expect(pool.pickFor("executor", "refactor")).toBeDefined();
  });

  test("does not demote on non-executor stages", () => {
    for (let i = 0; i < MIN_NO_TOOL_SAMPLE + 4; i++) {
      recordExecutorTurn("openrouter", "vendor/no-tool:free", false);
    }
    const plannerPair: OrchestratorAgent[] = [
      { ...pair[0]!, default_for: ["planner"] },
      { ...pair[1]!, default_for: [] },
    ];
    const pool = new AgentPool(plannerPair);
    expect(pool.pickFor("planner", "general")?.id).toBe("no-tool-heavy");
  });
});

/**
 * Phase D rollouts must cost nothing. `preferLocalForStage` alone cannot
 * guarantee that: free-tier remote agents share `orchestrationRoutingTier() === 0`
 * with Ollama, so "prefer local" still leaves them eligible in the general
 * ranking path. The ALS flag therefore has to both widen the preference AND
 * hard-filter the tier candidates.
 */
describe("rollout local-only routing", () => {
  const mixed: OrchestratorAgent[] = [
    {
      id: "free-remote",
      provider: "openrouter",
      model_id: "some-model:free",
      capabilities: { code: 0.9, reasoning: 0.9, speed: 0.9, cost: 1, json_reliability: 0.9 },
      default_for: ["executor", "synthesizer"],
      enabled: true,
    },
    {
      id: "free-zen",
      provider: "opencode_zen",
      model_id: "deepseek-v4-flash-free",
      capabilities: { code: 0.9, reasoning: 0.9, speed: 0.9, cost: 1, json_reliability: 0.9 },
      default_for: [],
      enabled: true,
    },
    {
      id: "local-qwen",
      provider: "ollama",
      model_id: "qwen3.5:4b",
      capabilities: { code: 0.5, reasoning: 0.5, speed: 0.6, cost: 1, json_reliability: 0.6 },
      default_for: [],
      enabled: true,
    },
  ];

  test("every stage resolves to ollama inside runRolloutLocalOnly", () => {
    const pool = new AgentPool(mixed);
    runRolloutLocalOnly(() => {
      for (const stage of ["executor", "synthesizer", "planner", "reviewer", "coordinator"]) {
        const pick = pool.pickFor(stage, "refactor", undefined, {
          ollamaAvailable: true,
          localModels: ["qwen3.5:4b"],
        });
        expect(pick?.provider, `stage=${stage} escaped to a non-local provider`).toBe("ollama");
      }
    });
  });

  test("self-hosted vLLM stays eligible and remote agents are filtered in rollout mode", () => {
    const pool = new AgentPool([
      {
        id: "remote-executor",
        provider: "openrouter",
        model_id: "openrouter/free",
        capabilities: { code: 0.9, reasoning: 0.9, speed: 0.9, cost: 1, json_reliability: 0.9 },
        default_for: ["executor"],
        enabled: true,
      },
      {
        id: "vllm-executor",
        provider: "vllm",
        model_id: "qwen-local",
        capabilities: { code: 0.7, reasoning: 0.7, speed: 0.9, cost: 1, json_reliability: 0.75 },
        default_for: ["executor"],
        enabled: true,
      },
    ]);
    runRolloutLocalOnly(() => {
      expect(pool.pickFor("executor", "refactor")?.id).toBe("vllm-executor");
    });
  });

  test("free-tier remote still wins outside a rollout (no behavior change)", () => {
    const pool = new AgentPool(mixed);
    // executor/synthesizer are deliberately NOT in preferLocalForStage's set,
    // so outside a rollout the remote default_for pin must still win.
    expect(pool.pickFor("executor", "refactor")?.id).toBe("free-remote");
    expect(pool.pickFor("synthesizer", "refactor")?.id).toBe("free-remote");
  });

  test("preferLocalForStage is unchanged outside a rollout", () => {
    expect(preferLocalForStage("planner")).toBe(true);
    expect(preferLocalForStage("reviewer")).toBe(true);
    expect(preferLocalForStage("executor")).toBe(false);
    expect(preferLocalForStage("synthesizer")).toBe(false);
  });

  test("preferLocalForStage widens to every stage inside a rollout", () => {
    runRolloutLocalOnly(() => {
      expect(preferLocalForStage("executor")).toBe(true);
      expect(preferLocalForStage("synthesizer")).toBe(true);
    });
  });

  test("the flag does not leak out of its async scope", async () => {
    await runRolloutLocalOnly(async () => {
      expect(preferLocalForStage("executor")).toBe(true);
    });
    expect(preferLocalForStage("executor")).toBe(false);
  });
});
