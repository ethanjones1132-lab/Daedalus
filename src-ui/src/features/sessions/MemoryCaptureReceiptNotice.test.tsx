import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { CaptureReceipt, CaptureStateView } from '../../domain/memory-capture-state';
import { MemoryCaptureReceiptNotice } from './MemoryCaptureReceiptNotice';

function receipt(status: 'saved' | 'blocked', reasonCode: string | null = null): CaptureReceipt {
  return {
    turn_id: 'turn-1',
    session_id: 'session-1',
    terminal_status: 'completed',
    operations: [{
      operation_id: 'turn/turn-1/user/0',
      status,
      memory_id: status === 'saved' ? 'memory-1' : null,
      replacement_id: null,
      reason_code: reasonCode,
    }],
    store_revision: 1,
    continuity_revision: 0,
    saved_count: status === 'saved' ? 1 : 0,
    pending_count: 0,
  };
}

describe('MemoryCaptureReceiptNotice', () => {
  it('shows saved only when the native receipt confirms a saved item', () => {
    const state: CaptureStateView = { state: 'saved', savedCount: 1 };
    render(<MemoryCaptureReceiptNotice receipt={receipt('saved')} state={state} />);

    expect(screen.getByRole('status', { name: 'Memory capture result' })).toHaveTextContent('Saved to memory.');
  });

  it('explains a native refusal in plain words without exposing raw error text', () => {
    const state: CaptureStateView = { state: 'failed', savedCount: 0 };
    render(<MemoryCaptureReceiptNotice receipt={receipt('blocked', 'invalid_payload')} state={state} />);

    const notice = screen.getByRole('status', { name: 'Memory capture result' });
    expect(notice).toHaveTextContent('Not saved: the content may contain a secret or exceed the memory size limit.');
    expect(notice.textContent).not.toContain('invalid_payload');
  });

  it('does not claim a save when the native receipt is missing', () => {
    const state: CaptureStateView = { state: 'saved', savedCount: 1 };
    render(<MemoryCaptureReceiptNotice receipt={null} state={state} />);

    expect(screen.queryByText('Saved to memory.')).not.toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Memory capture result' })).toHaveTextContent(
      'Memory capture could not be confirmed; no save was confirmed.',
    );
  });
});
