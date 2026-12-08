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
    value: vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  });
  Element.prototype.scrollIntoView = vi.fn();
});

describe('Session work segments', () => {
  it("a work_segment frame renders a divider with the segment number and the model's next step, and the turn stays live across segments", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream' },
    })));
    render(<ChatPanel {...props} />);
    const composer = await screen.findByLabelText('Chat input');
    fireEvent.change(composer, { target: { value: 'Build a browser puzzle' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await screen.findByRole('status', { name: 'Session turn progress' });

    const emit = async (frame: object) => {
      await act(async () => {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
      });
    };
    await emit({ type: 'work_segment', segment: 1, phase: 'start', session_ms_left: 1_200_000, event_id: 'segment-1-start' });
    await emit({ type: 'work_segment', segment: 1, phase: 'review', next: 'Add keyboard controls', reason: 'continue', session_ms_left: 1_100_000, event_id: 'segment-1-review' });
    await emit({ type: 'work_segment', segment: 2, phase: 'start', session_ms_left: 1_000_000, event_id: 'segment-2-start' });

    const activity = screen.getByLabelText('Turn activity');
    fireEvent.click(within(activity).getByRole('button', { name: /Activity/ }));
    expect(within(activity).getByText('Segment 1')).toBeInTheDocument();
    expect(within(activity).getByText('Next (model): Add keyboard controls')).toBeInTheDocument();
    expect(within(activity).getByText('Segment 2')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Session turn progress' })).toBeInTheDocument();

    await emit({ type: 'work_segment', segment: 2, phase: 'end', reason: 'gate_passed', session_ms_left: 900_000, event_id: 'segment-2-end' });
    await emit({ type: 'result', subtype: 'success', result: 'The puzzle is ready.' });
    await act(async () => { controller.close(); });
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Session turn progress' })).not.toBeInTheDocument());
  });
});
