import { nativeMemoryFixture } from './test-native-memory';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeActivityEnvelope } from '../../domain/activity-ledger';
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
    if (command === 'memory_sync_turn') return {
      ...nativeArgs.request,
      scope: { kind: 'agent', agent_id: 'jarvis', project_root: null },
      state: 'unavailable', recall_status: 'unavailable', store_revision: 0,
      terminal_status: null, error_code: null, selected: [], applied_selected_ids: [],
    };
    const nativeValue = nativeMemoryFixture(command, nativeArgs);
    if (nativeValue !== undefined) return Promise.resolve(nativeValue);
    if (command === 'get_session_history') return [];
    if (command === 'jarvis_get_session_grants') return { session_id: 'session-1', grants: [] };
    return true;
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => vi.unstubAllGlobals());

describe('Session work segments', () => {
  it.each([
    { reason: 'gate_passed', label: 'Done', subtype: 'success', answer: 'Verified read-back: reorder.txt.', needsUser: undefined },
    { reason: 'no_progress', label: 'Stopped: no_progress', subtype: 'partial', answer: 'The reorder list is incomplete.', needsUser: undefined },
    { reason: 'user_blocked', label: 'Stopped: user_blocked', subtype: 'partial', answer: 'Waiting for approval.', needsUser: 'Approve the action.' },
  ])("a work_segment frame renders a divider with the segment number and the model's next step, and the turn stays live across segments ($subtype)", async ({ reason, label, subtype, answer, needsUser }) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream' },
    })));
    render(<ChatPanel {...props} />);
    const composer = await screen.findByLabelText('Chat input');
    fireEvent.change(composer, { target: { value: 'Write reorder.txt listing items at 5 or under from stock.csv.' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await screen.findByRole('status', { name: 'Session turn progress' });

    const emit = async (frame: object) => {
      await act(async () => {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
      });
    };
    await emit({ type: 'work_segment', segment: 1, phase: 'start', session_ms_left: 1_200_000, event_id: 'segment-1-start' });
    await emit({ type: 'work_segment', segment: 1, phase: 'review', next: 'Write reorder.txt now', reason: 'continue', needs_user: needsUser, session_ms_left: 1_100_000, event_id: 'segment-1-review' });
    await emit({ type: 'work_segment', segment: 2, phase: 'start', session_ms_left: 1_000_000, event_id: 'segment-2-start' });

    const activity = screen.getByLabelText('Turn activity');
    fireEvent.click(within(activity).getByRole('button', { name: /Activity/ }));
    expect(within(activity).getByText('Segment 1')).toBeInTheDocument();
    expect(within(activity).getByText('Next (model): Write reorder.txt now')).toBeInTheDocument();
    expect(within(activity).getByText('Segment 2')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Session turn progress' })).toBeInTheDocument();
    const assistantAppends = () => invokeMock.mock.calls.filter(([command, args]) =>
      command === 'append_message' && args?.role === 'assistant');
    expect(assistantAppends()).toHaveLength(0);

    await emit({ type: 'work_segment', segment: 2, phase: 'end', reason, needs_user: needsUser, session_ms_left: 900_000, event_id: 'segment-2-end' });
    expect(within(activity).getByText(label)).toBeInTheDocument();
    if (needsUser) expect(within(activity).getAllByText("Needs you (model's words): Approve the action.")).toHaveLength(2);
    expect(screen.getByRole('status', { name: 'Session turn progress' })).toBeInTheDocument();
    await emit({ type: 'result', subtype, result: answer });
    await act(async () => { controller.close(); });
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Session turn progress' })).not.toBeInTheDocument());
    await waitFor(() => expect(assistantAppends()).toEqual([
      ['append_message', expect.objectContaining({ role: 'assistant', content: answer })],
    ]));
    expect(decodeActivityEnvelope(assistantAppends()[0]![1].toolCalls)?.items.filter(item => item.kind === 'work_segment')).toEqual([
      expect.objectContaining({ phase: 'start', segment: 1 }),
      expect.objectContaining({ phase: 'review', segment: 1, next: 'Write reorder.txt now', ...(needsUser ? { needsUser } : {}) }),
      expect.objectContaining({ phase: 'start', segment: 2 }),
      expect.objectContaining({ phase: 'end', segment: 2, reason, ...(needsUser ? { needsUser } : {}) }),
    ]);
  });
});
