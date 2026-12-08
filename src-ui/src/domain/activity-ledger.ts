import type { ToolCallState } from './chat-state';
import type { ToolResultTruncationMetadata } from './sse-protocol';

export const ACTIVITY_TEXT_LIMIT = 240;
export const ACTIVITY_MAX_ITEMS = 80;
export const MODEL_OUTPUT_TEXT_LIMIT = 8192;

const STAGE_NAMES = new Set(['planner', 'executor', 'reviewer', 'rewriter', 'synthesizer']);
const TERMINAL_STAGE_STATUSES = new Set(['completed', 'done', 'failed', 'timed_out', 'cancelled', 'partial']);

export type ConductorDirectiveType =
  | 'continue'
  | 'abort_stage'
  | 'reroute'
  | 'inject_context'
  | 'mark_verified'
  | 'escalate_reviewer'
  | 'start_repair_chain'
  | 'block_item';

export type ActivityTerminalOutcome = 'success' | 'partial' | 'failed' | 'timed_out' | 'cancelled' | 'incomplete';
export type ActivityToolTerminalState = 'completed' | 'failed' | 'cancelled' | 'incomplete';

export interface ConductorDirectiveView {
  type: ConductorDirectiveType;
  label: string;
  detail: string;
  stage?: string;
}

export type ActivityToolCall = ToolCallState & { terminalState?: ActivityToolTerminalState };

type ActivityItemValue =
  | { kind: 'stage'; id: string; stage: string }
  | { kind: 'plan'; id: string; stage: string; text: string }
  | { kind: 'tool'; id: string; call: ActivityToolCall }
  | {
      kind: 'tool_result';
      id: string;
      callId?: string;
      name: string;
      output: string;
      isError: boolean;
      contextTruncation?: ToolResultTruncationMetadata;
    }
  | { kind: 'directive'; id: string; stage?: string; directive: ConductorDirectiveView }
  | { kind: 'diagnostic'; id: string; text: string }
  | { kind: 'work_segment'; id: string; segment: number; phase: 'start' | 'review' | 'end'; reason?: string; next?: string; needsUser?: string }
  | { kind: 'model_output'; id: string; requestId: string; channel: 'reasoning' | 'response'; text: string; model?: string }
  | { kind: 'terminal'; id: string; outcome: ActivityTerminalOutcome };

export type ActivityItem = ActivityItemValue & { occurredAt?: string };

interface ActivityEventMetadata {
  eventId?: unknown;
  occurredAt?: unknown;
}

export type DirectiveDecodeResult =
  | { kind: 'valid'; key: string; directive: ConductorDirectiveView }
  | { kind: 'ignored'; reason: 'session_mismatch' }
  | { kind: 'invalid'; reason: 'malformed'; message: string };

export type ActivityLedgerEvent =
  | ({ kind: 'stage'; stage: unknown; status?: unknown; detail?: unknown; elapsedMs?: unknown } & ActivityEventMetadata)
  | ({ kind: 'agent_activity'; stage: unknown; text: unknown } & ActivityEventMetadata)
  | ({ kind: 'live_stage'; stage: unknown } & ActivityEventMetadata)
  | ({ kind: 'tool_use'; callId?: unknown; name: unknown; arguments: unknown } & ActivityEventMetadata)
  | {
      kind: 'tool_result';
      callId?: unknown;
      name: unknown;
      output: unknown;
      isError: unknown;
      contextTruncation?: ToolResultTruncationMetadata;
    } & ActivityEventMetadata
  | ({ kind: 'directive'; key: string; directive: ConductorDirectiveView; stage?: string } & ActivityEventMetadata)
  | ({ kind: 'diagnostic'; text: unknown } & ActivityEventMetadata)
  | ({ kind: 'work_segment'; segment: unknown; phase: unknown; reason?: unknown; next?: unknown; needs_user?: unknown } & ActivityEventMetadata)
  | ({ kind: 'model_output'; requestId: unknown; channel: unknown; text: unknown; model?: unknown } & ActivityEventMetadata)
  | ({ kind: 'terminal'; outcome: ActivityTerminalOutcome } & ActivityEventMetadata);

export interface ActivityLedgerState {
  items: ActivityItem[];
  pipelineStage: string;
  seenDirectiveKeys: string[];
  seenEventIds: string[];
  terminalOutcome?: ActivityTerminalOutcome;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  return value.replace(/\s+/g, ' ').trim().slice(0, ACTIVITY_TEXT_LIMIT);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function eventMetadata(event: ActivityEventMetadata): { eventId?: string; occurredAt?: string } {
  const eventId = nonEmpty(event.eventId) ? event.eventId.trim().slice(0, 240) : undefined;
  const occurredAt = nonEmpty(event.occurredAt) && Number.isFinite(Date.parse(event.occurredAt))
    ? event.occurredAt.trim().slice(0, 64)
    : undefined;
  return { eventId, occurredAt };
}

function boundedArguments(value: unknown): unknown {
  if (typeof value === 'string') return value.slice(0, ACTIVITY_TEXT_LIMIT * 4);
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined || serialized.length <= ACTIVITY_TEXT_LIMIT * 4) return value;
    return `${serialized.slice(0, ACTIVITY_TEXT_LIMIT * 4)}…`;
  } catch {
    return String(value).slice(0, ACTIVITY_TEXT_LIMIT * 4);
  }
}

function stageName(value: unknown): value is string {
  return typeof value === 'string' && STAGE_NAMES.has(value);
}

function stageList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(stageName);
}

function invalidDirective(): DirectiveDecodeResult {
  return {
    kind: 'invalid',
    reason: 'malformed',
    message: 'Conductor directive was malformed or unsupported.',
  };
}

function directiveKey(directive: ConductorDirectiveView, frameStage?: string): string {
  return JSON.stringify([
    frameStage ?? '',
    directive.type,
    directive.label,
    directive.detail,
  ]);
}

function view(
  type: ConductorDirectiveType,
  label: string,
  detail: string,
  stage?: string,
): ConductorDirectiveView {
  return {
    type,
    label: text(label),
    detail: text(detail),
    ...(stage ? { stage } : {}),
  };
}

export function decodeConductorDirectiveFrame(
  frame: unknown,
  expectedSessionId?: string,
): DirectiveDecodeResult {
  if (!isRecord(frame) || frame.type !== 'conductor_directive') return invalidDirective();
  if (typeof frame.session_id !== 'string' || !frame.session_id.trim()) return invalidDirective();
  if (expectedSessionId !== undefined && frame.session_id !== expectedSessionId) {
    return { kind: 'ignored', reason: 'session_mismatch' };
  }
  if (!stageName(frame.stage)) return invalidDirective();
  const frameStage = frame.stage;
  if (!isRecord(frame.directive)) return invalidDirective();
  const input = frame.directive;
  const type = input.type;
  let directive: ConductorDirectiveView | null = null;

  if (type === 'continue') {
    directive = view('continue', 'Continue', 'No stage change requested.', frameStage);
  } else if (type === 'abort_stage' && stageName(input.stage) && nonEmpty(input.reason)) {
    directive = view('abort_stage', `Abort ${input.stage}`, input.reason, frameStage);
  } else if (type === 'reroute' && stageList(input.newRemaining) && nonEmpty(input.reason)) {
    const next = input.newRemaining.join(' → ') || 'no stages';
    directive = view('reroute', 'Reroute', `${next} · ${input.reason}`, frameStage);
  } else if (type === 'inject_context' && stageName(input.forStage) && nonEmpty(input.note) && nonEmpty(input.reason)) {
    directive = view('inject_context', `Context injected for ${input.forStage}`, input.reason, frameStage);
  } else if (
    type === 'mark_verified'
    && nonEmpty(input.itemId)
    && nonEmpty(input.evidenceRef)
    && isRecord(input.grounding)
    && ['conductor_direct_diff', 'reviewer_mediated', 'runtime_check'].includes(String(input.gradingMode))
    && nonEmpty(input.reason)
  ) {
    const evidenceSummary = text(input.evidenceSummary, 'verification recorded');
    directive = view('mark_verified', `Mark verified ${text(input.itemId)}`, `${String(input.gradingMode)} · ${evidenceSummary}`, frameStage);
  } else if (
    type === 'escalate_reviewer'
    && nonEmpty(input.reason)
    && (input.itemId === undefined || nonEmpty(input.itemId))
    && (input.newRemaining === undefined || stageList(input.newRemaining))
  ) {
    const target = nonEmpty(input.itemId) ? ` ${text(input.itemId)}` : '';
    directive = view('escalate_reviewer', `Escalate${target} to reviewer`, input.reason, frameStage);
  } else if (
    type === 'start_repair_chain'
    && nonEmpty(input.reason)
    && stageList(input.newRemaining)
    && (input.itemId === undefined || nonEmpty(input.itemId))
    && (input.flaggedIssues === undefined || nonEmpty(input.flaggedIssues))
  ) {
    const item = nonEmpty(input.itemId) ? ` ${text(input.itemId)}` : '';
    directive = view('start_repair_chain', `Start repair chain${item}`, input.reason, frameStage);
  } else if (type === 'block_item' && nonEmpty(input.itemId) && nonEmpty(input.reason)) {
    directive = view('block_item', `Block ${text(input.itemId)}`, input.reason, frameStage);
  }

  if (!directive) return invalidDirective();
  return { kind: 'valid', key: directiveKey(directive, frameStage), directive };
}

export function createActivityLedger(): ActivityLedgerState {
  return {
    items: [],
    pipelineStage: '',
    seenDirectiveKeys: [],
    seenEventIds: [],
  };
}

function appendBounded(items: ActivityItem[], item: ActivityItem): ActivityItem[] {
  return [...items, item].slice(-ACTIVITY_MAX_ITEMS);
}

function appendPlan(
  state: ActivityLedgerState,
  stage: string,
  value: string,
  metadata: { eventId?: string; occurredAt?: string } = {},
): ActivityLedgerState {
  const normalizedStage = text(stage, 'agent') || 'agent';
  const normalizedText = text(value);
  if (!normalizedText) return state;
  const id = metadata.eventId
    ? `event-${metadata.eventId}`
    : `plan-${state.items.length}-${normalizedStage}-${normalizedText}`;
  if (state.items.some((item) => item.kind === 'plan' && item.id === id)) return state;
  const last = state.items[state.items.length - 1];
  const coalesce = last?.kind === 'plan'
    && last.stage.toLowerCase() === normalizedStage.toLowerCase()
    && ['usage', 'response', 'reasoning'].includes(normalizedStage.toLowerCase())
    && (Boolean(metadata.eventId) || normalizedStage.toLowerCase() === 'usage');
  if (coalesce && last?.kind === 'plan') {
    return {
      ...state,
      items: [
        ...state.items.slice(0, -1),
        {
          ...last,
          id,
          text: normalizedText,
          ...(metadata.occurredAt ? { occurredAt: metadata.occurredAt } : {}),
        },
      ],
    };
  }
  return {
    ...state,
    items: appendBounded(state.items, {
      kind: 'plan', id, stage: normalizedStage, text: normalizedText,
      ...(metadata.occurredAt ? { occurredAt: metadata.occurredAt } : {}),
    }),
  };
}

function toolId(state: ActivityLedgerState, callId: unknown, name: string): string {
  return nonEmpty(callId) ? `tool-${callId}` : `tool-${state.items.length}-${name}`;
}

function updateToolResult(
  state: ActivityLedgerState,
  callId: unknown,
  name: string,
  output: string,
  isError: boolean,
  contextTruncation: ToolResultTruncationMetadata | undefined,
  metadata: { eventId?: string; occurredAt?: string },
): ActivityLedgerState {
  let index = -1;
  if (nonEmpty(callId)) {
    index = state.items.findIndex((item) => item.kind === 'tool'
      && item.call.call_id === callId
      && item.call.result === undefined);
  } else {
    const reverseIndex = [...state.items].reverse().findIndex((item) => item.kind === 'tool'
      && item.call.name === name
      && item.call.result === undefined);
    if (reverseIndex >= 0) index = state.items.length - 1 - reverseIndex;
  }

  const nextItems = [...state.items];
  if (index >= 0) {
    const item = nextItems[index];
    if (item.kind === 'tool') {
      nextItems[index] = {
        ...item,
        call: {
          ...item.call,
          result: output,
          is_error: isError,
          matched: true,
          contextTruncation,
          terminalState: isError ? 'failed' : 'completed',
        },
        ...(metadata.occurredAt ? { occurredAt: metadata.occurredAt } : {}),
      };
    }
  } else {
    if (nonEmpty(callId) && state.items.some((item) => item.kind === 'tool'
      && item.call.call_id === callId
      && item.call.result === output
      && Boolean(item.call.is_error) === isError)) return state;
    nextItems.push({
      kind: 'tool',
      id: toolId(state, callId, name),
      call: {
        call_id: nonEmpty(callId) ? callId : undefined,
        name,
        arguments: null,
        result: output,
        is_error: isError,
        matched: false,
        contextTruncation,
        terminalState: isError ? 'failed' : 'completed',
      },
      ...(metadata.occurredAt ? { occurredAt: metadata.occurredAt } : {}),
    });
  }

  const duplicateResult = nextItems.some((item) => item.kind === 'tool_result'
    && item.callId === (nonEmpty(callId) ? callId : undefined)
    && item.name === name
    && item.output === output
    && item.isError === isError);
  if (duplicateResult) return { ...state, items: nextItems.slice(-ACTIVITY_MAX_ITEMS) };
  nextItems.push({
    kind: 'tool_result',
    id: metadata.eventId
      ? `event-${metadata.eventId}`
      : `tool-result-${state.items.length}-${nonEmpty(callId) ? callId : name}`,
    callId: nonEmpty(callId) ? callId : undefined,
    name,
    output,
    isError,
    contextTruncation,
    ...(metadata.occurredAt ? { occurredAt: metadata.occurredAt } : {}),
  });
  return { ...state, items: nextItems.slice(-ACTIVITY_MAX_ITEMS) };
}

function closeOpenTools(
  state: ActivityLedgerState,
  outcome: ActivityTerminalOutcome,
  metadata: { eventId?: string; occurredAt?: string } = {},
): ActivityLedgerState {
  if (!metadata.eventId && state.terminalOutcome === outcome) return state;
  const closure: Record<ActivityTerminalOutcome, { text: string; terminalState: ActivityToolTerminalState; isError: boolean }> = {
    success: { text: 'Turn ended before this tool returned.', terminalState: 'incomplete', isError: true },
    partial: { text: 'Turn ended partially before this tool returned.', terminalState: 'incomplete', isError: true },
    failed: { text: 'Turn failed before this tool returned.', terminalState: 'failed', isError: true },
    timed_out: { text: 'Turn timed out before this tool returned.', terminalState: 'incomplete', isError: true },
    cancelled: { text: 'Turn cancelled before this tool returned.', terminalState: 'cancelled', isError: false },
    incomplete: { text: 'Turn ended before this tool returned.', terminalState: 'incomplete', isError: true },
  };
  const close = closure[outcome];
  return {
    ...state,
    terminalOutcome: outcome,
    pipelineStage: '',
    items: appendBounded(state.items.map((item) => {
      if (item.kind !== 'tool' || item.call.result !== undefined) return item;
      return {
        ...item,
        call: {
          ...item.call,
          result: close.text,
          is_error: close.isError,
          matched: true,
          terminalState: close.terminalState,
        },
      };
    }), {
      kind: 'terminal',
      id: metadata.eventId ? `event-${metadata.eventId}` : `terminal-${outcome}`,
      outcome,
      ...(metadata.occurredAt ? { occurredAt: metadata.occurredAt } : {}),
    }),
  };
}

export function reduceActivityLedger(
  state: ActivityLedgerState,
  event: ActivityLedgerEvent,
): ActivityLedgerState {
  const metadata = eventMetadata(event);
  if (metadata.eventId && state.seenEventIds.includes(metadata.eventId)) return state;
  const base = metadata.eventId
    ? { ...state, seenEventIds: [...state.seenEventIds, metadata.eventId].slice(-ACTIVITY_MAX_ITEMS * 8) }
    : state;
  if (event.kind === 'terminal') return closeOpenTools(base, event.outcome, metadata);

  if (event.kind === 'directive') {
    if (base.seenDirectiveKeys.includes(event.key)) return base;
    return {
      ...base,
      seenDirectiveKeys: [...base.seenDirectiveKeys, event.key].slice(-ACTIVITY_MAX_ITEMS),
      items: appendBounded(base.items, {
        kind: 'directive',
        id: metadata.eventId ? `event-${metadata.eventId}` : `directive-${base.items.length}-${event.key}`,
        stage: event.stage,
        directive: event.directive,
        ...(metadata.occurredAt ? { occurredAt: metadata.occurredAt } : {}),
      }),
    };
  }

  if (event.kind === 'diagnostic') {
    const value = text(event.text, 'Conductor directive could not be decoded.');
    if (base.items.some((item) => item.kind === 'diagnostic' && item.text === value)) return base;
    return {
      ...base,
      items: appendBounded(base.items, {
        kind: 'diagnostic',
        id: metadata.eventId ? `event-${metadata.eventId}` : `diagnostic-${base.items.length}`,
        text: value,
        ...(metadata.occurredAt ? { occurredAt: metadata.occurredAt } : {}),
      }),
    };
  }

  if (event.kind === 'work_segment') {
    const segment = Number(event.segment);
    if (!Number.isInteger(segment) || segment < 1 || !['start', 'review', 'end'].includes(String(event.phase))) return base;
    const phase = event.phase as 'start' | 'review' | 'end';
    const reason = nonEmpty(event.reason) ? text(event.reason) : undefined;
    const next = nonEmpty(event.next) ? text(event.next) : undefined;
    const needsUser = nonEmpty(event.needs_user) ? text(event.needs_user) : undefined;
    const id = metadata.eventId ? `event-${metadata.eventId}` : `work-segment-${segment}-${phase}-${base.items.length}`;
    if (base.items.some((item) => item.kind === 'work_segment' && item.id === id)) return base;
    return {
      ...base,
      items: appendBounded(base.items, {
        kind: 'work_segment', id, segment, phase,
        ...(reason ? { reason } : {}),
        ...(next ? { next } : {}),
        ...(needsUser ? { needsUser } : {}),
        ...(metadata.occurredAt ? { occurredAt: metadata.occurredAt } : {}),
      }),
    };
  }

  if (event.kind === 'model_output') {
    if (!nonEmpty(event.requestId) || (event.channel !== 'reasoning' && event.channel !== 'response') || typeof event.text !== 'string') return base;
    const requestId = event.requestId.trim().slice(0, 240);
    if (!requestId) return base;
    const model = nonEmpty(event.model) ? event.model.trim().slice(0, 120) : undefined;
    // These frames carry a cumulative tail. Preserve its whitespace and code
    // verbatim, while bounding both live memory and the persisted envelope.
    const outputText = event.text.slice(-MODEL_OUTPUT_TEXT_LIMIT);
    if (!outputText) return base;
    const id = `model-${event.channel}-${requestId.slice(0, 220)}`;
    const existingIndex = base.items.findIndex((item) => item.kind === 'model_output'
      && item.requestId === requestId
      && item.channel === event.channel);
    if (existingIndex >= 0) {
      const previous = base.items[existingIndex];
      if (previous.kind === 'model_output' && previous.text === outputText && previous.model === model && !metadata.occurredAt) return base;
      const items = [...base.items];
      items[existingIndex] = {
        kind: 'model_output', id, requestId, channel: event.channel, text: outputText, ...(model ? { model } : {}),
        ...(metadata.occurredAt ? { occurredAt: metadata.occurredAt } : {}),
      };
      return { ...base, items };
    }
    return {
      ...base,
      items: appendBounded(base.items, {
        kind: 'model_output', id, requestId, channel: event.channel, text: outputText, ...(model ? { model } : {}),
        ...(metadata.occurredAt ? { occurredAt: metadata.occurredAt } : {}),
      }),
    };
  }

  if (event.kind === 'stage') {
    const stage = text(event.stage, 'agent') || 'agent';
    const status = text(event.status).toLowerCase();
    const terminal = TERMINAL_STAGE_STATUSES.has(status);
    const detail = text(event.detail);
    const elapsed = Number(event.elapsedMs);
    const progress = detail.startsWith('tool:')
      ? `used ${detail.slice(5)}`
      : terminal
        ? `${status}${Number.isFinite(elapsed) ? ` in ${(elapsed / 1000).toFixed(1)}s` : ''}`
        : 'started';
    const withPlan = appendPlan({ ...base, pipelineStage: terminal ? '' : stage }, stage, progress, metadata);
    return withPlan;
  }

  if (event.kind === 'agent_activity') {
    return appendPlan(base, text(event.stage, 'agent'), text(event.text), metadata);
  }

  if (event.kind === 'live_stage') {
    const stage = text(event.stage);
    return base.pipelineStage === stage ? base : { ...base, pipelineStage: stage };
  }

  if (event.kind === 'tool_use') {
    const name = text(event.name, 'tool') || 'tool';
    const callId = nonEmpty(event.callId) ? event.callId : undefined;
    if (callId && base.items.some((item) => item.kind === 'tool' && item.call.call_id === callId)) return base;
    return {
      ...base,
      items: appendBounded(base.items, {
        kind: 'tool',
        id: metadata.eventId ? `event-${metadata.eventId}` : toolId(base, callId, name),
        call: { call_id: callId, name, arguments: boundedArguments(event.arguments) },
        ...(metadata.occurredAt ? { occurredAt: metadata.occurredAt } : {}),
      }),
    };
  }

  return updateToolResult(
    base,
    event.callId,
    text(event.name, 'tool') || 'tool',
    text(event.output),
    Boolean(event.isError),
    event.contextTruncation,
    metadata,
  );
}

/** Serialize the bounded visible ledger, including the local model output panels. */
export function encodeActivityEnvelope(
  state: ActivityLedgerState,
  terminalOutcome?: ActivityTerminalOutcome,
): string | undefined {
  const snapshot = terminalOutcome && state.terminalOutcome !== terminalOutcome
    ? closeOpenTools(state, terminalOutcome)
    : state;
  if (snapshot.items.length === 0) return undefined;
  const items = snapshot.items.slice(-ACTIVITY_MAX_ITEMS);
  const serialize = () => JSON.stringify({ version: 1, activity: items });
  let encoded = serialize();
  const maxBytes = 500 * 1024;
  const byteLength = (value: string) => new TextEncoder().encode(value).byteLength;
  // Model tails are the only large rows. Retain ordinary activity and the
  // terminal marker first; shed the oldest verbatim tails only if the native
  // envelope cap would otherwise be reached.
  while (byteLength(encoded) > maxBytes) {
    const oldestOutput = items.findIndex((item) => item.kind === 'model_output');
    if (oldestOutput < 0) break;
    items.splice(oldestOutput, 1);
    encoded = serialize();
  }
  // A future unusually large non-output activity payload must not make the
  // assistant answer fail to persist because its optional envelope is too big.
  return byteLength(encoded) <= maxBytes ? encoded : undefined;
}

/** Read a versioned activity envelope from the assistant message tool_calls field. */
export function decodeActivityEnvelope(value: unknown): ActivityLedgerState | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.activity)) return null;
    const items: ActivityItem[] = [];
    for (const candidate of parsed.activity.slice(-ACTIVITY_MAX_ITEMS)) {
      if (!isRecord(candidate) || typeof candidate.id !== 'string' || typeof candidate.kind !== 'string') continue;
      const occurredAt = nonEmpty(candidate.occurredAt) && Number.isFinite(Date.parse(candidate.occurredAt))
        ? candidate.occurredAt.slice(0, 64)
        : undefined;
      if (candidate.kind === 'plan' && nonEmpty(candidate.stage) && nonEmpty(candidate.text)) {
        items.push({ kind: 'plan', id: candidate.id.slice(0, 240), stage: text(candidate.stage), text: text(candidate.text), ...(occurredAt ? { occurredAt } : {}) });
      } else if (candidate.kind === 'stage' && nonEmpty(candidate.stage)) {
        items.push({ kind: 'stage', id: candidate.id.slice(0, 240), stage: text(candidate.stage), ...(occurredAt ? { occurredAt } : {}) });
      } else if (candidate.kind === 'tool' && isRecord(candidate.call) && nonEmpty(candidate.call.name)) {
        const call: ActivityToolCall = {
          name: text(candidate.call.name, 'tool'),
          arguments: boundedArguments(candidate.call.arguments ?? null),
          ...(nonEmpty(candidate.call.call_id) ? { call_id: candidate.call.call_id.slice(0, 240) } : {}),
          ...(typeof candidate.call.result === 'string' ? { result: candidate.call.result.slice(0, ACTIVITY_TEXT_LIMIT * 4) } : {}),
          ...(typeof candidate.call.is_error === 'boolean' ? { is_error: candidate.call.is_error } : {}),
          ...(typeof candidate.call.matched === 'boolean' ? { matched: candidate.call.matched } : {}),
          ...(candidate.call.terminalState && ['completed', 'failed', 'cancelled', 'incomplete'].includes(String(candidate.call.terminalState))
            ? { terminalState: candidate.call.terminalState as ActivityToolTerminalState }
            : {}),
        };
        items.push({ kind: 'tool', id: candidate.id.slice(0, 240), call, ...(occurredAt ? { occurredAt } : {}) });
      } else if (candidate.kind === 'tool_result' && nonEmpty(candidate.name) && typeof candidate.output === 'string' && typeof candidate.isError === 'boolean') {
        items.push({
          kind: 'tool_result',
          id: candidate.id.slice(0, 240),
          ...(nonEmpty(candidate.callId) ? { callId: candidate.callId.slice(0, 240) } : {}),
          name: text(candidate.name, 'tool'),
          output: candidate.output.slice(0, ACTIVITY_TEXT_LIMIT * 4),
          isError: candidate.isError,
          ...(occurredAt ? { occurredAt } : {}),
        });
      } else if (candidate.kind === 'directive' && isRecord(candidate.directive)) {
        const value = candidate.directive;
        const allowedTypes: ConductorDirectiveType[] = [
          'continue', 'abort_stage', 'reroute', 'inject_context', 'mark_verified',
          'escalate_reviewer', 'start_repair_chain', 'block_item',
        ];
        if (!allowedTypes.includes(value.type as ConductorDirectiveType) || !nonEmpty(value.label) || !nonEmpty(value.detail)) continue;
        items.push({
          kind: 'directive',
          id: candidate.id.slice(0, 240),
          ...(nonEmpty(candidate.stage) ? { stage: text(candidate.stage) } : {}),
          directive: {
            type: value.type as ConductorDirectiveType,
            label: text(value.label),
            detail: text(value.detail),
            ...(nonEmpty(value.stage) ? { stage: text(value.stage) } : {}),
          },
          ...(occurredAt ? { occurredAt } : {}),
        });
      } else if (candidate.kind === 'diagnostic' && nonEmpty(candidate.text)) {
        items.push({ kind: 'diagnostic', id: candidate.id.slice(0, 240), text: text(candidate.text), ...(occurredAt ? { occurredAt } : {}) });
      } else if (candidate.kind === 'work_segment'
        && Number.isInteger(candidate.segment) && Number(candidate.segment) >= 1
        && ['start', 'review', 'end'].includes(String(candidate.phase))) {
        items.push({
          kind: 'work_segment', id: candidate.id.slice(0, 240), segment: Number(candidate.segment),
          phase: candidate.phase as 'start' | 'review' | 'end',
          ...(nonEmpty(candidate.reason) ? { reason: text(candidate.reason) } : {}),
          ...(nonEmpty(candidate.next) ? { next: text(candidate.next) } : {}),
          ...(nonEmpty(candidate.needsUser) ? { needsUser: text(candidate.needsUser) } : {}),
          ...(occurredAt ? { occurredAt } : {}),
        });
      } else if (candidate.kind === 'model_output'
        && nonEmpty(candidate.requestId)
        && ['reasoning', 'response'].includes(String(candidate.channel))
        && typeof candidate.text === 'string') {
        items.push({
          kind: 'model_output',
          id: candidate.id.slice(0, 240),
          requestId: candidate.requestId.slice(0, 240),
          channel: candidate.channel as 'reasoning' | 'response',
          text: candidate.text.slice(-MODEL_OUTPUT_TEXT_LIMIT),
          ...(nonEmpty(candidate.model) ? { model: candidate.model.slice(0, 120) } : {}),
          ...(occurredAt ? { occurredAt } : {}),
        });
      } else if (candidate.kind === 'terminal' && ['success', 'partial', 'failed', 'timed_out', 'cancelled', 'incomplete'].includes(String(candidate.outcome))) {
        items.push({ kind: 'terminal', id: candidate.id.slice(0, 240), outcome: candidate.outcome as ActivityTerminalOutcome, ...(occurredAt ? { occurredAt } : {}) });
      }
    }
    if (items.length === 0) return null;
    const terminal = [...items].reverse().find((item) => item.kind === 'terminal');
    return {
      ...createActivityLedger(),
      items,
      seenEventIds: items.flatMap((item) => item.id.startsWith('event-') ? [item.id.slice(6)] : []).slice(-ACTIVITY_MAX_ITEMS * 8),
      seenDirectiveKeys: items.flatMap((item) => item.kind === 'directive' ? [directiveKey(item.directive, item.stage)] : []).slice(-ACTIVITY_MAX_ITEMS),
      terminalOutcome: terminal?.kind === 'terminal' ? terminal.outcome : undefined,
    };
  } catch {
    return null;
  }
}

export function activityLedgerItems(state: ActivityLedgerState): ActivityItem[] {
  const live = text(state.pipelineStage);
  if (!live || state.items.some((item) => (
    (item.kind === 'plan' || item.kind === 'stage') && text(item.stage).toLowerCase() === live.toLowerCase()
  ))) return state.items;
  const liveItem: ActivityItem = { kind: 'stage', id: `stage-live-${live.toLowerCase()}`, stage: live };
  return [...state.items, liveItem].slice(-ACTIVITY_MAX_ITEMS);
}
