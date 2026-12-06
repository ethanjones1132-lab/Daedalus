import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JarvisMessage } from '../../domain/types';
import { TurnMessage } from './TurnMessage';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn(async () => true) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

beforeEach(() => invokeMock.mockClear());

function partialMessage(errorCode?: string): JarvisMessage {
  return {
    role: 'assistant',
    content: 'The answer.',
    isStreaming: false,
    terminalOutcome: 'partial',
    ...(errorCode ? { errorCode } : {}),
  };
}

describe('TurnMessage partial reason reporting', () => {
  it('says the reason was not reported when a partial result carries no code', () => {
    // Audit item 2: the client used to invent `inference_partial` for this
    // case; it now reports the absence of a reason instead of showing nothing.
    render(<TurnMessage message={partialMessage()} index={0} />);

    const badge = screen.getByLabelText('Partial result');
    expect(badge).toHaveTextContent('partial');
    expect(badge).toHaveTextContent('reason not reported');
  });

  it('shows the completion-policy reason when the frame had no code', () => {
    render(<TurnMessage message={{ ...partialMessage(), terminalReason: 'write_unverified' }} index={2} />);

    const badge = screen.getByLabelText('Partial result');
    expect(badge).toHaveTextContent('the write could not be verified');
    expect(badge).not.toHaveTextContent('reason not reported');
  });

  it('shows the server-reported code instead of the fallback text', () => {
    render(<TurnMessage message={partialMessage('upstream_stage_failed')} index={1} />);

    const badge = screen.getByLabelText('Partial result');
    expect(badge).toHaveTextContent('partial');
    expect(badge).toHaveTextContent('upstream_stage_failed');
    expect(badge).not.toHaveTextContent('reason not reported');
  });
});

describe('TurnMessage live output and HTML artifact action', () => {
  it('keeps the assistant report visible when a worker status is also present', () => {
    render(<TurnMessage
      message={{ role: 'assistant', content: 'The game is ready to play.', isStreaming: true }}
      index={1}
      streamStatus="Finished worker"
    />);

    expect(screen.getByText('The game is ready to play.')).toBeInTheDocument();
    expect(screen.queryByText('Finished worker')).not.toBeInTheDocument();
  });

  it('opens a validated relative HTML artifact and preserves the report on failure', async () => {
    invokeMock.mockRejectedValueOnce(new Error('native launch unavailable'));
    render(<TurnMessage
      message={{ role: 'assistant', content: 'The game is ready to play.', isStreaming: false }}
      index={1}
      artifactPath="game/index.html"
      sessionId="session-1"
    />);

    fireEvent.click(screen.getByRole('button', { name: 'Open in browser' }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('open_session_html', {
      sessionId: 'session-1',
      relativePath: 'game/index.html',
    }));
    expect(await screen.findByRole('status')).toHaveTextContent('Could not open this artifact. The report is still available above.');
    expect(screen.getByText('The game is ready to play.')).toBeInTheDocument();
  });

  it('does not offer absolute or parent-traversal HTML paths', () => {
    render(<TurnMessage
      message={{ role: 'assistant', content: 'The game is ready to play.', isStreaming: false }}
      index={1}
      artifactPath="../outside/index.html"
      sessionId="session-1"
    />);
    expect(screen.queryByRole('button', { name: 'Open in browser' })).not.toBeInTheDocument();
  });
});
