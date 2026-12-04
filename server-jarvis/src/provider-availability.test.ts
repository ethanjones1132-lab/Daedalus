import { describe, expect, test } from "bun:test";
import { defaultConfig } from "./config";
import {
  cloudHelpersAllowed,
  configuredInferenceFacts,
  isCloudProvider,
  isProviderAvailable,
  routableOrchestratorAgents,
  runtimeFactsSystemMessage,
} from "./provider-availability";

describe("provider availability", () => {
  test("does not route an OpenRouter session through an unconfigured OpenCode provider", () => {
    const cfg = defaultConfig();
    cfg.active_backend = "openrouter";
    cfg.openrouter.api_key = "openrouter-key";
    cfg.opencode_go.api_key = "";

    expect(isProviderAvailable(cfg, "openrouter")).toBe(true);
    expect(isProviderAvailable(cfg, "opencode_go")).toBe(false);
  });

  test("states the configured runtime identity without inventing a model provider", () => {
    const cfg = defaultConfig();
    cfg.active_backend = "openrouter";
    cfg.openrouter.model = "openrouter/free";

    expect(configuredInferenceFacts(cfg)).toEqual({
      backend: "openrouter",
      selectedModel: "openrouter/free",
    });
  });

  test("explains that explicit remember requests are handled after inference without claiming their outcome", () => {
    const context = runtimeFactsSystemMessage(defaultConfig());

    expect(context).toContain("the app handles requests to remember facts after inference");
    expect(context).toContain("reports its own capture result");
    expect(context).toContain("Do not claim that a fact was saved or refused");
    expect(context).toContain("Do not say you cannot remember facts");
  });

  // 2026-07-31: a pool-selected "ollama" agent (e.g. a local reviewer lane)
  // resolves its own reachability per-request via resolveOllamaChatTarget
  // (with graceful fallback), the same way remote providers resolve via a
  // credential check. Gating availability on the unrelated `active_backend`
  // toggle meant a local agent pinned to a stage could never be selected
  // while the backend-wide default was openrouter (the live incident:
  // local-qwythos-reviewer never resolved even after the tier fix and the
  // dispatch-wiring fix landed, because routableOrchestratorAgents dropped
  // it before either fix's code ever ran).
  test("ollama is available regardless of the backend-wide active_backend setting", () => {
    const cfg = defaultConfig();
    cfg.active_backend = "openrouter";

    expect(isProviderAvailable(cfg, "ollama")).toBe(true);
  });

  test("routableOrchestratorAgents keeps an enabled ollama pool agent even when active_backend is openrouter", () => {
    const cfg = defaultConfig();
    cfg.active_backend = "openrouter";
    cfg.openrouter.api_key = "openrouter-key";
    cfg.orchestrator.agents = [
      {
        id: "local-ollama-reviewer",
        provider: "ollama",
        model_id: "some-local-model:latest",
        capabilities: { code: 0.65, reasoning: 0.7, speed: 0.9, cost: 1, json_reliability: 0.75 },
        default_for: ["reviewer"],
        enabled: true,
      },
    ];

    const routable = routableOrchestratorAgents(cfg);
    expect(routable.map((agent) => agent.id)).toContain("local-ollama-reviewer");
  });

  test("routableOrchestratorAgents still drops claude_cli pool agents (unrelated to this fix, not wired for stage dispatch)", () => {
    const cfg = defaultConfig();
    cfg.active_backend = "openrouter";
    cfg.orchestrator.agents = [
      {
        id: "claude-cli-agent",
        provider: "claude_cli",
        model_id: "some-model",
        capabilities: { code: 0.65, reasoning: 0.7, speed: 0.9, cost: 1, json_reliability: 0.75 },
        default_for: [],
        enabled: true,
      },
    ];

    expect(routableOrchestratorAgents(cfg)).toEqual([]);
  });

  // 2026-11-07 local boundary (audit 2026-10-29 finding 1): with llama.cpp
  // selected, normalizeConfig silently filled the OpenCode Zen/Go keys from
  // OPENCODE_API_KEY, the pool then preferred free Zen models, and the turn
  // left the machine while the UI named the local model.
  describe("local boundary", () => {
    const cloudKeys = (cfg: ReturnType<typeof defaultConfig>) => {
      cfg.openrouter.api_key = "openrouter-key-1234";
      cfg.opencode_zen.api_key = "zen-key-12345678";
      cfg.opencode_go.api_key = "go-key-123456789";
    };

    test("a local backend allows no cloud helpers by default", () => {
      for (const backend of ["llama_cpp", "ollama"] as const) {
        const cfg = defaultConfig();
        cfg.active_backend = backend;
        expect(cfg.orchestrator.allow_cloud_helpers).toBe(false);
        expect(cloudHelpersAllowed(cfg)).toBe(false);
      }
    });

    test("a cloud backend, or the explicit setting, allows cloud helpers", () => {
      const openrouter = defaultConfig();
      openrouter.active_backend = "openrouter";
      expect(cloudHelpersAllowed(openrouter)).toBe(true);
      const cli = defaultConfig();
      cli.active_backend = "claude_cli";
      expect(cloudHelpersAllowed(cli)).toBe(true);
      const optedIn = defaultConfig();
      optedIn.active_backend = "llama_cpp";
      optedIn.orchestrator.allow_cloud_helpers = true;
      expect(cloudHelpersAllowed(optedIn)).toBe(true);
    });

    test("with keys present, a local backend still routes only local and self-hosted pool agents", () => {
      const cfg = defaultConfig();
      cfg.active_backend = "llama_cpp";
      cloudKeys(cfg);
      cfg.orchestrator.agents = [
        ...cfg.orchestrator.agents,
        { id: "local-reviewer", provider: "ollama", model_id: "qwen3.5-9b:latest", enabled: true,
          capabilities: { code: 0.5, reasoning: 0.5, speed: 0.5, cost: 1, json_reliability: 0.5 }, default_for: [] } as any,
      ];
      const routable = routableOrchestratorAgents(cfg, {});
      expect(routable.length).toBeGreaterThan(0);
      expect(routable.every((agent) => !isCloudProvider(agent.provider))).toBe(true);
      expect(routable.some((agent) => agent.id === "local-reviewer")).toBe(true);
    });

    test("opting in restores the cloud pool, so the boundary is the only thing removing it", () => {
      const cfg = defaultConfig();
      cfg.active_backend = "llama_cpp";
      cloudKeys(cfg);
      cfg.orchestrator.allow_cloud_helpers = true;
      expect(routableOrchestratorAgents(cfg, {}).some((agent) => isCloudProvider(agent.provider))).toBe(true);
    });

    test("vLLM, Ollama and llama.cpp are not cloud providers", () => {
      for (const provider of ["vllm", "ollama", "llama_cpp"]) expect(isCloudProvider(provider)).toBe(false);
      for (const provider of ["openrouter", "opencode_zen", "opencode_go", "claude_cli"]) expect(isCloudProvider(provider)).toBe(true);
    });
  });
});
