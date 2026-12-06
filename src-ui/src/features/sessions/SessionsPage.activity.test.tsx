import { nativeMemoryFixture } from './test-native-memory';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatPanel } from './ChatPanel';

const { invokeMock, listenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenMock: vi.fn(async () => () => {}),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@tauri-apps/api/event', () => ({ listen: listenMock }));

const props = {
  activeSession: 'session-1',
  setActiveSession: vi.fn(),
  config: null,
  backendLabel: 'OpenRouter',
  modelLabel: 'test-model',
  onSessionCreated: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  invokeMock.mockImplementation(async (command: string, nativeArgs: Record<string, any> = {}) => {
    const nativeValue = nativeMemoryFixture(command, nativeArgs);
    if (nativeValue !== undefined) return Promise.resolve(nativeValue);
    if (command === 'get_session_history') return [];
    if (command === 'jarvis_get_session_grants') return { session_id: 'session-1', grants: [] };
    return true;
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  Element.prototype.scrollIntoView = vi.fn();
});

describe('Session activity ledger', () => {
  it('shows queue and Conductor stream diagnostics without treating them as unknown frames', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream' },
    })));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<ChatPanel {...props} />);
    const composer = await screen.findByLabelText('Chat input');
    fireEvent.change(composer, { target: { value: 'start an orchestrated turn' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await screen.findByRole('status', { name: 'Session turn progress' });

    await act(async () => {
      controller.enqueue(new TextEncoder().encode([
        { type: 'orchestrator_queue', queue_wait_ms: 27, work_class: 'interactive', session_id: 'session-1' },
        { type: 'conductor_info', source: 'local', model: 'conductor-model', latency_ms: 321, session_id: 'session-1' },
        { type: 'conductor_health', available: false, enabled: true, reason: 'model unavailable', model: 'conductor-model', session_id: 'session-1' },
      ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')));
    });

    const activity = screen.getByLabelText('Turn activity');
    fireEvent.click(within(activity).getByRole('button', { name: /Activity/ }));
    expect(within(activity).getByText('Orchestrator queue · waited 27 ms · work class interactive')).toBeInTheDocument();
    expect(within(activity).getByText('Conductor · source local · model conductor-model · 321 ms')).toBeInTheDocument();
    expect(within(activity).getByText('Conductor health · unavailable · enabled · model conductor-model · model unavailable')).toBeInTheDocument();
    expect(warn.mock.calls.some(([message]) => String(message).includes('unknown SSE frame type'))).toBe(false);

    await act(async () => {
      controller.enqueue(new TextEncoder().encode('data: {"type":"cancelled","reason":"operator_stop"}\n\n'));
      controller.close();
    });
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Session turn progress' })).not.toBeInTheDocument());
    warn.mockRestore();
  });

  it('renders directives in stream arrival order with actionable labels', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream' },
    })));
    render(<ChatPanel {...props} />);
    const composer = await screen.findByLabelText('Chat input');
    fireEvent.change(composer, { target: { value: 'inspect the workspace' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await screen.findByRole('status', { name: 'Session turn progress' });

    const emit = async (frame: object) => {
      await act(async () => {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
      });
    };

    await emit({ type: 'orchestrator_stage', stage: 'planner', status: 'running' });
    await emit({ type: 'tool_use', id: 'call-1', name: 'read_file', arguments: { path: 'src/app.ts' } });
    await emit({
      type: 'conductor_directive',
      session_id: 'session-1',
      stage: 'planner',
      directive: { type: 'reroute', newRemaining: ['executor'], reason: 'prioritize execution' },
    });
    await emit({ type: 'tool_result', call_id: 'call-1', name: 'read_file', output: 'source loaded', is_error: false });
    await emit({
      type: 'conductor_directive',
      session_id: 'session-1',
      stage: 'executor',
      directive: {
        type: 'start_repair_chain',
        itemId: 'item-1',
        reason: 'review found a gap',
        newRemaining: ['rewriter', 'executor', 'reviewer'],
      },
    });

    const activity = screen.getByLabelText('Turn activity');
    fireEvent.click(within(activity).getByRole('button', { name: /Activity/ }));
    const rows = [...activity.querySelectorAll('[data-activity-item]')];
    expect(rows.map((row) => row.getAttribute('data-activity-kind'))).toEqual([
      'plan',
      'tool',
      'directive',
      'tool_result',
      'directive',
    ]);
    expect(within(activity).getByLabelText('Conductor directive: Reroute')).toHaveTextContent('prioritize execution');
    expect(within(activity).getByLabelText(/Conductor directive: Start repair chain/)).toHaveTextContent('review found a gap');
    expect(within(activity).getByText('source loaded')).toBeInTheDocument();

    await emit({ type: 'cancelled', reason: 'operator_stop' });
    await act(async () => { controller.close(); });
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Session turn progress' })).not.toBeInTheDocument());
  });

  it('closes an unresolved tool when the turn terminates', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream' },
    })));
    render(<ChatPanel {...props} />);
    const composer = await screen.findByLabelText('Chat input');
    fireEvent.change(composer, { target: { value: 'run a tool' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await screen.findByRole('status', { name: 'Session turn progress' });
    await act(async () => {
      controller.enqueue(new TextEncoder().encode('data: {"type":"tool_use","id":"open-call","name":"grep","arguments":{}}\n\n'));
    });
    await act(async () => {
      controller.enqueue(new TextEncoder().encode('data: {"type":"cancelled","reason":"operator_stop"}\n\n'));
      controller.close();
    });

    await waitFor(() => expect(screen.queryByRole('status', { name: 'Session turn progress' })).not.toBeInTheDocument());
    const activity = screen.getByLabelText('Turn activity');
    fireEvent.click(within(activity).getByRole('button', { name: /Activity/ }));
    expect(within(activity).getByLabelText('Tool: grep')).toHaveTextContent('cancelled');
  });

  it('shows safe worker activity inline and keeps the terminal report above status text', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream' },
    })));
    render(<ChatPanel {...props} />);
    const composer = await screen.findByLabelText('Chat input');
    fireEvent.change(composer, { target: { value: 'build the game' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await screen.findByRole('status', { name: 'Session turn progress' });

    const emit = async (frame: object) => {
      await act(async () => {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
      });
    };
    const role = {
      type: 'agent_activity', stage: 'role', text: 'Harness: worker', source: 'selector_runtime',
      event_id: 'role-1', occurred_at: '2026-12-06T14:30:00.000Z',
    };
    const snapshot = { type: 'selector_model_output', source: 'selector_runtime', model: 'Qwen4-local',
      request_id: 'first-action', channel: 'reasoning' };
    await emit({ ...snapshot, text: 'Checking the board', event_id: 'model-1' });
    const thinking = await screen.findByRole('region', { name: 'Qwen · thinking' });
    expect(thinking).toHaveTextContent('Checking the board');
    await emit({ ...snapshot, text: 'Checking the board and controls.', event_id: 'model-2' });
    expect(thinking).toHaveTextContent('Checking the board and controls.');
    await emit({ ...snapshot, channel: 'response', text: '{"action":"tool_call"}', event_id: 'model-3' });
    expect(screen.getByRole('region', { name: 'Qwen · response' })).toHaveTextContent('{"action":"tool_call"}');
    await emit(role);
    await emit(role);
    await emit({
      type: 'agent_activity', stage: 'reasoning', text: 'private chain of thought must not be shown',
      source: 'selector_runtime', event_id: 'reason-1', occurred_at: '2026-12-06T14:30:01.000Z',
    });
    await emit({
      type: 'agent_activity', stage: 'generating', text: 'Generating response 1442 · 312 tokens',
      source: 'selector_runtime', event_id: 'generation-1', occurred_at: '2026-12-06T14:30:02.000Z',
    });
    expect(screen.getByRole('status', { name: 'Session turn progress' })).toHaveTextContent('Generating response 1442');
    await emit({ type: 'cost_info', source: 'selector_runtime', total_tokens: 110 });
    await emit({ type: 'tool_use', id: 'write-1', name: 'write_file', arguments: { path: 'game/index.html' }, event_id: 'tool-1' });
    await emit({ type: 'tool_result', call_id: 'write-1', name: 'write_file', output: 'wrote game/index.html', is_error: false, event_id: 'tool-result-1' });
    await emit({
      type: 'agent_activity', stage: 'check', text: 'HTML entry and controls verified',
      source: 'selector_runtime', event_id: 'check-1', occurred_at: '2026-12-06T14:30:04.000Z',
    });
    await emit({
      type: 'agent_activity', stage: 'usage', text: '312 tokens generated · 18.3 tok/s',
      source: 'selector_runtime', event_id: 'usage-1', occurred_at: '2026-12-06T14:30:09.000Z',
    });
    await emit({
      type: 'agent_activity', stage: 'artifact', text: 'game/index.html',
      source: 'selector_runtime', event_id: 'artifact-1', occurred_at: '2026-12-06T14:30:10.000Z',
    });
    await emit({ type: 'stream_event', delta: { text: 'The game is ready to play.' } });
    await emit({
      type: 'orchestration_metrics', duration_ms: 18000, tokens_total: 312, tool_calls: 1,
      actual_provider: 'ollama', actual_model: 'local-model',
    });
    await emit({ type: 'result', subtype: 'success' });
    await act(async () => { controller.close(); });

    expect(await screen.findByText('The game is ready to play.')).toBeInTheDocument();
    const activity = screen.getByLabelText('Turn 2 activity');
    fireEvent.click(within(activity).getByRole('button', { name: /Activity/ }));
    expect(within(activity).getByText('Harness: worker')).toBeInTheDocument();
    expect(within(activity).getByText('Generating response 1442 · 312 tokens')).toBeInTheDocument();
    expect(within(activity).getByText('wrote game/index.html')).toBeInTheDocument();
    expect(within(activity).queryByText('110 tokens measured')).not.toBeInTheDocument();
    expect(within(activity).getByText('312 tokens generated · 18.3 tok/s')).toBeInTheDocument();
    expect(within(activity).queryByText(/private chain of thought/)).not.toBeInTheDocument();
    expect(within(activity).getAllByText('Harness: worker')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Open in browser' })).toBeInTheDocument();

    const assistantAppend = invokeMock.mock.calls.find(([command, args]) => command === 'append_message' && args?.role === 'assistant');
    expect(JSON.parse(String(assistantAppend?.[1]?.toolCalls))).toMatchObject({
      version: 1,
      activity: expect.arrayContaining([expect.objectContaining({ kind: 'terminal', outcome: 'success' })]),
    });
    await waitFor(() => {
      const runWrite = invokeMock.mock.calls.find(([command]) => command === 'record_terminal_run');
      expect(runWrite?.[1]).toMatchObject({ selectedModel: 'local-model', tokenCount: 312, toolCount: 1 });
      const startedAt = runWrite?.[1]?.startedAt;
      expect(typeof startedAt).toBe('string');
      expect(new Date(String(startedAt)).toISOString()).toBe(startedAt);
    });
  });

  it('restores activity envelopes for every historical assistant turn', async () => {
    invokeMock.mockImplementation(async (command: string, nativeArgs: Record<string, any> = {}) => {
      const nativeValue = nativeMemoryFixture(command, nativeArgs);
      if (nativeValue !== undefined) return Promise.resolve(nativeValue);
      if (command === 'get_session_history') return [
        { id: 'user-1', role: 'user', content: 'first prompt', created_at: '2026-12-06T14:00:00Z', tool_calls: null },
        { id: 'assistant-1', role: 'assistant', content: 'first answer', created_at: '2026-12-06T14:01:00Z', tool_calls: JSON.stringify({ version: 1, activity: [{ kind: 'plan', id: 'event-a', stage: 'Harness', text: 'Harness: first worker', occurredAt: '2026-12-06T14:00:30Z' }] }) },
        { id: 'user-2', role: 'user', content: 'second prompt', created_at: '2026-12-06T14:02:00Z', tool_calls: null },
        { id: 'assistant-2', role: 'assistant', content: 'second answer', created_at: '2026-12-06T14:03:00Z', tool_calls: JSON.stringify({ version: 1, activity: [{ kind: 'plan', id: 'event-b', stage: 'Harness', text: 'Harness: second worker', occurredAt: '2026-12-06T14:02:30Z' }] }) },
      ];
      if (command === 'jarvis_get_session_grants') return { session_id: 'session-1', grants: [] };
      return true;
    });
    render(<ChatPanel {...props} />);

    expect(await screen.findByText('first answer')).toBeInTheDocument();
    const first = screen.getByLabelText('Turn 2 activity');
    const second = screen.getByLabelText('Turn 4 activity');
    fireEvent.click(within(first).getByRole('button', { name: /Activity/ }));
    fireEvent.click(within(second).getByRole('button', { name: /Activity/ }));
    expect(within(first).getByText('Harness: first worker')).toBeInTheDocument();
    expect(within(second).getByText('Harness: second worker')).toBeInTheDocument();
  });
});
