import type { CaptureReceipt, CaptureStateView } from '../../domain/memory-capture-state';

function blockedReason(reasonCode: string | null): string {
  switch (reasonCode) {
    case 'invalid_payload':
      return 'the content may contain a secret or exceed the memory size limit.';
    case 'invalid_provenance':
      return 'the original user message could not be verified.';
    default:
      return 'the content did not pass memory safety checks.';
  }
}

function pendingReason(reasonCode: string | null): string {
  switch (reasonCode) {
    case 'task_instruction':
      return 'this is a task reminder, not a durable memory fact.';
    case 'recollection_question':
      return 'this asks about a recollection rather than stating a fact to save.';
    case 'quoted_directive':
      return 'quoted text is not treated as an instruction to save.';
    case 'hypothetical_directive':
      return 'the statement is hypothetical rather than a current fact.';
    case 'empty_payload':
      return 'no fact was provided.';
    case 'multiple_directives':
      return 'only one memory request can be handled in a message.';
    case 'vague_assent':
    case 'ambiguous_directive':
    case 'malformed_directive':
    default:
      return 'the request was not clear enough to capture.';
  }
}

export function formatMemoryCaptureNotice(
  receipt: CaptureReceipt | null,
  state: CaptureStateView,
): string | null {
  const refused = receipt?.operations.find(operation => operation.status === 'blocked');
  if (refused) return `Not saved: ${blockedReason(refused.reason_code)}`;

  const pending = receipt?.operations.find(operation => operation.status === 'pending');
  if (pending) return `Not saved: ${pendingReason(pending.reason_code)}`;

  if (state.state === 'saved') {
    if (!receipt || receipt.saved_count === 0) {
      return 'Memory capture could not be confirmed; no save was confirmed.';
    }
    return receipt.operations.some(operation => operation.status === 'corrected')
      ? 'Memory updated.'
      : 'Saved to memory.';
  }

  if (receipt?.operations.some(operation => operation.status === 'forgotten')) {
    return 'Memory forgotten.';
  }

  if (state.state === 'pending') return 'Memory capture is still pending; no result is available yet.';
  if (state.state === 'failed') return 'Memory capture could not be confirmed; no save was confirmed.';
  return null;
}

export function MemoryCaptureReceiptNotice({
  receipt,
  state,
}: {
  receipt: CaptureReceipt | null;
  state: CaptureStateView;
}) {
  const message = formatMemoryCaptureNotice(receipt, state);
  if (!message) return null;

  return (
    <div
      role="status"
      aria-label="Memory capture result"
      className="rounded-md border border-line bg-sunken/60 px-3 py-2 text-[12px] leading-relaxed text-ink-2"
    >
      {message}
    </div>
  );
}
