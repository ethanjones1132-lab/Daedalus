import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { InvalidConfigError, codeModeEnabled, defaultConfig, invalidateConfigCache, loadConfig, llamaCppSetupIssues, llamaCppStartRefusal, normalizeConfig, normalizeSettingMutation, saveConfig, validateConfig, ensureWorkspaceDirectory } from "./config";
import { resolveWorkSessionLimits } from "./harness/work-session-limits";
import { hasStageRouteOverride, resolveStageRoute, validateStageRouteConfig } from "./orchestration/stage-route-policy";
import { isolatedTestStateRoot } from "./state-root";

describe("work-session limits", () => {
  const defaults = {
    maxWallMs: 3_600_000,
    maxSegments: 8,
    noProgressSegments: 2,
    segmentMs: 900_000,
    maxTokens: null,
  };

  test("defaults resolve when the block is absent", () => {
    const cfg = defaultConfig();
    delete cfg.orchestrator.work_session;

    expect(resolveWorkSessionLimits(cfg)).toEqual(defaults);
  });

  test("a blank or zero saved field keeps the default", () => {
    const cfg = normalizeConfig({
      orchestrator: {
        work_session: {
          max_wall_ms: 0,
          max_segments: "",
          no_progress_segments: null,
          segment_ms: Number.NaN,
          max_tokens: 0,
        },
      },
    });

    expect(resolveWorkSessionLimits(cfg)).toEqual(defaults);
  });

  test("values are clamped", () => {
    const belowMinimums = normalizeConfig({
      orchestrator: {
        work_session: {
          max_wall_ms: 0.5,
          max_segments: 0.5,
          no_progress_segments: 0.5,
          segment_ms: 0.5,
        },
      },
    });
    const aboveMaximums = normalizeConfig({
      orchestrator: {
        work_session: {
          max_wall_ms: 14_400_001,
          max_segments: 25,
          no_progress_segments: 7,
          segment_ms: 1_800_001,
        },
      },
    });

    expect(resolveWorkSessionLimits(belowMinimums)).toEqual({
      ...defaults,
      maxWallMs: 300_000,
      maxSegments: 1,
      noProgressSegments: 1,
      segmentMs: 300_000,
    });
    expect(resolveWorkSessionLimits(aboveMaximums)).toEqual({
      ...defaults,
      maxWallMs: 14_400_000,
      maxSegments: 24,
      noProgressSegments: 6,
      segmentMs: 1_800_000,
    });
  });

  test("fractional limits are floored to whole counts and milliseconds", () => {
    const cfg = normalizeConfig({
      orchestrator: {
        work_session: {
          max_wall_ms: 1_200_000.5,
          max_segments: 7.5,
          no_progress_segments: 2.5,
          segment_ms: 600_000.5,
        },
      },
    });

    expect(resolveWorkSessionLimits(cfg)).toEqual({
      ...defaults,
      maxWallMs: 1_200_000,
      maxSegments: 7,
      noProgressSegments: 2,
      segmentMs: 600_000,
    });
  });

  test("max_tokens is unlimited unless it is a positive integer", () => {
    const positiveLimit = normalizeConfig({ orchestrator: { work_session: { max_tokens: 12_000 } } });
    const fractionalLimit = normalizeConfig({ orchestrator: { work_session: { max_tokens: 12_000.5 } } });
    const negativeLimit = normalizeConfig({ orchestrator: { work_session: { max_tokens: -1 } } });

    expect(resolveWorkSessionLimits(positiveLimit).maxTokens).toBe(12_000);
    expect(resolveWorkSessionLimits(fractionalLimit).maxTokens).toBeNull();
    expect(resolveWorkSessionLimits(negativeLimit).maxTokens).toBeNull();
  });

  test("round-trips non-default limits through saveConfig and loadConfig", () => {
    const dir = mkdtempSync(join(isolatedTestStateRoot() ?? tmpdir(), "work-session-config-"));
    const configFile = join(dir, "config.json");
    const currentConfig = defaultConfig(dir);

    try {
      saveConfig({
        active_backend: "ollama",
        jarvis_path: dir,
        orchestrator: {
          ...currentConfig.orchestrator,
          work_session: {
            max_wall_ms: 4_800_000,
            max_segments: 10,
            no_progress_segments: 3,
            segment_ms: 600_000,
            max_tokens: 12_000,
          },
        },
      }, { currentConfig, configFile });

      expect(resolveWorkSessionLimits(loadConfig({ configFile, home: dir }))).toEqual({
        maxWallMs: 4_800_000,
        maxSegments: 10,
        noProgressSegments: 3,
        segmentMs: 600_000,
        maxTokens: 12_000,
      });
    } finally {
      invalidateConfigCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("code mode configuration", () => {
  test("defaults off and normalizes blank or invalid settings to off", () => {
    expect(defaultConfig().tools.code_mode).toBe("off");
    expect(normalizeConfig({ tools: { code_mode: "" } }).tools.code_mode).toBe("off");
    expect(normalizeConfig({ tools: { code_mode: "enabled" } }).tools.code_mode).toBe("off");
    expect(normalizeConfig({ tools: { code_mode: "on" } }).tools.code_mode).toBe("on");
    const config = normalizeConfig({ tools: { code_mode: "on" } });
    expect(codeModeEnabled(config, "0")).toBe(false);
    expect(codeModeEnabled(config, "1")).toBe(true);
    expect(codeModeEnabled(normalizeConfig({ tools: { code_mode: "off" } }), "invalid")).toBe(false);
  });
});

describe("normalizeSettingMutation", () => {
  test("rejects an unknown key", () => {
    expect(() => normalizeSettingMutation({ key: "unknown", value: true })).toThrow("unknown_setting");
  });

  test("accepts a known key and serializes a string", () => {
    const result = normalizeSettingMutation({ key: "system_prompt", value: "be terse" });
    expect(result).toEqual({ key: "system_prompt", value: "be terse" });
  });

  test("serializes an object value", () => {
    const result = normalizeSettingMutation({ key: "ollama", value: { model: "qwen3:8b" } });
    expect(result.key).toBe("ollama");
    expect(JSON.parse(result.value)).toEqual({ model: "qwen3:8b" });
  });

  test("serializes a number value", () => {
    const result = normalizeSettingMutation({ key: "temperature", value: 0.5 });
    expect(result).toEqual({ key: "temperature", value: "0.5" });
  });
});

describe("review repair budget", () => {
  test("clamps configured repair rounds to the safe 0..2 range", () => {
    expect(normalizeConfig({ orchestrator: { max_review_repair_rounds: 99 } }).orchestrator.max_review_repair_rounds).toBe(2);
    expect(normalizeConfig({ orchestrator: { max_review_repair_rounds: -3 } }).orchestrator.max_review_repair_rounds).toBe(0);
    expect(normalizeConfig({ orchestrator: { max_review_repair_rounds: "not-a-number" } }).orchestrator.max_review_repair_rounds).toBe(1);
  });
});

describe("orchestration stage route config", () => {
  test("resets a persisted pin and fallback list to automatic and observes no override", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-stage-route-reset-"));
    const file = join(dir, "config.json");
    const target = { provider: "ollama", model: "old-stage-model" };

    try {
      const pinned = saveConfig({
        orchestrator: {
          stage_models: { executor: target },
          fallback_chains: { executor: [{ provider: "vllm", model: "old-fallback" }] },
        },
      } as any, { currentConfig: defaultConfig(), configFile: file });
      expect(pinned.orchestrator.stage_models?.executor).toEqual(target);

      const reset = saveConfig({
        orchestrator: {
          stage_models: { executor: "automatic" },
          fallback_chains: { executor: "automatic" },
        },
      } as any, { currentConfig: pinned, configFile: file });
      const loaded = loadConfig({ configFile: file, home: dir });

      expect(reset.orchestrator.stage_models?.executor).toBe("automatic");
      expect(loaded.orchestrator.stage_models?.executor).toBe("automatic");
      expect(loaded.orchestrator.fallback_chains?.executor).toBe("automatic");
      expect(hasStageRouteOverride(loaded, "executor")).toBe(false);
      expect(resolveStageRoute(
        loaded,
        "executor",
        { primary: { provider: "ollama", model: "automatic-primary" }, fallbacks: [] },
        new Set(),
      )).toEqual([{ provider: "ollama", model: "automatic-primary" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("trajectory snapshot retention config", () => {
  test.each([-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid limit %p", (limit) => {
    const cfg = normalizeConfig(
      { orchestrator: { conductor_learning: { max_trajectory_snapshots: limit } } },
      { healInvalidTrajectorySnapshots: false },
    );
    const validation = validateConfig(cfg);
    expect(validation.valid).toBe(false);
    expect(validation.errors.some((error) => error.includes("max_trajectory_snapshots"))).toBe(true);
  });

  test("heals legacy invalid values to the documented default", () => {
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => { warnings.push(String(args[0])); };
    try {
      const cfg = normalizeConfig({
        orchestrator: { conductor_learning: { max_trajectory_snapshots: -1 } },
      });
      expect(cfg.orchestrator.conductor_learning.max_trajectory_snapshots).toBe(500);
      expect(warnings.some((warning) => warning.includes("max_trajectory_snapshots"))).toBe(true);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("accepts finite positive integer limits", () => {
    for (const limit of [1, 500, 10_000]) {
      const cfg = normalizeConfig(
        { orchestrator: { conductor_learning: { max_trajectory_snapshots: limit } } },
        { healInvalidTrajectorySnapshots: false },
      );
      expect(validateConfig(cfg).valid).toBe(true);
    }
  });

  test("rejects an invalid save without replacing the existing config", () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-config-retention-"));
    const file = join(dir, "config.json");
    const before = JSON.stringify(defaultConfig(), null, 2);
    writeFileSync(file, before);
    let thrown: unknown;
    let after: string | null = null;
    try {
      saveConfig(
        {
          orchestrator: { conductor_learning: { max_trajectory_snapshots: -1 } },
        } as any,
        { currentConfig: defaultConfig(), configFile: file },
      );
    } catch (error) {
      thrown = error;
    } finally {
      after = readFileSync(file, "utf8");
      rmSyncRetry(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
    expect(thrown).toBeInstanceOf(InvalidConfigError);
    expect(after).toBe(before);
  });
});

describe("comparison generation config", () => {
  test("is absent by default so ordinary request generation is unchanged", () => {
    const cfg = defaultConfig();
    expect(Object.prototype.hasOwnProperty.call(cfg, "comparison_generation")).toBe(false);
    expect(validateConfig(cfg).valid).toBe(true);
  });

  test("accepts a complete bounded comparison policy", () => {
    const cfg = normalizeConfig({
      comparison_generation: { max_tokens: 16, temperature: 0, top_p: 1 },
    });

    expect(validateConfig(cfg).valid).toBe(true);
  });

  test.each([
    null,
    {},
    { max_tokens: 16, temperature: 0, top_p: 1, extra: true },
    { max_tokens: 0, temperature: 0, top_p: 1 },
    { max_tokens: 1.5, temperature: 0, top_p: 1 },
    { max_tokens: 32_769, temperature: 0, top_p: 1 },
    { max_tokens: 16, temperature: Number.NaN, top_p: 1 },
    { max_tokens: 16, temperature: 2.01, top_p: 1 },
    { max_tokens: 16, temperature: 0, top_p: 0 },
    { max_tokens: 16, temperature: 0, top_p: 1.01 },
  ])("rejects malformed comparison policy %p", (comparison_generation) => {
    const cfg = normalizeConfig({ comparison_generation });
    const validation = validateConfig(cfg);

    expect(validation.valid).toBe(false);
    expect(validation.errors.some((error) => error.includes("comparison_generation"))).toBe(true);
  });
});

describe("Claude CLI auth mode config", () => {
  test("defaults legacy config inputs to proxy mode", () => {
    expect(defaultConfig().claude_cli.auth_mode).toBe("proxy");
    expect(normalizeConfig({ claude_cli: { enabled: true } }).claude_cli.auth_mode).toBe("proxy");
  });

  test("round-trips an explicit subscription mode", () => {
    const config = normalizeConfig({ claude_cli: { auth_mode: "subscription" } });
    const roundTrip = normalizeConfig(JSON.parse(JSON.stringify(config)));
    expect(roundTrip.claude_cli.auth_mode).toBe("subscription");
  });
});

describe("Claude CLI delegate config", () => {
  test("projects safe delegate defaults into legacy Claude CLI config", () => {
    // Post-2026-07-26 free-first delegate work: when no model is set, the
    // delegate defaults to "auto" (free-first, thrash → cheap Go). The
    // Anthropic-native OpenCode Go primary is the fallback after thrash.
    const delegate = normalizeConfig({ claude_cli: { enabled: true } }).claude_cli.delegate;

    expect(delegate).toEqual({
      enabled: true,
      policy: "delegate_first",
      permission_mode: "acceptEdits",
      allowed_tools: [
        "Read", "Edit", "Write", "MultiEdit", "Grep", "Glob", "Bash",
        "WebSearch", "WebFetch", "TodoWrite",
      ],
      model: "auto",
      free_thrash_threshold: 2,
      exploration_limit_ms: 45_000,
      native_fallback_reserve_ms: 30_000,
      thrash_ttl_ms: 30 * 60_000,
      timeout_ms: 420_000,
    });
  });

  test("projects auto into an unset delegate", () => {
    // After the free-first change, an explicit empty delegate.model merges
    // through deepMerge's blank-string guard and stays on the "auto" default;
    // the migration only kicks in when the merged value is missing entirely
    // (not when an explicit empty string is overridden by a non-empty default).
    const delegate = normalizeConfig({ claude_cli: { enabled: true, delegate: { model: "" } } }).claude_cli.delegate;
    expect(delegate.model).toBe("auto");
  });

  test("round-trips explicit delegate settings", () => {
    const config = normalizeConfig({
      claude_cli: {
        delegate: {
          enabled: false,
          policy: "escalation",
          permission_mode: "bypassPermissions",
          allowed_tools: ["Read", "Edit", "Bash(powershell:*)"],
          model: "opus",
          timeout_ms: 12_345,
        },
      },
    });

    expect(normalizeConfig(JSON.parse(JSON.stringify(config))).claude_cli.delegate).toEqual(
      config.claude_cli.delegate,
    );
  });

  test("stale on-disk allowlist without Bash is re-unioned with the floor (2026-08-04 live)", () => {
    // Production config had dropped Bash after deepMerge replaced the default
    // array wholesale — verification greps via shell were then policy-denied.
    const delegate = normalizeConfig({
      claude_cli: {
        delegate: {
          allowed_tools: [
            "Read", "Edit", "Write", "MultiEdit", "Grep", "Glob",
            "WebSearch", "WebFetch", "TodoWrite",
          ],
        },
      },
    }).claude_cli.delegate;
    expect(delegate.allowed_tools).toContain("Bash");
    expect(delegate.allowed_tools).toContain("Read");
    expect(delegate.allowed_tools).toContain("Write");
  });
});

describe("skill distillation config", () => {
  test("enables judge-gated automatic promotion by default", () => {
    const config = defaultConfig().orchestrator.skill_distillation;
    expect(config.auto_promote).toBe(true);
    expect(config.min_judge_score).toBe(0.75);
  });
});

describe("stale jarvis_path warning dedupe (Task 3.5)", () => {
  test("warns once per distinct stale path per process, not on every normalization", () => {
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => { warnings.push(String(args[0])); };
    try {
      const options = { platform: "win32" as NodeJS.Platform, exists: () => false };
      const stale = { jarvis_path: "/root/.openclaw/agents/task35-dedupe-fixture/workspace" };
      normalizeConfig(stale, options);
      normalizeConfig(stale, options);
      normalizeConfig(stale, options);
      const staleWarnings = warnings.filter((w) => w.includes("task35-dedupe-fixture"));
      expect(staleWarnings.length).toBe(1);
      // A DIFFERENT stale path is new information and warns again.
      normalizeConfig({ jarvis_path: "/root/.openclaw/agents/task35-other-fixture/workspace" }, options);
      expect(warnings.filter((w) => w.includes("task35-other-fixture")).length).toBe(1);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("the stale path is still corrected in memory on every call", () => {
    const options = { platform: "win32" as NodeJS.Platform, exists: () => false };
    const cfg = normalizeConfig({ jarvis_path: "/root/.openclaw/agents/task35-dedupe-fixture/workspace" }, options);
    expect(cfg.jarvis_path).not.toContain("/root/");
  });
});

describe("conductor fallback default", () => {
  test("the conductor fallback default is not the 85%-error model", () => {
    // model_attributions 2026-07-29: gemma4:e2b n=67, 85.1% error. It was
    // picked at config.ts:596 on latency alone (~1.8s vs ~4.4s) with no
    // error-rate input. A fallback that fails 85% of the time is not a fallback.
    const cfg = defaultConfig();
    expect(cfg.orchestrator.conductor.fallback_model).not.toBe("gemma4:e2b");
  });

  test("the conductor primary and fallback default to distinct models", () => {
    // 2026-07-29: an earlier pass fixed the 85%-error fallback by matching it
    // to the (then) primary, which silently collapsed model === fallback_model
    // — a no-op fallback with nothing left to fall back to. Structural guard so
    // a future edit can't reintroduce that degeneracy without failing loudly.
    const cfg = defaultConfig();
    expect(cfg.orchestrator.conductor.fallback_model).not.toBe(cfg.orchestrator.conductor.model);
  });
});

describe("llama.cpp artifact paths", () => {
  test("defaultConfig ships no machine-specific llama.cpp paths", () => {
    const cfg = defaultConfig();
    expect(cfg.llama_cpp.server_path).toBe("");
    expect(cfg.llama_cpp.model_path).toBe("");
    expect(cfg.llama_cpp.mtp_path).toBe("");
  });

  test("blank llama.cpp paths warn instead of blocking a save", () => {
    const cfg = defaultConfig();
    cfg.active_backend = "llama_cpp";
    const validation = validateConfig(cfg);
    expect(validation.errors).toEqual([]);
    expect(validation.warnings.some((w) => w.includes("JARVIS_LLAMA_SERVER_PATH"))).toBe(true);
    expect(validation.warnings.some((w) => w.includes("JARVIS_LLAMA_MODEL_PATH"))).toBe(true);
    // DD-164: the warning has to name what is missing (the Unsloth b12651
    // build with both CUDA DLLs, the model GGUF) and the alternatives, or a
    // first run is a dead end even though it "warns".
    const serverWarning = validation.warnings.find((w) => w.includes("llama_cpp.server_path"));
    const modelWarning = validation.warnings.find((w) => w.includes("llama_cpp.model_path"));
    expect(serverWarning).toContain("Unsloth's llama.cpp b12651 build");
    expect(serverWarning).toContain("llama-unsloth-b12651");
    expect(serverWarning).toContain("cudart64_*.dll");
    expect(serverWarning).toContain("cublas64_*.dll");
    expect(serverWarning).toContain("already-running llama.cpp server");
    expect(serverWarning).toContain("Ollama, OpenRouter or Claude Code CLI");
    expect(modelWarning).toContain("Inkling-2-Mini-UD-IQ3_XXS.gguf");
    expect(modelWarning).toContain("already-running llama.cpp server");
    expect(modelWarning).toContain("Ollama, OpenRouter or Claude Code CLI");
  });

  test("an unspawnable llama.cpp start is refused by name, not spawned blank", () => {
    // DD-164: the backend start must not hand a blank path to a spawn. The
    // refusal names the missing setting and where its path comes from.
    const refusal = llamaCppStartRefusal(defaultConfig().llama_cpp);
    expect(refusal).not.toBeNull();
    expect(refusal ?? "").toContain("llama_cpp.server_path");
    expect(refusal ?? "").toContain("JARVIS_LLAMA_SERVER_PATH");
    expect(refusal ?? "").toContain("llama-unsloth-b12651");

    // A configured pair has nothing to refuse; a blank model_path is refused
    // next, naming that setting rather than the server executable.
    expect(llamaCppSetupIssues({
      ...defaultConfig().llama_cpp,
      server_path: "X:/llama/llama-server.exe",
      model_path: "X:/models/inkling.gguf",
    })).toEqual([]);
    expect(llamaCppStartRefusal({
      ...defaultConfig().llama_cpp,
      server_path: "X:/llama/llama-server.exe",
    }) ?? "").toContain("llama_cpp.model_path");
    expect(llamaCppStartRefusal(undefined) ?? "").toContain("llama_cpp.server_path");
  });

  test("configured llama.cpp paths survive normalization of a stored config", () => {
    const stored = { llama_cpp: { server_path: "X:/llama/llama-server.exe", model_path: "X:/models/model.gguf" } };
    const cfg = normalizeConfig(stored);
    expect(cfg.llama_cpp.server_path).toBe("X:/llama/llama-server.exe");
    expect(cfg.llama_cpp.model_path).toBe("X:/models/model.gguf");
    expect(cfg.llama_cpp.mtp_path).toBe("");
    expect(validateConfig({ ...cfg, active_backend: "llama_cpp" }).warnings.some((w) => w.includes("llama.cpp"))).toBe(false);
  });
});

describe("llama.cpp default profile", () => {
  test("defaultConfig ships the Inkling-2-Mini AgentFast profile", () => {
    const cfg = defaultConfig();
    expect(cfg.llama_cpp.model).toBe("Inkling-2-Mini-UD-IQ3_XXS.gguf");
    expect(cfg.llama_cpp.base_url).toBe("http://127.0.0.1:8080/v1");
    expect(cfg.llama_cpp.port).toBe(8080);
    expect(cfg.llama_cpp.context_window).toBe(57344);
    expect(cfg.llama_cpp.reasoning_budget).toBe(2048);
    expect(cfg.llama_cpp.cache_type).toBe("q4_0");
    expect(cfg.llama_cpp.n_cpu_moe).toBe(0);
    // The DD-145 measured placement: experts of looped layers 6-17 on the GPU.
    expect(cfg.llama_cpp.override_tensor).toBe(
      "blk\\.(0|1|2|3|4|5|18|19|20|21|22|23)\\.ffn_.*_exps\\.=CPU",
    );
    expect(cfg.llama_cpp.override_tensor).not.toContain("|15|16|17|18|");
    expect(cfg.llama_cpp.batch_size).toBe(512);
    expect(cfg.llama_cpp.threads).toBe(8);
    expect(cfg.llama_cpp.batch_threads).toBe(6);
    expect(cfg.llama_cpp.reasoning_effort).toBe("medium");
    expect(cfg.llama_cpp.no_host).toBe(true);
    expect(cfg.llama_cpp.no_repack).toBe(true);
    expect(cfg.llama_cpp.cache_prompt).toBe(true);
    expect(cfg.llama_cpp.cache_reuse).toBe(0);
    // Speculation is off for this model, and the conductor carries its sampling.
    expect(cfg.llama_cpp.spec_type).toBe("");
    expect(cfg.orchestrator.conductor.model).toBe("Inkling-2-Mini-UD-IQ3_XXS.gguf");
    expect(cfg.orchestrator.conductor.temperature).toBe(1);
    expect(cfg.orchestrator.conductor.top_p).toBe(1);
    expect(cfg.orchestrator.conductor.top_k).toBe(0);
    expect(cfg.orchestrator.conductor.min_p).toBe(0);
    expect(cfg.orchestrator.conductor.num_ctx).toBe(57344);
  });

  test("the default config validates against the new llama.cpp model name", () => {
    const cfg = defaultConfig();
    cfg.active_backend = "llama_cpp";
    const validation = validateConfig(cfg);
    expect(validation.errors).toEqual([]);
    expect(validateStageRouteConfig(cfg.orchestrator, cfg.llama_cpp.model)).toEqual([]);
  });

  test("a stored pre-change llama.cpp block keeps the legacy launch values", () => {
    // Same shape an install saved before the Inkling-2-Mini default: no
    // cache_type / -ot / thread / reasoning_effort / no_host / cache flags.
    const stored = {
      llama_cpp: {
        base_url: "http://127.0.0.1:8080/v1",
        model: "Qwen3.6-35B-A3B-UD-IQ2_M-keep96.gguf",
        server_path: "X:/llama/llama-server.exe",
        model_path: "X:/models/keep96.gguf",
        mtp_path: "",
        port: 8080,
        context_window: 16384,
        reasoning_budget: 0,
        n_cpu_moe: 0,
        batch_size: 1024,
        spec_type: "draft-mtp,ngram-mod",
        spec_draft_n_max: 2,
      },
    };
    const cfg = normalizeConfig(stored);
    expect(cfg.llama_cpp.model).toBe("Qwen3.6-35B-A3B-UD-IQ2_M-keep96.gguf");
    expect(cfg.llama_cpp.cache_type).toBe("q8_0");
    expect(cfg.llama_cpp.override_tensor).toBe("");
    expect(cfg.llama_cpp.threads).toBe(0);
    expect(cfg.llama_cpp.batch_threads).toBe(0);
    expect(cfg.llama_cpp.reasoning_effort).toBe("");
    expect(cfg.llama_cpp.no_host).toBe(false);
    expect(cfg.llama_cpp.no_repack).toBe(false);
    expect(cfg.llama_cpp.cache_prompt).toBe(false);
    expect(cfg.llama_cpp.cache_reuse).toBeNull();
    expect(cfg.llama_cpp.spec_type).toBe("draft-mtp,ngram-mod");
  });

  test("a stored Agent-profile llama.cpp block keeps its DD-144 launch values", () => {
    // Saved after DD-144, before DD-145: f16 KV, experts of layers 6-14 on the
    // GPU, six threads. Only a fresh default moves to AgentFast.
    const stored = {
      llama_cpp: {
        base_url: "http://127.0.0.1:8080/v1",
        model: "Inkling-2-Mini-UD-IQ3_XXS.gguf",
        server_path: "X:/llama/llama-server.exe",
        model_path: "X:/models/inkling.gguf",
        mtp_path: "",
        port: 8080,
        context_window: 57344,
        reasoning_budget: 2048,
        n_cpu_moe: 0,
        batch_size: 512,
        spec_type: "",
        spec_draft_n_max: 0,
        cache_type: "f16",
        override_tensor: "blk\\.(0|1|2|3|4|5|15|16|17|18|19|20|21|22|23)\\.ffn_.*_exps\\.=CPU",
        threads: 6,
        batch_threads: 6,
        reasoning_effort: "medium",
        no_host: true,
        no_repack: true,
        cache_prompt: true,
        cache_reuse: 0,
      },
    };
    const cfg = normalizeConfig(stored);
    expect(cfg.llama_cpp.cache_type).toBe("f16");
    expect(cfg.llama_cpp.override_tensor).toBe(
      "blk\\.(0|1|2|3|4|5|15|16|17|18|19|20|21|22|23)\\.ffn_.*_exps\\.=CPU",
    );
    expect(cfg.llama_cpp.threads).toBe(6);
    expect(cfg.llama_cpp.batch_threads).toBe(6);
  });

  test("a paths-only llama.cpp block takes the current model defaults", () => {
    // Not a pre-change row: the fields every saved row carries fall back to the
    // shipped Inkling-2-Mini AgentFast profile rather than the keep96 values.
    const cfg = normalizeConfig({ llama_cpp: { server_path: "X:/llama/llama-server.exe", model_path: "X:/models/inkling.gguf" } });
    expect(cfg.llama_cpp.model).toBe("Inkling-2-Mini-UD-IQ3_XXS.gguf");
    expect(cfg.llama_cpp.context_window).toBe(57344);
    expect(cfg.llama_cpp.reasoning_budget).toBe(2048);
    // Placement fields the block predates still take the legacy no-ops; the
    // AgentFast values belong to a fresh `defaultConfig()` only.
    expect(cfg.llama_cpp.cache_type).toBe("q8_0");
    expect(cfg.llama_cpp.threads).toBe(0);
  });
});

describe("first-run workspace config", () => {
  test("first load returns the app-owned workspace path before any config is written", () => {
    const home = mkdtempSync(join(tmpdir(), "jarvis-first-load-"));
    const configFile = join(home, ".openclaw", "jarvis", "config.json");
    const expectedWorkspace = join(home, ".openclaw", "agents", "coderclaw", "workspace", "home-base");

    try {
      const config = loadConfig({ configFile, home });

      expect(config.jarvis_path).toBe(expectedWorkspace);
      expect(config.jarvis_path.trim()).not.toBe("");
      expect(existsSync(configFile)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("preserves an existing configured workspace path on first load", () => {
    const home = mkdtempSync(join(tmpdir(), "jarvis-configured-workspace-"));
    const configDir = join(home, ".openclaw", "jarvis");
    const workspace = join(home, "custom-workspace");
    const configFile = join(configDir, "config.json");

    try {
      mkdirSync(configDir, { recursive: true });
      mkdirSync(workspace, { recursive: true });
      writeFileSync(configFile, JSON.stringify({ jarvis_path: workspace }));

      expect(loadConfig({ configFile, home }).jarvis_path).toBe(workspace);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("ensureWorkspaceDirectory", () => {
  test("creates a missing directory", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "jarvis-test-ensure-dir-"));
    const targetDir = join(tempDir, "subdir", "nested");
    const mockMkdirCalls: Array<{ dir: string; options?: any }> = [];
    const mockMkdir = (dir: string, options?: any) => {
      mockMkdirCalls.push({ dir, options });
    };
    
    ensureWorkspaceDirectory(targetDir, mockMkdir);
    
    expect(mockMkdirCalls).toHaveLength(1);
    expect(mockMkdirCalls[0].dir).toBe(targetDir);
    expect(mockMkdirCalls[0].options).toEqual({ recursive: true });
    
    // Clean up
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("leaves an existing directory intact", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "jarvis-test-existing-dir-"));
    const mockMkdirCalls: Array<{ dir: string; options?: any }> = [];
    const mockMkdir = (dir: string, options?: any) => {
      mockMkdirCalls.push({ dir, options });
    };
    
    ensureWorkspaceDirectory(tempDir, mockMkdir);
    
    expect(mockMkdirCalls).toHaveLength(0);
    
    // Clean up
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("does not use the real homedir when a temp directory is provided", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "jarvis-test-homedir-"));
    const targetDir = join(tempDir, "workspace");
    const mockMkdirCalls: Array<{ dir: string; options?: any }> = [];
    const mockMkdir = (dir: string, options?: any) => {
      mockMkdirCalls.push({ dir, options });
    };
    
    ensureWorkspaceDirectory(targetDir, mockMkdir);
    
    expect(mockMkdirCalls).toHaveLength(1);
    expect(mockMkdirCalls[0].dir).toBe(targetDir);
    expect(mockMkdirCalls[0].options).toEqual({ recursive: true });
    
    // Clean up
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("a directory that cannot be created is reported, not thrown, so boot continues", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "jarvis-test-mkdir-fail-"));
    const targetDir = join(tempDir, "unreachable");
    const refuse = () => {
      throw new Error("EACCES: permission denied");
    };

    expect(ensureWorkspaceDirectory(targetDir, refuse)).toBe(false);
    expect(ensureWorkspaceDirectory(tempDir, refuse)).toBe(true);

    rmSync(tempDir, { recursive: true, force: true });
  });

  test("fails if the helper is removed", () => {
    // This test simulates the scenario where ensureWorkspaceDirectory is removed
    // by checking that the imported function exists
    expect(typeof ensureWorkspaceDirectory).toBe("function");
  });
});
