import { describe, expect, it } from 'vitest';
import {
  deriveSystemTelemetryView,
  initialSystemTelemetryState,
  parseHealthData,
  parseInferenceMetrics,
  projectServiceRequirements,
  reduceSystemTelemetryState,
  STARTUP_GRACE_MS,
  summarizeVerdict,
  type HealthData,
  type InferenceMetrics,
} from './system-telemetry-state';
// The banner's own cold-start window. Imported so the two thresholds cannot
// drift: the footer and the banner must agree about the same observation.
import { STARTUP_GRACE_MS as BANNER_STARTUP_GRACE_MS } from '../features/system/health-derivation';

const health: HealthData = {
  ollama: { running: true, model: 'test-model', url: 'http://127.0.0.1:11434' },
  bun_server: { running: true, url: 'http://127.0.0.1:19877' },
  bridge: { running: true, port: 19876 },
  claude_proxy: { running: true, port: 19878 },
  disk: { total: '100G', used: '40G', available: '60G', use_percent: '40%' },
  memory: { total_mb: 1000, available_mb: 580, used_mb: 420, used_percent: 42 },
  supervisor: { bun_give_up: false, proxy_give_up: false, ollama_give_up: false },
  timestamp: '2026-09-24T00:00:00Z',
};

const inference: InferenceMetrics = {
  window_size: 0,
  backends: [],
  generated_at: 1,
  recent_attempts: [],
  conductor_cache: null,
};

describe('system telemetry observation state', () => {
  it('distinguishes unknown, pending, unavailable, and successful empty resources', () => {
    const initial = initialSystemTelemetryState();
    expect(initial.health.status).toBe('unknown');
    expect(initial.inference.status).toBe('unknown');

    const pending = reduceSystemTelemetryState(initial, { type: 'pending', requestId: 1 });
    expect(pending.health.status).toBe('pending');
    expect(pending.inference.status).toBe('pending');

    const unavailable = reduceSystemTelemetryState(pending, { type: 'health-failure', requestId: 1 });
    expect(unavailable.health.status).toBe('unavailable');
    expect(unavailable.inference.status).toBe('pending');

    const retried = reduceSystemTelemetryState(unavailable, { type: 'pending', requestId: 2 });
    expect(retried.health.status).toBe('pending');
    expect(reduceSystemTelemetryState(retried, { type: 'health-success', requestId: 2, snapshot: health }).health.data).toEqual(health);
    expect(reduceSystemTelemetryState(retried, { type: 'inference-success', requestId: 2, snapshot: inference }).inference.status).toBe('ready');
  });

  it('retains a valid snapshot as stale through pending and failed refreshes', () => {
    const loaded = reduceSystemTelemetryState(
      reduceSystemTelemetryState(initialSystemTelemetryState(), { type: 'pending', requestId: 1 }),
      { type: 'health-success', requestId: 1, snapshot: health },
    );
    const pending = reduceSystemTelemetryState(loaded, { type: 'pending', requestId: 2 });
    expect(pending.health.status).toBe('pending');
    expect(pending.health.data).toEqual(health);
    const failed = reduceSystemTelemetryState(pending, { type: 'health-failure', requestId: 2 });
    expect(failed.health.status).toBe('stale');
    expect(failed.health.data).toEqual(health);
    expect(deriveSystemTelemetryView(failed, 'ollama').overall).toBe('stale');
  });

  it('ignores superseded resource completions without ending the latest request', () => {
    const latest = reduceSystemTelemetryState(initialSystemTelemetryState(), { type: 'pending', requestId: 2 });
    expect(reduceSystemTelemetryState(latest, { type: 'health-success', requestId: 1, snapshot: health })).toBe(latest);
    expect(reduceSystemTelemetryState(latest, { type: 'inference-failure', requestId: 1 })).toBe(latest);
    expect(reduceSystemTelemetryState(latest, { type: 'health-failure', requestId: 1 })).toBe(latest);
  });

  it('keeps resource-specific retry lifetimes independent', () => {
    const loaded = reduceSystemTelemetryState(
      reduceSystemTelemetryState(initialSystemTelemetryState(), { type: 'pending', requestId: 1 }),
      { type: 'health-success', requestId: 1, snapshot: health },
    );
    const bothReady = reduceSystemTelemetryState(loaded, { type: 'inference-success', requestId: 1, snapshot: inference });
    const inferenceFailed = reduceSystemTelemetryState(bothReady, { type: 'inference-failure', requestId: 2 });
    const healthRetrying = reduceSystemTelemetryState(inferenceFailed, { type: 'health-pending', requestId: 2 });
    expect(healthRetrying.health.status).toBe('pending');
    expect(healthRetrying.inference.status).toBe('stale');
    expect(healthRetrying.inference.error).toBe(true);
    expect(reduceSystemTelemetryState(healthRetrying, { type: 'health-success', requestId: 2, snapshot: health }).inference.status).toBe('stale');
  });

  it('rejects partial health and inference payloads instead of treating them as empty observations', () => {
    expect(parseHealthData({ ...health, bun_server: undefined })).toBeNull();
    expect(parseHealthData({ ...health, memory: { used_percent: '42%' } })).toBeNull();
    expect(parseInferenceMetrics({ ...inference, backends: [{ backend: 'ollama' }] })).toBeNull();
    expect(parseInferenceMetrics({ ...inference, recent_attempts: null })).toBeNull();
    expect(parseHealthData(health)).toEqual(health);
    expect(parseInferenceMetrics(inference)).toEqual(inference);
  });

  it('counts direct request attempts without borrowing the legacy error rate', () => {
    const directAttempts: InferenceMetrics = {
      ...inference,
      recent_attempts: [{
        ts: 123,
        stage: 'selector',
        provider: 'llama_cpp',
        model: 'qwen-local',
        outcome: 'success',
        latency_ms: 456,
        fallback_attempt: 0,
      }],
    };
    const directView = deriveSystemTelemetryView(
      reduceSystemTelemetryState(loaded(health), { type: 'inference-success', requestId: 2, snapshot: directAttempts }),
      'ollama',
    );
    expect(directView.inference).toMatchObject({
      hasAttempts: true,
      hasLegacyWindow: false,
      recentAttemptCount: 1,
      errorRate: null,
    });

    const legacyView = deriveSystemTelemetryView(
      reduceSystemTelemetryState(loaded(health), {
        type: 'inference-success',
        requestId: 2,
        snapshot: {
          ...directAttempts,
          window_size: 2,
          backends: [{
            backend: 'ollama', requests: 2, errors: 1, error_rate: 0.5,
            p50_ms: 10, p95_ms: 20, total_tokens_in: 10, total_tokens_out: 10,
          }],
        },
      }),
      'ollama',
    );
    expect(legacyView.inference).toMatchObject({
      hasAttempts: true,
      hasLegacyWindow: true,
      recentAttemptCount: 1,
      errorRate: 0.5,
    });
  });

  it('derives healthy, degraded, stopped, and optional unavailable states from valid observations', () => {
    const healthy = reduceSystemTelemetryState(
      reduceSystemTelemetryState(initialSystemTelemetryState(), { type: 'pending', requestId: 1 }),
      { type: 'health-success', requestId: 1, snapshot: health },
    );
    const withInference = reduceSystemTelemetryState(healthy, { type: 'inference-success', requestId: 1, snapshot: inference });
    expect(deriveSystemTelemetryView(withInference, 'ollama').overall).toBe('healthy');

    const degradedHealth = {
      ...health,
      ollama: { ...health.ollama, running: false },
      memory: { ...health.memory, used_percent: 85 },
      supervisor: { bun_give_up: false, proxy_give_up: true, ollama_give_up: false },
    };
    const degraded = reduceSystemTelemetryState(
      reduceSystemTelemetryState(initialSystemTelemetryState(), { type: 'pending', requestId: 3 }),
      { type: 'health-success', requestId: 3, snapshot: degradedHealth },
    );
    expect(deriveSystemTelemetryView(degraded, 'ollama').overall).toBe('degraded');

    const stopped = reduceSystemTelemetryState(
      reduceSystemTelemetryState(initialSystemTelemetryState(), { type: 'pending', requestId: 4 }),
      { type: 'health-success', requestId: 4, snapshot: { ...health, bun_server: { ...health.bun_server, running: false } } },
    );
    expect(deriveSystemTelemetryView(stopped, 'ollama').overall).toBe('stopped');

    const optionalUnavailable = reduceSystemTelemetryState(healthy, { type: 'inference-failure', requestId: 2 });
    expect(deriveSystemTelemetryView(optionalUnavailable, 'ollama').overall).toBe('degraded');
    expect(deriveSystemTelemetryView(optionalUnavailable, 'ollama').inference.status).toBe('unavailable');
  });

  it('degrades — never stops — when an enabled bridge is down, and never blames a disabled bridge', () => {
    const bridgeDown = { ...health, bridge: { ...health.bridge, running: false } };
    const enabledView = deriveSystemTelemetryView(readyWith(bridgeDown), 'openrouter');
    expect(enabledView.overall).toBe('degraded');
    expect(enabledView.overallReasons).toContain('bridge_down');

    // The operator turned the bridge off: the same observation is not a fault.
    const disabledView = deriveSystemTelemetryView(readyWith(bridgeDown), 'openrouter', false);
    expect(disabledView.overall).toBe('healthy');
    expect(disabledView.overallReasons).not.toContain('bridge_down');
    expect(disabledView.health.requirements.bridge).toBe('disabled');
  });

  it('still reports a stopped verdict only through the Bun server', () => {
    const bunDown = { ...health, bun_server: { ...health.bun_server, running: false } };
    expect(deriveSystemTelemetryView(readyWith(bunDown), 'openrouter', false).overall).toBe('stopped');
  });

  it('never reads an unmeasured resource as high use, even in a stopped verdict', () => {
    // Native's zeroed memory record and '?' disk record: no measurements, no
    // pressure reasons. A stopped verdict names only its real fault.
    const sentinelHealth = {
      ...health,
      bun_server: { ...health.bun_server, running: false },
      memory: { total_mb: 0, available_mb: 0, used_mb: 0, used_percent: 0 },
      disk: { total: '?', used: '?', available: '?', use_percent: '?' },
    };
    const view = deriveSystemTelemetryView(readyWith(sentinelHealth), 'openrouter');
    expect(view.overall).toBe('stopped');
    expect(view.overallReasons).toEqual(['bun_down']);
    expect(view.health.memoryPercent).toBeNull();
    expect(view.health.diskPercent).toBeNull();
    expect(summarizeVerdict(view)).not.toContain('high');
  });

  it('keeps pressure reasons reserved for measured readings', () => {
    const pressured = deriveSystemTelemetryView(
      readyWith({ ...health, memory: { ...health.memory, used_percent: 95 }, disk: { ...health.disk, use_percent: '99%' } }),
      'openrouter',
    );
    expect(pressured.overall).toBe('degraded');
    expect(pressured.overallReasons).toEqual(expect.arrayContaining(['memory_pressure', 'disk_pressure']));
  });
});

const loaded = (snapshot: HealthData) => reduceSystemTelemetryState(
  reduceSystemTelemetryState(initialSystemTelemetryState(), { type: 'pending', requestId: 1 }),
  { type: 'health-success', requestId: 1, snapshot },
);

const readyWith = (snapshot: HealthData) => reduceSystemTelemetryState(
  loaded(snapshot),
  { type: 'inference-success', requestId: 1, snapshot: inference },
);

const healthyReady = () => readyWith(health);

// A stock OpenRouter install: Bun server and bridge up, Ollama and the
// claude_cli_proxy both not running, nothing over budget.
const stockReadyHealth: HealthData = {
  ...health,
  ollama: { ...health.ollama, running: false, model: null },
  claude_proxy: { ...health.claude_proxy, running: false },
};

const stockReady = () => readyWith(stockReadyHealth);

describe('cold-start grace', () => {
  const bunDown = () => readyWith({ ...health, bun_server: { ...health.bun_server, running: false } });

  it('keeps the footer and banner grace windows identical', () => {
    expect(STARTUP_GRACE_MS).toBe(BANNER_STARTUP_GRACE_MS);
  });

  it.each([0, STARTUP_GRACE_MS - 1])(
    'reads a not-yet-running Bun server as starting %ims after mount',
    (elapsed) => {
      const view = deriveSystemTelemetryView(bunDown(), 'openrouter', false, elapsed);
      expect(view.overall).toBe('starting');
      // The cold-start absence is already said as "starting", so it is not
      // repeated as a fault reason.
      expect(view.overallReasons).not.toContain('bun_down');
      expect(summarizeVerdict(view)).toBe('Starting');
    },
  );

  it.each([STARTUP_GRACE_MS, STARTUP_GRACE_MS + 1])(
    'reads the same absence as stopped %ims after mount',
    (elapsed) => {
      const view = deriveSystemTelemetryView(bunDown(), 'openrouter', false, elapsed);
      expect(view.overall).toBe('stopped');
      expect(view.overallReasons).toEqual(['bun_down']);
      expect(summarizeVerdict(view)).toBe('Stopped: Bun server is not running.');
    },
  );

  it('keeps auto-restart give-up a stopped fault even inside the grace', () => {
    const giveUp = readyWith({
      ...health,
      bun_server: { ...health.bun_server, running: false },
      supervisor: { bun_give_up: true, proxy_give_up: false, ollama_give_up: false },
    });
    const view = deriveSystemTelemetryView(giveUp, 'openrouter', false, 0);
    expect(view.overall).toBe('stopped');
    expect(view.overallReasons).toContain('bun_give_up');
  });

  it('defaults to the grace boundary, so a caller that omits elapsed time still reads stopped', () => {
    expect(deriveSystemTelemetryView(bunDown(), 'openrouter', false).overall).toBe('stopped');
  });

  it('keeps a stale or absent read honest inside the grace', () => {
    // A stale read is not a cold-start observation: the surface says stale and
    // still names what the last read saw, rather than claiming "starting".
    const stale = deriveSystemTelemetryView(
      reduceSystemTelemetryState(bunDown(), { type: 'health-pending', requestId: 2 }),
      'openrouter',
      false,
      0,
    );
    expect(stale.overall).toBe('stale');
    expect(stale.overallReasons).toContain('bun_down');

    // No health read at all is still pending: the grace never invents a
    // "starting" claim from an observation that has not happened.
    expect(deriveSystemTelemetryView(initialSystemTelemetryState(), 'openrouter', false, 0).overall).toBe('pending');
  });
});

describe('inference-backend service requirements', () => {
  it('binds the backend-dependent services to the confirmed active inference backend', () => {
    expect(projectServiceRequirements('ollama')).toEqual({
      backend: 'ollama',
      requirements: { bun: 'required', bridge: 'required', ollama: 'required', proxy: 'not_required' },
    });
    expect(projectServiceRequirements('openrouter')).toEqual({
      backend: 'openrouter',
      requirements: { bun: 'required', bridge: 'required', ollama: 'not_required', proxy: 'not_required' },
    });
    expect(projectServiceRequirements('claude_cli')).toEqual({
      backend: 'claude_cli',
      requirements: { bun: 'required', bridge: 'required', ollama: 'not_required', proxy: 'required' },
    });
  });

  it('binds the bridge requirement to the Enable Bridge setting, never to the backend', () => {
    for (const backendValue of ['ollama', 'openrouter', 'llama_cpp', 'claude_cli', null]) {
      expect(projectServiceRequirements(backendValue, false).requirements.bridge).toBe('disabled');
      expect(projectServiceRequirements(backendValue, true).requirements.bridge).toBe('required');
      // An older surface that omits the flag reads as enabled.
      expect(projectServiceRequirements(backendValue, undefined).requirements.bridge).toBe('required');
    }
  });

  it('fails an unknown, absent, or unrecognised active backend to unknown rather than to a required set', () => {
    const unknown = { backend: 'unknown', requirements: { bun: 'required', bridge: 'required', ollama: 'unknown', proxy: 'unknown' } };
    for (const value of [null, undefined, '', '   ', 'gemini', 'claude-cli', 42, {}, ['ollama'], true]) {
      expect(projectServiceRequirements(value)).toEqual(unknown);
    }
  });

  it('normalises surrounding case and whitespace from the persisted backend id', () => {
    expect(projectServiceRequirements(' OpenRouter ')).toEqual(projectServiceRequirements('openrouter'));
    expect(projectServiceRequirements('CLAUDE_CLI')).toEqual(projectServiceRequirements('claude_cli'));
  });
});

describe('required-set aware system telemetry', () => {
  it('reads a service the active backend does not need as not required instead of degraded', () => {
    const view = deriveSystemTelemetryView(stockReady(), 'openrouter');
    expect(view.health.backend).toBe('openrouter');
    expect(view.health.requirements.ollama).toBe('not_required');
    expect(view.health.requirements.proxy).toBe('not_required');
    // The measurement is still reported — only the degradation is withdrawn.
    expect(view.health.services.ollama).toBe('down');
    expect(view.health.services.proxy).toBe('down');
    expect(view.overall).toBe('healthy');
    expect(view.overallReasons).toEqual([]);
  });

  it('still names a required service that is actually down and still degrades', () => {
    const claudeCli = deriveSystemTelemetryView(stockReady(), 'claude_cli');
    expect(claudeCli.health.requirements.proxy).toBe('required');
    expect(claudeCli.health.services.proxy).toBe('down');
    expect(claudeCli.overall).toBe('degraded');
    expect(claudeCli.overallReasons).toEqual(['proxy_down']);

    const ollamaBackend = deriveSystemTelemetryView(stockReady(), 'ollama');
    expect(ollamaBackend.health.requirements.ollama).toBe('required');
    expect(ollamaBackend.health.services.ollama).toBe('down');
    expect(ollamaBackend.overall).toBe('degraded');
    expect(ollamaBackend.overallReasons).toEqual(['ollama_down']);
  });

  it('never reads healthy while the active inference backend is unconfirmed', () => {
    for (const value of [null, undefined, 'gemini']) {
      const view = deriveSystemTelemetryView(stockReady(), value);
      expect(view.health.backend).toBe('unknown');
      expect(view.health.backendUnconfirmed).toBe(true);
      expect(view.health.requirements.ollama).toBe('unknown');
      expect(view.health.requirements.proxy).toBe('unknown');
      expect(view.overall).toBe('degraded');
      expect(view.overallReasons).toEqual(['backend_unconfirmed']);
    }
    const pending = deriveSystemTelemetryView(initialSystemTelemetryState(), null);
    expect(pending.health.backendUnconfirmed).toBe(true);
    expect(pending.overall).toBe('pending');
  });

  it('reaches confirmed healthy only when every required service is confirmed up', () => {
    const allUp = deriveSystemTelemetryView(healthyReady(), 'ollama');
    expect(allUp.overall).toBe('healthy');
    expect(allUp.health.backendUnconfirmed).toBe(false);
    expect(allUp.overallReasons).toEqual([]);

    // One observation, two confirmed backends: the very same snapshot is healthy
    // for the backend that does not need Ollama and degraded for the one that does.
    const stock = stockReady();
    const underOpenRouter = deriveSystemTelemetryView(stock, 'openrouter');
    const underOllama = deriveSystemTelemetryView(stock, 'ollama');
    expect(underOpenRouter.health.services.ollama).toBe(underOllama.health.services.ollama);
    expect(underOpenRouter.overall).toBe('healthy');
    expect(underOllama.overall).toBe('degraded');
  });

  it('keeps the always-required Bun server authoritative and the bridge factored but not stopping', () => {
    const openRouter = deriveSystemTelemetryView(stockReady(), 'openrouter');
    expect(openRouter.health.requirements.bun).toBe('required');
    expect(openRouter.health.requirements.bridge).toBe('required');

    const stopped = deriveSystemTelemetryView(
      readyWith({ ...stockReadyHealth, bun_server: { ...health.bun_server, running: false } }),
      'openrouter',
    );
    expect(stopped.overall).toBe('stopped');
    expect(stopped.overallReasons).toEqual(['bun_down']);

    // The bridge carries external Agent ingress, never a Session turn, so its
    // absence degrades the verdict and names itself instead of claiming that
    // the transport is stopped.
    const bridgeDown = deriveSystemTelemetryView(
      readyWith({ ...stockReadyHealth, bridge: { ...health.bridge, running: false } }),
      'openrouter',
    );
    expect(bridgeDown.overall).toBe('degraded');
    expect(bridgeDown.overallReasons).toEqual(['bridge_down']);
    // But the operator's own Enable Bridge off switch removes it even as a
    // reason: a disabled bridge is a settings state, not an observation fault.
    const bridgeDisabled = deriveSystemTelemetryView(
      readyWith({ ...stockReadyHealth, bridge: { ...health.bridge, running: false, enabled: false } }),
      'openrouter',
      false,
    );
    expect(bridgeDisabled.overall).toBe('healthy');
    expect(bridgeDisabled.overallReasons).toEqual([]);

    const givenUp = deriveSystemTelemetryView(
      readyWith({ ...stockReadyHealth, supervisor: { bun_give_up: false, proxy_give_up: true, ollama_give_up: true } }),
      'openrouter',
    );
    // A give-up hint still surfaces even for a service this backend does not need.
    expect(givenUp.overall).toBe('degraded');
    expect(givenUp.overallReasons).toEqual(expect.arrayContaining(['proxy_give_up', 'ollama_give_up']));
  });

  it('orders required-set reasons ahead of resource reasons and never repeats one', () => {
    const busy = deriveSystemTelemetryView(
      readyWith({
        ...health,
        ollama: { ...health.ollama, running: false },
        memory: { ...health.memory, used_percent: 91 },
        disk: { ...health.disk, use_percent: '95%' },
      }),
      'ollama',
    );
    expect(busy.overall).toBe('degraded');
    expect(busy.overallReasons).toEqual([
      'ollama_down',
      'memory_pressure',
      'disk_pressure',
    ]);
    expect(new Set(busy.overallReasons).size).toBe(busy.overallReasons.length);

    const inferenceOnly = deriveSystemTelemetryView(
      reduceSystemTelemetryState(stockReady(), { type: 'inference-failure', requestId: 2 }),
      'openrouter',
    );
    expect(inferenceOnly.overall).toBe('degraded');
    expect(inferenceOnly.overallReasons).toEqual(['inference_unavailable']);
  });
});

describe('verdict summary', () => {
  it('confirms the required set and names what the backend does not need', () => {
    expect(summarizeVerdict(deriveSystemTelemetryView(stockReady(), 'openrouter'))).toBe(
      'All services required by the active inference backend (openrouter) are running. Not required by this backend: Ollama and claude_cli_proxy.',
    );
    expect(summarizeVerdict(deriveSystemTelemetryView(healthyReady(), 'ollama'))).toBe(
      'All services required by the active inference backend (ollama) are running. Not required by this backend: claude_cli_proxy.',
    );
    expect(summarizeVerdict(deriveSystemTelemetryView(healthyReady(), 'claude_cli'))).toBe(
      'All services required by the active inference backend (claude_cli) are running. Not required by this backend: Ollama.',
    );
  });

  it('names the required service that is down behind a degraded verdict', () => {
    expect(summarizeVerdict(deriveSystemTelemetryView(stockReady(), 'claude_cli'))).toBe(
      'Degraded: claude_cli_proxy is not running.',
    );
    expect(summarizeVerdict(deriveSystemTelemetryView(stockReady(), 'ollama'))).toBe(
      'Degraded: Ollama is not running.',
    );
  });

  it('states an unconfirmed required set instead of implying a service is at fault', () => {
    expect(summarizeVerdict(deriveSystemTelemetryView(stockReady(), null))).toBe(
      'Degraded: the active inference backend is not confirmed.',
    );
  });

  it('falls back to the bare verdict label when no reason is attributable', () => {
    const pending = deriveSystemTelemetryView(initialSystemTelemetryState(), 'ollama');
    expect(summarizeVerdict(pending)).toBe('Checking system telemetry');
    const stale = deriveSystemTelemetryView(
      reduceSystemTelemetryState(healthyReady(), { type: 'health-pending', requestId: 9 }),
      'ollama',
    );
    expect(stale.overall).toBe('stale');
    expect(stale.overallReasons).toEqual([]);
    expect(summarizeVerdict(stale)).toBe('System health may be stale');
  });

  it('never reports an in-flight inference read as an unavailable one', () => {
    const inflight = deriveSystemTelemetryView(healthyReady(), 'ollama');
    expect(inflight.overall).toBe('healthy');
    const pendingInference = deriveSystemTelemetryView(
      reduceSystemTelemetryState(loaded(health), { type: 'pending', requestId: 3 }),
      'ollama',
    );
    expect(pendingInference.overallReasons).toEqual([]);
    // The verdict itself, not only the reason list: a request that has not come
    // back is a reading in progress, not a confirmed fault. `{ type: 'pending' }`
    // re-pends both reads, so the retained health snapshot is outstanding too and
    // the verdict is the stale one — still not a fault.
    expect(pendingInference.overall).toBe('stale');
    expect(pendingInference.overall).not.toBe('degraded');
    expect(summarizeVerdict(pendingInference)).toBe('System health may be stale');
  });
});

describe('an inference read that has not come back', () => {
  // The two reads are issued together (`Promise.all([fetchHealth(),
  // fetchInference()])`), so the health read answering first is the ordinary
  // case, not a corner: the verdict is then a half-observation.
  const healthSettledInferenceOutstanding = reduceSystemTelemetryState(
    loaded(health),
    { type: 'inference-pending', requestId: 1 },
  );
  const refreshWithInferenceOutstanding = reduceSystemTelemetryState(
    healthyReady(),
    { type: 'inference-pending', requestId: 2 },
  );

  it('reads a settled system with an unanswered inference read as still checking', () => {
    for (const state of [healthSettledInferenceOutstanding, refreshWithInferenceOutstanding]) {
      const view = deriveSystemTelemetryView(state, 'ollama');
      expect(view.overall).not.toBe('degraded');
      expect(view.overall).toBe('pending');
      expect(view.overallReasons).toEqual([]);
      expect(view.inference.awaiting).toBe(true);
      expect(summarizeVerdict(view)).toBe('Checking system telemetry');
    }
    // The first of the two carries no inference data at all, so the reading it
    // has not received is the only thing missing from the verdict.
    expect(healthSettledInferenceOutstanding.inference.data).toBeNull();
    expect(refreshWithInferenceOutstanding.inference.data).not.toBeNull();
  });

  it('never waits on the inference read to name a fault the health read already confirmed', () => {
    const degraded = deriveSystemTelemetryView(
      reduceSystemTelemetryState(
        loaded({ ...health, ollama: { ...health.ollama, running: false }, memory: { ...health.memory, used_percent: 85 } }),
        { type: 'inference-pending', requestId: 1 },
      ),
      'ollama',
    );
    expect(degraded.overall).toBe('degraded');
    expect(degraded.overallReasons).toEqual(['ollama_down', 'memory_pressure']);
    expect(summarizeVerdict(degraded)).toBe('Degraded: Ollama is not running and memory use is high.');
    // Still honestly marked outstanding, without that becoming a reason of its own.
    expect(degraded.inference.awaiting).toBe(true);
    expect(degraded.overallReasons).not.toContain('inference_unavailable');
  });

  it('still reports a stopped system while the inference read is outstanding', () => {
    const stopped = deriveSystemTelemetryView(
      reduceSystemTelemetryState(
        loaded({ ...health, bun_server: { ...health.bun_server, running: false } }),
        { type: 'inference-pending', requestId: 1 },
      ),
      'ollama',
    );
    expect(stopped.overall).toBe('stopped');
    expect(stopped.overallReasons).toEqual(['bun_down']);
    expect(summarizeVerdict(stopped)).toBe('Stopped: Bun server is not running.');
  });

  it('still reports a stale system health while the inference read is outstanding', () => {
    const staling = reduceSystemTelemetryState(healthyReady(), { type: 'health-pending', requestId: 9 });
    const stillOutstanding = reduceSystemTelemetryState(staling, { type: 'inference-pending', requestId: 9 });
    const view = deriveSystemTelemetryView(stillOutstanding, 'ollama');
    expect(view.inference.awaiting).toBe(true);
    expect(view.overall).toBe('stale');
    expect(summarizeVerdict(view)).toBe('System health may be stale');
  });

  it('keeps a confirmed verdict a confirmed verdict: neither half is a permanent hedge', () => {
    const fault = deriveSystemTelemetryView(
      reduceSystemTelemetryState(healthyReady(), { type: 'inference-failure', requestId: 3 }),
      'ollama',
    );
    expect(fault.overall).toBe('degraded');
    expect(fault.overallReasons).toEqual(['inference_unavailable']);
    expect(fault.inference.awaiting).toBe(false);
    expect(summarizeVerdict(fault)).toBe('Degraded: inference telemetry is unavailable.');

    const healthy = deriveSystemTelemetryView(healthyReady(), 'ollama');
    expect(healthy.overall).toBe('healthy');
    expect(healthy.overallReasons).toEqual([]);
    expect(healthy.inference.awaiting).toBe(false);
    expect(summarizeVerdict(healthy)).toBe(
      'All services required by the active inference backend (ollama) are running. Not required by this backend: claude_cli_proxy.',
    );
  });
});

describe('memory reading sentinel in the shared verdict', () => {
  // Native reports a memory probe that could not run as a zeroed record rather
  // than the "?" string its disk probe uses, so `used_percent: 0` alongside
  // `total_mb: 0` means "not measured". The shared decoder read that zero as a
  // real 0%, which certified the system and printed an emerald chip.
  const unprobed: HealthData['memory'] = { total_mb: 0, available_mb: 0, used_mb: 0, used_percent: 0 };

  it('does not project a measurement for a record whose probe never reported', () => {
    const view = deriveSystemTelemetryView(readyWith({ ...health, memory: unprobed }), 'ollama');
    expect(view.health.memoryPercent).toBeNull();
    // Unknown is not pressure: the probe did not report, so there is no load
    // evidence and the verdict keeps it clean.
    expect(view.overall).toBe('healthy');
    expect(view.overallReasons).toEqual([]);
  });

  it('treats the unprobed sentinel the same way it treats an unreadable disk row', () => {
    const memory = deriveSystemTelemetryView(readyWith({ ...health, memory: unprobed }), 'ollama');
    const disk = deriveSystemTelemetryView(readyWith({ ...health, disk: { ...health.disk, use_percent: '?' } }), 'ollama');
    // Both conventions resolve to "no measurement, no pressure reason".
    expect(memory.overallReasons.filter((reason) => reason.endsWith('pressure'))).toEqual([]);
    expect(disk.overallReasons.filter((reason) => reason.endsWith('pressure'))).toEqual([]);
    // Disk keeps its own string convention; the two rows are one rule now.
    expect(disk.health.diskPercent).toBeNull();
  });

  it('keeps a real memory reading a real reading, including a genuine zero', () => {
    const measured = deriveSystemTelemetryView(readyWith({ ...health, memory: { ...health.memory, used_percent: 42 } }), 'ollama');
    expect(measured.health.memoryPercent).toBe(42);
    expect(measured.overallReasons).toEqual([]);

    const idle = deriveSystemTelemetryView(
      readyWith({ ...health, memory: { total_mb: 16384, available_mb: 16384, used_mb: 0, used_percent: 0 } }),
      'ollama',
    );
    expect(idle.health.memoryPercent).toBe(0);
    expect(idle.overallReasons).toEqual([]);
    expect(idle.overall).toBe('healthy');
  });

  it('claims no memory reading before the health read has come back', () => {
    const pending = deriveSystemTelemetryView(
      reduceSystemTelemetryState(initialSystemTelemetryState(), { type: 'pending', requestId: 1 }),
      'ollama',
    );
    expect(pending.health.memoryPercent).toBeNull();
    expect(pending.overall).toBe('pending');
  });
});
