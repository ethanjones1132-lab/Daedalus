import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HarnessApiError, harnessApi } from './harness-api';

const { bunFetch } = vi.hoisted(() => ({ bunFetch: vi.fn() }));
vi.mock('../../lib/bun-origin', () => ({ bunFetch }));

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe('harness api run controls', () => {
  beforeEach(() => {
    bunFetch.mockReset();
  });

  it('posts the selected manifest id and brief values so the server starts a run from it', async () => {
    bunFetch.mockResolvedValue(jsonResponse(202, { run_id: 'run-9' }));

    await expect(harnessApi.startRun({ projectRoot: 'C:/projects/one', manifestId: 'manifest-1', briefValues: { task: 'Fix login' } }))
      .resolves.toEqual({ run_id: 'run-9' });

    expect(bunFetch).toHaveBeenCalledWith('/harness/runs', {
      method: 'POST',
      body: JSON.stringify({ project_root: 'C:/projects/one', manifest_id: 'manifest-1', brief_values: { task: 'Fix login' } }),
      headers: { 'Content-Type': 'application/json' },
    });
  });

  it('reads approvals for a project and manifest', async () => {
    const response = { manifest_hash: 'hash-1', commands: [{ command_id: 'tests', decision: null }] };
    bunFetch.mockResolvedValue(jsonResponse(200, response));

    await expect(harnessApi.listApprovals('C:/projects/one', 'manifest-1')).resolves.toEqual(response);
    expect(bunFetch).toHaveBeenCalledWith(
      '/harness/approvals?project_root=C%3A%2Fprojects%2Fone&manifest_id=manifest-1',
      { headers: {} },
    );
  });

  it('creates a manifest from a project-root template with the initial revision', async () => {
    const saved = { revision: 1, manifest_hash: 'hash-1', manifest: {} };
    bunFetch.mockResolvedValue(jsonResponse(201, saved));

    await expect(harnessApi.createFromTemplate('template-1', 'C:/projects/one')).resolves.toEqual(saved);

    expect(bunFetch).toHaveBeenCalledWith('/harness/manifests/from-template', {
      method: 'POST',
      body: JSON.stringify({ template_id: 'template-1', project_root: 'C:/projects/one', expected_revision: 0 }),
      headers: { 'Content-Type': 'application/json' },
    });
  });

  it('records only the explicit approval decision with the saved manifest hash', async () => {
    bunFetch.mockResolvedValue(jsonResponse(201, { approval: { decision: 'approved' } }));

    await harnessApi.setApproval({ projectRoot: 'C:/projects/one', manifestId: 'manifest-1',
      manifestHash: 'hash-1', commandId: 'tests', decision: 'approved' });

    expect(bunFetch).toHaveBeenCalledWith('/harness/approvals', {
      method: 'POST',
      body: JSON.stringify({ project_root: 'C:/projects/one', manifest_id: 'manifest-1',
        manifest_hash: 'hash-1', command_id: 'tests', decision: 'approved' }),
      headers: { 'Content-Type': 'application/json' },
    });
  });

  it('classifies the refused project root so the page can give the registration instruction', async () => {
    bunFetch.mockResolvedValue(jsonResponse(404, { error: 'unknown_project_root' }));
    const error = await harnessApi.resolveProjectRoot('C:/outside').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HarnessApiError);
    expect((error as HarnessApiError).isUnknownProjectRoot()).toBe(true);
  });

  it('classifies a server without execution as unavailable instead of a failed start', async () => {
    bunFetch.mockResolvedValue(jsonResponse(503, { error: 'harness_execution_unavailable' }));

    const error = await harnessApi.startRun({ projectRoot: 'C:/projects/one', manifestId: 'manifest-1', briefValues: {} })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HarnessApiError);
    expect((error as HarnessApiError).isExecutionUnavailable()).toBe(true);
    expect((error as HarnessApiError).isRunNotFound()).toBe(false);
  });

  it('posts cancel to the run cancel route and returns the stop reason', async () => {
    bunFetch.mockResolvedValue(jsonResponse(200, { run_id: 'run-9', stop_reason: 'cancelled' }));

    await expect(harnessApi.cancelRun('C:/projects/one', 'run-9'))
      .resolves.toEqual({ run_id: 'run-9', stop_reason: 'cancelled' });

    expect(bunFetch).toHaveBeenCalledWith(
      '/harness/runs/run-9/cancel',
      { method: 'POST', body: JSON.stringify({ project_root: 'C:/projects/one' }), headers: { 'Content-Type': 'application/json' } },
    );
  });

  it('keeps run_not_running distinct from a stale manifest revision', async () => {
    bunFetch.mockResolvedValue(jsonResponse(409, { error: 'run_not_running' }));

    const error = await harnessApi.cancelRun('C:/projects/one', 'run-9').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HarnessApiError);
    expect((error as HarnessApiError).code).toBe('run_not_running');
    expect((error as HarnessApiError).isRunNotRunning()).toBe(true);
    expect((error as HarnessApiError).code).not.toBe('stale_revision');
  });
});
