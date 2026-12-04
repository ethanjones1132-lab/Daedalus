import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import GoalsView from './GoalsView';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

const goalId = 'goal-cancel-test';
const objective = 'Finish the test goal';
let goalStatus = 'pending';

function currentGoal() {
  return {
    id: goalId,
    objective,
    status: goalStatus,
    agent_id: 'jarvis',
    project_root: null,
    objective_authority: 'user_statement',
    created_at: '2026-12-04T00:00:00.000Z',
    updated_at: '2026-12-04T00:00:00.000Z',
  };
}

function currentDetail() {
  return {
    goal: currentGoal(),
    criteria: [{ id: 'criterion-1', goal_id: goalId, ordinal: 0, text: 'The goal is cancelled on request.', authority: 'user_statement', created_at: '2026-12-04T00:00:00.000Z' }],
    links: [],
    events: [],
  };
}

describe('goal cancellation confirmation', () => {
  beforeEach(() => {
    goalStatus = 'pending';
    invokeMock.mockImplementation((command: string, args?: Record<string, unknown>) => {
      if (command === 'goal_list') return Promise.resolve([currentGoal()]);
      if (command === 'goal_get') return Promise.resolve(currentDetail());
      if (command === 'goal_run_progress') return Promise.resolve([]);
      if (command === 'list_cron_jobs' || command === 'get_in_flight_cron_jobs') return Promise.resolve([]);
      if (command === 'get_commitments' || command === 'goal_links_list') return Promise.resolve([]);
      if (command === 'list_trusted_acceptance_manifests') return Promise.resolve([]);
      if (command === 'get_action_registry_bucket') return Promise.resolve({ actions: [] });
      if (command === 'goal_transition') {
        goalStatus = String(args?.toStatus ?? 'pending');
        return Promise.resolve(currentDetail());
      }
      return Promise.resolve([]);
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('confirms cancellation before transitioning and refreshes the displayed state', async () => {
    render(<GoalsView />);
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(objective) }));

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel goal' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cancel goal "' + objective + '"?' });
    expect(invokeMock.mock.calls.filter(([command]) => command === 'goal_transition')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /^cancelled$/i })).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel goal' }));
    await waitFor(() => {
      expect(invokeMock.mock.calls.filter(([command]) => command === 'goal_transition')).toHaveLength(1);
      expect(invokeMock.mock.calls.find(([command]) => command === 'goal_transition')).toEqual([
        'goal_transition',
        { id: goalId, toStatus: 'cancelled' },
      ]);
    });
    const goalRow = screen.getByRole('button', { name: new RegExp(objective) });
    expect(await within(goalRow).findByText('cancelled')).toBeInTheDocument();
  });
});
