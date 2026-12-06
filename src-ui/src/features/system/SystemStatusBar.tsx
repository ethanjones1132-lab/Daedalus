// ═══════════════════════════════════════════════════════════════
// ── SystemStatusBar — the instrument strip in the shell footer
// ═══════════════════════════════════════════════════════════════
//
// Compact mono chips separated by hairlines: verdict, BUN / BRG / OLL|GEM /
// PRX, MEM / DSK, INF, CND. Every chip carries a full-sentence aria-label so
// state never depends on colour. Takes no props: it reads the persisted
// `active_backend` itself (`jarvis_get_config`) so a service can be judged
// required or not, and polls visibility-aware (`usePolling`).

import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { RotateCw } from 'lucide-react';
import { Badge, cn, IconButton, Spinner, StatusDot, type Tone } from '../../design';
import { usePolling } from '../../hooks/usePolling';
import { bunGet } from '../../lib/bun-origin';
import {
  deriveSystemTelemetryView,
  initialSystemTelemetryState,
  reduceSystemTelemetryState,
  STARTUP_GRACE_MS,
  summarizeVerdict,
  REQUIREMENT_WORDS,
  SERVICE_NAMES,
  type HealthData,
  type ServiceRequirement,
  type ServiceState,
  type SystemTelemetryOverall,
  type TelemetryServiceKey,
} from '../../domain/system-telemetry-state';

const POLL_MS = 30_000;
// The only automatic retry in this surface: recovery of the initial
// direct-to-Bun read while the Bun server is still starting. 1 s, then 2 s,
// then every 4 s, and never across the mount-clock grace boundary.
const INFERENCE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

const CHIP_LABELS: Record<TelemetryServiceKey, string> = {
  bun: 'BUN',
  bridge: 'BRG',
  ollama: 'OLL',
  proxy: 'PRX',
};

const STATE_WORDS: Record<ServiceState, string> = {
  up: 'is up',
  down: 'is not running',
  unknown: 'state is unknown',
};

const REQUIREMENT_MARKS: Record<ServiceRequirement, string> = {
  required: '',
  not_required: ' · NR',
  disabled: ' · OFF',
  unknown: ' · REQ?',
};

const TONE_TEXT: Record<Tone, string> = {
  neutral: 'text-ink-2',
  muted: 'text-ink-4',
  accent: 'text-accent',
  ok: 'text-ok',
  info: 'text-info',
  warn: 'text-warn',
  error: 'text-err',
};

// Severity is unchanged from the legacy bar: the always-required Bun server and
// bridge read as errors, the backend-dependent pair as warnings. A service
// outside the active backend's required set is deliberately muted, so colour
// keeps meaning "this matters for the backend you are running".
const DOWN_TONE: Record<TelemetryServiceKey, Tone> = {
  bun: 'error',
  bridge: 'error',
  ollama: 'warn',
  proxy: 'warn',
};

function serviceLabel(label: string, state: ServiceState, stale: boolean, requirement: ServiceRequirement): string {
  // OFF: the operator turned the bridge off. It is not down and not a fault.
  const suffix = state === 'up' ? 'UP' : state === 'down' ? (requirement === 'disabled' ? 'OFF' : 'DOWN') : '?';
  return `${label} ${suffix}${stale ? ' (stale)' : ''}`;
}

function serviceAnnouncement(
  key: TelemetryServiceKey,
  state: ServiceState,
  stale: boolean,
  requirement: ServiceRequirement,
  backend: string,
): string {
  const name = key === 'ollama' && backend === 'llama_cpp' ? 'llama.cpp server' : SERVICE_NAMES[key];
  return `${name} ${STATE_WORDS[state]}${REQUIREMENT_WORDS[requirement]}.${stale ? ' This is a previously observed state.' : ''}`;
}

function percentLabel(label: string, value: number | null, stale: boolean): string {
  return `${label} ${value === null ? '—' : `${value}%`}${stale && value !== null ? ' (stale)' : ''}`;
}

function inferenceLabel(view: ReturnType<typeof deriveSystemTelemetryView>): string {
  const suffix = view.inference.stale ? ' (stale)' : '';
  if (!view.inference.hasData) {
    if (view.inference.status === 'pending' || view.inference.status === 'unknown') return 'INF …';
    if (view.inference.status === 'stale') return 'INF STALE';
    return 'INF UNAVAILABLE';
  }
  if (!view.inference.hasAttempts) return `INF EMPTY${suffix}`;
  if (!view.inference.hasLegacyWindow) return `INF ${view.inference.recentAttemptCount} CALLS${suffix}`;
  if (view.inference.errorRate !== null) return `ERR ${Math.round(view.inference.errorRate * 100)}%${suffix}`;
  return `INF OK${suffix}`;
}

/**
 * The initial direct-to-Bun read failed, and every condition that makes it the
 * ordinary cold start still holds: a fresh valid native health observation says
 * Bun is down, supervisor has not given up, no inference reading has ever been
 * observed, and the mount clock is strictly inside the same STARTUP_GRACE_MS
 * the banner uses. Anything else — Bun up, absent/stale/invalid health,
 * give-up, a previously observed reading, the boundary itself — revokes it.
 */
function initialInferenceFailureDuringStartup(
  view: ReturnType<typeof deriveSystemTelemetryView>,
  mountedForMs: number,
): boolean {
  return (
    mountedForMs < STARTUP_GRACE_MS &&
    view.health.status === 'ready' &&
    !view.health.stale &&
    !view.health.error &&
    view.health.services.bun === 'down' &&
    !view.health.bunGiveUp &&
    view.inference.error &&
    !view.inference.hasData &&
    !view.inference.stale
  );
}

/**
 * Present that failure as waiting rather than as an outage. A retry issued from
 * it is still the same unobserved startup, so its pending request keeps the
 * waiting copy: nothing is claimed until a valid inference response arrives.
 */
function inferenceWaitingForBunStart(
  view: ReturnType<typeof deriveSystemTelemetryView>,
  mountedForMs: number,
): boolean {
  return (
    initialInferenceFailureDuringStartup(view, mountedForMs) &&
    (view.inference.status === 'unavailable' || view.inference.status === 'pending')
  );
}

/**
 * Automatic recovery is allowed only for the settled initial failure — never
 * while a read is in flight — and only while the document is visible. One
 * attempt at a time; a hung request simply ends the chain, because nothing is
 * retried until that observation has come back.
 */
function inferenceRetryEligible(
  view: ReturnType<typeof deriveSystemTelemetryView>,
  mountedForMs: number,
  visible: boolean,
): boolean {
  return visible && view.inference.status === 'unavailable' && initialInferenceFailureDuringStartup(view, mountedForMs);
}

/** 1 s, 2 s, then 4 s for every later attempt. */
function inferenceRetryDelayMs(attempt: number): number {
  return INFERENCE_RETRY_DELAYS_MS[Math.min(attempt, INFERENCE_RETRY_DELAYS_MS.length - 1)];
}

function documentIsVisible(): boolean {
  return typeof document === 'undefined' || !document.hidden;
}

function percentTone(value: number | null): Tone {
  if (value === null) return 'warn';
  if (value >= 90) return 'error';
  if (value >= 80) return 'warn';
  return 'ok';
}

const OVERALL_LABEL: Record<SystemTelemetryOverall, string> = {
  pending: 'SYS PENDING',
  unavailable: 'SYS UNAVAILABLE',
  stale: 'SYS STALE',
  healthy: 'SYS HEALTHY',
  degraded: 'SYS DEGRADED',
  starting: 'SYS STARTING',
  stopped: 'SYS STOPPED',
};

const OVERALL_TONE: Record<SystemTelemetryOverall, Tone> = {
  pending: 'muted',
  unavailable: 'warn',
  stale: 'warn',
  healthy: 'ok',
  degraded: 'warn',
  starting: 'warn',
  stopped: 'error',
};

/** One chip: dot + mono text, with its full sentence as the accessible name. */
function Chip({ tone, label, name }: { tone: Tone; label: string; name?: string }) {
  return (
    <span aria-label={name} className={cn('inline-flex h-full shrink-0 items-center gap-1.5 px-2.5', TONE_TEXT[tone])}>
      <StatusDot tone={tone} className="size-[5px]" />
      {label}
    </span>
  );
}

export default function SystemStatusBar() {
  const [state, dispatch] = useReducer(reduceSystemTelemetryState, undefined, initialSystemTelemetryState);
  // The derivation needs to know how long this surface has been mounted: a Bun
  // server that has not come up yet is the cold start the banner above already
  // reads as "starting", not a fault. Same clock as HealthBanner — the mount
  // instant. The elapsed value is read on each render; the timers scheduled from
  // it are the single grace-boundary update below and the bounded cold-start
  // inference retry, both cleared on unmount. Neither is a second poll.
  const mountedAtRef = useRef(Date.now());
  const [activeBackend, setActiveBackend] = useState<string | null>(null);
  // Rendered once when the grace closes, so the initial failed inference read
  // returns to its unavailable alert at the boundary even if no poll lands then.
  const [, setGraceBoundaryTick] = useState(0);
  // The bridge requirement follows the operator's Enable Bridge setting. Only
  // an explicit false disables it; an unreadable config keeps the last value
  // rather than guessing.
  const [bridgeEnabled, setBridgeEnabled] = useState<boolean>(true);
  const healthRequestId = useRef(0);
  const inferenceRequestId = useRef(0);
  // Automatic recovery of the initial failed inference read. The attempt count
  // is per mount and deliberately survives failed responses and rerenders, so
  // the 1 s → 2 s → 4 s progression can never restart; at most one timer exists.
  const inferenceRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inferenceRetryAttempt = useRef(0);
  const [documentVisible, setDocumentVisible] = useState<boolean>(() => documentIsVisible());
  const verdictRef = useRef<HTMLSpanElement | null>(null);
  // A focused Retry disappears the moment its read recovers. Without this the
  // browser strands focus on the document body, so recovery is tracked and the
  // verdict region — which always survives — takes the focus instead. The flag
  // is held until the alert is actually gone and the region is mounted, so
  // focus never jumps away from a Retry that is still on screen.
  const focusAfterRetry = useRef(false);
  const healthError = state.health.error;
  const inferenceError = state.inference.error;

  useEffect(() => {
    if (!focusAfterRetry.current || healthError || inferenceError) return;
    const node = verdictRef.current;
    if (!node) return;
    focusAfterRetry.current = false;
    node.focus();
  });

  const fetchHealth = useCallback(async () => {
    const id = ++healthRequestId.current;
    dispatch({ type: 'health-pending', requestId: id });
    try {
      const snapshot = await invoke<HealthData>('get_system_health');
      dispatch({ type: 'health-success', requestId: id, snapshot });
      // The health payload carries the same Enable Bridge setting the config
      // does; use the payload already in hand rather than a second source.
      if (typeof snapshot.bridge?.enabled === 'boolean') setBridgeEnabled(snapshot.bridge.enabled);
    } catch {
      dispatch({ type: 'health-failure', requestId: id });
    }
  }, []);

  const fetchInference = useCallback(async () => {
    const id = ++inferenceRequestId.current;
    dispatch({ type: 'inference-pending', requestId: id });
    try {
      if (typeof globalThis.fetch !== 'function') throw new Error('Inference telemetry unavailable');
      const response = await bunGet('/health/inference');
      if (!response.ok) throw new Error('Inference telemetry unavailable');
      dispatch({ type: 'inference-success', requestId: id, snapshot: await response.json() });
    } catch {
      dispatch({ type: 'inference-failure', requestId: id });
    }
  }, []);

  const clearInferenceRetry = useCallback(() => {
    if (inferenceRetryTimer.current === null) return;
    clearTimeout(inferenceRetryTimer.current);
    inferenceRetryTimer.current = null;
  }, []);

  // Everything the scheduled callback needs is read from the latest committed
  // render, because it fires outside that render's closure.
  const latestObservation = useRef({ state, activeBackend, bridgeEnabled });
  latestObservation.current = { state, activeBackend, bridgeEnabled };

  // Re-check every condition at fire time. A newer read — manual refresh, the
  // visibility re-read, or the ordinary poll — carries a newer request identity
  // and is never duplicated; a stale identity means this observation is gone.
  const runScheduledInferenceRetry = useCallback((scheduledRequestId: number) => {
    inferenceRetryTimer.current = null;
    const current = latestObservation.current;
    // The dispatch-side ref is incremented synchronously by every reader, so it
    // catches a newer/manual read even before its state has committed.
    if (scheduledRequestId !== inferenceRequestId.current) return;
    if (scheduledRequestId !== current.state.inference.requestId) return;
    const mountedForMs = Date.now() - mountedAtRef.current;
    const currentView = deriveSystemTelemetryView(
      current.state,
      current.activeBackend,
      current.bridgeEnabled,
      mountedForMs,
    );
    if (!inferenceRetryEligible(currentView, mountedForMs, documentIsVisible())) return;
    inferenceRetryAttempt.current += 1;
    void fetchInference();
  }, [fetchInference]);

  // The persisted Inference backend decides which services are required. A
  // failed read keeps the last confirmed backend; it never invents one.
  const fetchBackend = useCallback(async () => {
    try {
      const config = await invoke<{ active_backend?: unknown } | null>('jarvis_get_config');
      const backend = config?.active_backend;
      setActiveBackend(typeof backend === 'string' ? backend : null);
    } catch {
      /* keep the last confirmed backend */
    }
  }, []);

  const fetchTelemetry = useCallback(async () => {
    await Promise.all([fetchHealth(), fetchInference(), fetchBackend()]);
  }, [fetchHealth, fetchInference, fetchBackend]);

  usePolling(fetchTelemetry, POLL_MS, [fetchTelemetry]);

  // The elapsed reading is taken on each render the existing poll already
  // causes; the grace boundary itself is the only extra update scheduled here.
  const elapsedMs = Date.now() - mountedAtRef.current;
  const view = deriveSystemTelemetryView(state, activeBackend, bridgeEnabled, elapsedMs);
  // Presenting the first inference failure as "waiting" must expire on its own:
  // schedule the one boundary render from this same mount clock and clear it on
  // unmount. No polling, no retry and no extra fetch is added here. A timer
  // that lands a hair early re-arms for the remainder rather than leaving the
  // startup copy up until the next poll.
  const graceOpen = elapsedMs < STARTUP_GRACE_MS;
  useEffect(() => {
    if (!graceOpen) return;
    let boundary: ReturnType<typeof setTimeout>;
    const updateAtBoundary = () => {
      const remaining = STARTUP_GRACE_MS - (Date.now() - mountedAtRef.current);
      if (remaining > 0) {
        boundary = setTimeout(updateAtBoundary, remaining);
        return;
      }
      setGraceBoundaryTick((tick) => tick + 1);
    };
    boundary = setTimeout(updateAtBoundary, Math.max(0, STARTUP_GRACE_MS - (Date.now() - mountedAtRef.current)));
    return () => clearTimeout(boundary);
  }, [graceOpen]);
  // Automatic retries pause while the document is hidden; the shared polling
  // hook already issues its own fresh read on becoming visible, so recovery
  // there is a new observation rather than a resumed retry chain.
  useEffect(() => {
    const updateVisibility = () => setDocumentVisible(documentIsVisible());
    document.addEventListener('visibilitychange', updateVisibility);
    return () => document.removeEventListener('visibilitychange', updateVisibility);
  }, []);

  // Bounded automatic recovery of the initial failed inference observation.
  // Nothing is scheduled unless the settled failure is still the one DS-17
  // presents as waiting; the timer is cleared on success, any revoking
  // observation, the grace boundary and unmount. A retry that would land on or
  // after the mount-clock deadline is never scheduled.
  const inferenceRetryEligibleNow = inferenceRetryEligible(view, elapsedMs, documentVisible);
  useEffect(() => {
    if (!inferenceRetryEligibleNow) {
      clearInferenceRetry();
      return;
    }
    if (inferenceRetryTimer.current !== null) return;
    const delay = inferenceRetryDelayMs(inferenceRetryAttempt.current);
    if (Date.now() + delay >= mountedAtRef.current + STARTUP_GRACE_MS) return;
    const scheduledRequestId = state.inference.requestId;
    inferenceRetryTimer.current = setTimeout(() => runScheduledInferenceRetry(scheduledRequestId), delay);
    return clearInferenceRetry;
  }, [inferenceRetryEligibleNow, state.inference.requestId, clearInferenceRetry, runScheduledInferenceRetry]);

  const inferenceWaiting = inferenceWaitingForBunStart(view, elapsedMs);
  const healthStale = view.health.stale;
  const inferenceStale = view.inference.stale;
  const inferenceStatus = view.inference.status;
  const refreshing = state.health.error || state.inference.error || state.health.data !== null || state.inference.data !== null;
  // While the first inference read is only waiting on Bun, the verdict must not
  // name it as a confirmed fault either; at the boundary the reason returns.
  const verdict = summarizeVerdict(
    inferenceWaiting
      ? { ...view, overallReasons: view.overallReasons.filter((reason) => reason !== 'inference_unavailable') }
      : view,
  );
  const llama = view.health.backend === 'llama_cpp';

  const serviceTone = (key: TelemetryServiceKey): Tone => {
    const serviceState = view.health.services[key];
    if (view.health.requirements[key] === 'not_required' || view.health.requirements[key] === 'disabled') return 'muted';
    if (serviceState === 'up') return 'ok';
    if (serviceState === 'down') return DOWN_TONE[key];
    return 'warn';
  };
  const inferenceTone: Tone =
    inferenceStatus === 'unavailable' || inferenceStale
      ? 'warn'
      : view.inference.hasLegacyWindow && view.inference.errorRate !== null && view.inference.errorRate > 0.1
        ? 'error'
        : !view.inference.hasLegacyWindow && view.inference.recentAttemptCount > 0
          ? 'info'
        : 'ok';
  const hit = view.inference.conductorHitRate;
  const retry = (reader: () => void) => () => {
    focusAfterRetry.current = true;
    reader();
  };

  return (
    <div
      title="System telemetry"
      className="flex h-full w-full min-w-0 items-stretch overflow-hidden font-mono text-[10.5px] tracking-[0.02em] divide-x divide-line"
    >
      <span className={cn('inline-flex h-full shrink-0 items-center gap-1.5 pr-2.5', TONE_TEXT[OVERALL_TONE[view.overall]])}>
        <StatusDot tone={OVERALL_TONE[view.overall]} live={view.overall === 'healthy'} />
        {OVERALL_LABEL[view.overall]}
      </span>

      {(Object.keys(CHIP_LABELS) as TelemetryServiceKey[]).map((key) => (
        <Chip
          key={key}
          tone={serviceTone(key)}
          name={serviceAnnouncement(key, view.health.services[key], healthStale, view.health.requirements[key], view.health.backend)}
          label={`${serviceLabel(key === 'ollama' && llama ? 'LCP' : CHIP_LABELS[key], view.health.services[key], healthStale, view.health.requirements[key])}${REQUIREMENT_MARKS[view.health.requirements[key]]}`}
        />
      ))}

      <Chip name={view.health.memoryReading?.basis ?? undefined} tone={percentTone(view.health.memoryPercent)} label={percentLabel('MEM', view.health.memoryPercent, healthStale)} />
      <Chip tone={percentTone(view.health.diskPercent)} label={percentLabel('DSK', view.health.diskPercent, healthStale)} />
      <Chip
        name={inferenceWaiting
          ? 'Inference telemetry is waiting for the Bun server to start.'
          : !view.inference.hasLegacyWindow && view.inference.recentAttemptCount > 0
            ? `${view.inference.recentAttemptCount} recent inference attempts are recorded.`
            : undefined}
        tone={inferenceWaiting ? 'info' : inferenceTone}
        label={inferenceWaiting ? 'INF WAITING' : inferenceLabel(view)}
      />
      {hit !== null && (
        <Chip
          tone={hit >= 0.8 ? 'ok' : hit >= 0.5 ? 'warn' : 'error'}
          label={`CND ${Math.round(hit * 100)}%${inferenceStale ? ' (stale)' : ''}`}
        />
      )}

      {(view.health.bunGiveUp || view.health.proxyGiveUp || view.health.ollamaGiveUp) && (
        <span className="inline-flex h-full shrink-0 items-center gap-1 px-2.5">
          {view.health.bunGiveUp && <Badge tone="error" size="xs">BUN GIVE-UP</Badge>}
          {view.health.proxyGiveUp && <Badge tone="error" size="xs">PRX GIVE-UP</Badge>}
          {view.health.ollamaGiveUp && <Badge tone="error" size="xs">{llama ? 'LCP' : 'OLL'} GIVE-UP</Badge>}
        </span>
      )}

      {view.loading && (
        <span role="status" aria-label="System telemetry" className="inline-flex h-full shrink-0 items-center gap-1.5 px-2.5 text-ink-3">
          <Spinner size={10} />
          {refreshing ? 'Refreshing system telemetry…' : 'Checking system telemetry…'}
        </span>
      )}

      {view.health.error && (
        <span role="alert" aria-label="System health observation" className="inline-flex h-full shrink-0 items-center gap-2 px-2.5 text-warn">
          <span className="sr-only">{healthStale ? 'Showing previously observed system health; it may be stale.' : 'System health is unavailable.'}</span>
          <span aria-hidden="true" title={healthStale ? 'Showing previously observed system health; it may be stale.' : 'System health is unavailable.'}>
            {healthStale ? 'health read stale' : 'health unread'}
          </span>
          <button
            type="button"
            aria-label="Retry system health"
            onClick={retry(() => { void fetchHealth(); })}
            disabled={view.loading}
            className="shrink-0 underline underline-offset-2 hover:text-ink disabled:opacity-40"
          >
            Retry
          </button>
        </span>
      )}
      {inferenceWaiting && (
        <span role="status" aria-label="Inference telemetry observation" className="inline-flex h-full shrink-0 items-center gap-2 px-2.5 text-info">
          <span className="sr-only">Inference telemetry is waiting for the Bun server to start.</span>
          <span aria-hidden="true" title="Inference telemetry is waiting for the Bun server to start.">
            waiting for Bun
          </span>
        </span>
      )}
      {view.inference.error && !inferenceWaiting && (
        <span role="alert" aria-label="Inference telemetry observation" className="inline-flex h-full shrink-0 items-center gap-2 px-2.5 text-warn">
          <span className="sr-only">{inferenceStale ? 'Showing previously observed inference telemetry; it may be stale.' : 'Inference telemetry is unavailable.'}</span>
          <span aria-hidden="true" title={inferenceStale ? 'Showing previously observed inference telemetry; it may be stale.' : 'Inference telemetry is unavailable.'}>
            {inferenceStale ? 'inference read stale' : 'inference unread'}
          </span>
          <button
            type="button"
            aria-label="Retry inference telemetry"
            onClick={retry(() => { void fetchInference(); })}
            disabled={view.loading}
            className="shrink-0 underline underline-offset-2 hover:text-ink disabled:opacity-40"
          >
            Retry
          </button>
        </span>
      )}

      {/* The verdict sentence always survives (focus hand-off target). */}
      <span className="flex h-full min-w-0 flex-1 items-center pl-2.5 pr-1">
        {view.health.status !== 'pending' && view.health.status !== 'unknown' && (
          <span
            ref={verdictRef}
            role="status"
            aria-label="System telemetry verdict"
            tabIndex={-1}
            title={verdict}
            className="block min-w-0 truncate text-ink-4 focus:outline-none focus-visible:outline-none"
          >
            {verdict}
          </span>
        )}
      </span>

      <span className="inline-flex h-full shrink-0 items-center pl-1.5">
        <IconButton
          size="xs"
          aria-label="Refresh system telemetry"
          title="Refresh system telemetry"
          onClick={() => { void fetchTelemetry(); }}
          disabled={view.loading}
        >
          <RotateCw aria-hidden="true" className="size-3" />
        </IconButton>
      </span>
    </div>
  );
}
