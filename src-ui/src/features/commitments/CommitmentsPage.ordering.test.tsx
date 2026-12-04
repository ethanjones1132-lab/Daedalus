import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../design';
import CommitmentsPage from './CommitmentsPage';
const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const a = { id: 'a', text: 'Alpha', status: 'open', due: null, created_at: '', completed_at: null, agent_id: null };
const b = { ...a, id: 'b', text: 'Beta' };
const row = (text: string) => within(screen.getByText(text).closest('li')!);
async function confirmDelete(text: string) {
  fireEvent.click(row(text).getByRole('button', { name: 'Delete' }));
  // The dialog only exists once the click above has rendered, so confirm in its own act.
  await act(async () => {
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete commitment' }));
  });
}
afterEach(cleanup);

it('ignores an obsolete failed read after another row reconciles both writes', async () => {
  invokeMock.mockReset().mockResolvedValue([a, b]);
  render(<ToastProvider><CommitmentsPage /></ToastProvider>);
  await screen.findByText(a.text);
  const older = deferred<unknown[]>();
  invokeMock.mockResolvedValueOnce(true).mockReturnValueOnce(older.promise);
  await confirmDelete(a.text);
  invokeMock.mockResolvedValueOnce(true).mockResolvedValueOnce([]);
  await confirmDelete(b.text);
  await act(async () => older.reject(new Error('obsolete private failure')));
  expect(screen.getByText('Nothing here.')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('keeps an inconsistent post-write snapshot locked and never repeats the write on retry', async () => {
  invokeMock.mockReset().mockResolvedValue([a]);
  render(<ToastProvider><CommitmentsPage /></ToastProvider>);
  await screen.findByText(a.text);
  invokeMock.mockResolvedValueOnce(true).mockResolvedValueOnce([a]);
  await confirmDelete(a.text);
  expect(row(a.text).getByRole('alert')).toHaveTextContent('does not confirm');
  fireEvent.click(row(a.text).getByRole('button', { name: 'Complete' }));
  invokeMock.mockResolvedValueOnce([]);
  await act(async () => fireEvent.click(row(a.text).getByRole('button', { name: 'Retry' })));
  expect(invokeMock.mock.calls.filter(([cmd]) => cmd !== 'get_commitments')).toEqual([['delete_commitment', { id: 'a' }]]);
  expect(screen.getByText('Nothing here.')).toBeInTheDocument();
});

it('does not treat a false write result as confirmation', async () => {
  invokeMock.mockReset().mockResolvedValue([a]);
  render(<ToastProvider><CommitmentsPage /></ToastProvider>);
  await screen.findByText(a.text);
  invokeMock.mockResolvedValueOnce(false);
  await act(async () => fireEvent.click(row(a.text).getByRole('button', { name: 'Complete' })));
  expect(row(a.text).getByRole('alert')).toHaveTextContent('Could not complete');
  expect(screen.queryByText('Marked complete')).not.toBeInTheDocument();
  expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'get_commitments')).toHaveLength(1);
});
