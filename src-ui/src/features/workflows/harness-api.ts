import { bunFetch } from '../../lib/bun-origin';

// Wire types live here so src-ui tsc does not compile server-jarvis (node:crypto, bun:sqlite).
export type HarnessPurpose = 'bug_fix' | 'feature' | 'generic_audit' | 'release_prep';
export type HarnessTemplateFamily = 'typescript_node' | 'rust_cargo' | 'generic_audit' | 'release_prep';
export interface HarnessGuides {
  rules: string[];
  brief_template: string;
  skills: string[];
  references: string[];
  banned_defaults: string[];
}
export interface HarnessSensor {
  id: string;
  kind: 'command' | 'unavailable';
  command_id?: string;
  args: string[];
  timeout_ms: number;
  zero_threshold: number;
  failure_message: string;
  required: boolean;
  baseline?: number;
}
export interface HarnessManifest {
  schema_version: 1;
  id: string;
  project_root: string;
  project_kind: string;
  purpose: HarnessPurpose;
  template_family: HarnessTemplateFamily;
  guides: HarnessGuides;
  maker_agent_id: string;
  checker: { enabled: boolean; agent_id: string; rubric: string };
  sensors: HarnessSensor[];
  loop: { max_rounds: number; abort_on_no_progress: boolean };
  approval: { required_for_new_commands: boolean };
  /** Optional per-run spend cap in US dollars; absent means no spend cap. */
  max_cost_usd?: number;
}
export interface HarnessSensorResult {
  id: string;
  run_id: string;
  round_id: string;
  sensor_id: string;
  status: 'passed' | 'failed' | 'not_applicable';
  counter?: number | null;
  exit_code?: number | null;
  stdout: string;
  stdout_truncated: boolean;
  stderr: string;
  stderr_truncated: boolean;
  created_at: string;
}
export interface HarnessRun {
  id: string;
  project_root: string;
  manifest_id: string;
  manifest_hash: string;
  status: string;
  /** Spend reported by the delegate for this run, in US dollars. */
  cost_usd?: number;
  created_at: string;
  rounds: Array<{ id: string; run_id: string; round_number: number; counter_vector: Record<string, number | null | 'not_applicable'>; created_at: string; sensor_results: HarnessSensorResult[] }>;
  events: Array<{ id: string; run_id: string; event_type: string; payload: unknown; created_at: string }>;
}

export interface SavedHarnessManifest {
  manifest: HarnessManifest;
  revision: number;
  manifest_hash: string;
}
export interface HarnessTemplateSummary {
  id: string;
  project_kind: string;
  purpose: HarnessPurpose;
  template_family: HarnessTemplateFamily;
  guides: HarnessManifest['guides'];
  maker_agent_id: string;
  checker: HarnessManifest['checker'];
  sensors: HarnessManifest['sensors'];
  loop: HarnessManifest['loop'];
  approval: HarnessManifest['approval'];
}

export interface HarnessApprovalCommand {
  command_id: string;
  decision: 'approved' | 'denied' | null;
}

export interface HarnessApprovals {
  manifest_hash: string;
  commands: HarnessApprovalCommand[];
}

export type HarnessApiErrorCode =
  | 'stale_revision'
  | 'run_not_running'
  | 'harness_execution_unavailable'
  | 'unknown_project_root'
  | 'http_error';
export class HarnessApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: HarnessApiErrorCode) {
    super(message);
    this.name = 'HarnessApiError';
  }

  /**
   * Whether the server classified this failure as "no such run for this project".
   * That reason arrives only as the rejection text, so it is decided here, next to
   * the field that holds it, rather than at a render site: a surface branches on
   * the classified reason and never reads the raw text itself.
   */
  isRunNotFound(): boolean {
    return this.message === 'run_not_found';
  }

  /**
   * Whether the server refused a cancel because the run it names is not active
   * on it. This is a real answer about the run, not a failed request: the panel
   * re-reads the run instead of claiming a cancel it did not get.
   */
  isRunNotRunning(): boolean {
    return this.code === 'run_not_running';
  }

  /**
   * Whether the server has no harness execution wired into it yet. Its start
   * route answers this before it creates anything, so the panel renders it as
   * "this server cannot start a harness yet" and never as a run.
   */
  isExecutionUnavailable(): boolean {
    return this.code === 'harness_execution_unavailable';
  }

  isUnknownProjectRoot(): boolean {
    return this.code === 'unknown_project_root';
  }

  /**
   * Authored copy for a refused request. The server's text only picks the
   * sentence and is never rendered itself (read-error-guard); an unrecognised
   * short code is named so it can be looked up.
   */
  refusalCopy(): string {
    const reason = this.message;
    const known: Record<string, string> = {
      unknown_project_root: 'This folder is not allowed yet.',
      invalid_manifest: 'This recipe is not valid.',
      manifest_not_found: 'The server no longer has this manifest. Refresh and pick it again.',
      manifest_hash_mismatch: 'The manifest changed since it was loaded. Refresh, then try again.',
      unknown_command: 'The server does not know this check command.',
      template_not_found: 'The server no longer has this template.',
      run_not_found: 'The server has no record of this run.',
      run_not_running: 'This run is no longer running.',
      run_settlement_failed: 'The run did not stop cleanly. Refresh to see its state.',
      harness_execution_unavailable: 'This server cannot start harness runs.',
    };
    if (Object.hasOwn(known, reason)) return known[reason];
    if (/same model family|checker agent must differ/.test(reason)) {
      return 'The checker and the maker use the same model. Turn the independent checker off for this recipe.';
    }
    if (reason.includes('missing a value for placeholder')) return 'A run input is missing. Fill every box and try again.';
    if (reason.includes('Stale manifest revision')) return 'A newer revision was saved. Refresh and try again.';
    if (reason.includes('Invalid harness manifest')) return known.invalid_manifest;
    const code = /^[a-z_]{1,60}$/.test(reason) ? `, ${reason}` : '';
    return `The server refused the request (HTTP ${this.status}${code}).`;
  }
}

/**
 * Route-specific refusal names arrive as the rejection text. Classify them here
 * so a surface branches on the classified reason, not on the raw message and not
 * on the status alone: 409 is a stale manifest revision on a manifest write and
 * a settled run on a cancel.
 */
function classifyHttpError(status: number, detail: string): HarnessApiErrorCode {
  if (detail === 'harness_execution_unavailable') return 'harness_execution_unavailable';
  if (detail === 'run_not_running') return 'run_not_running';
  if (detail === 'unknown_project_root') return 'unknown_project_root';
  return status === 409 ? 'stale_revision' : 'http_error';
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await bunFetch(path, {
    ...init,
    headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers },
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = typeof payload === 'object' && payload !== null && 'error' in payload && typeof payload.error === 'string'
      ? payload.error : `Harness request failed (${response.status})`;
    throw new HarnessApiError(detail, response.status, classifyHttpError(response.status, detail));
  }
  return payload as T;
}

function rootQuery(projectRoot: string): string {
  return `project_root=${encodeURIComponent(projectRoot)}`;
}

export const harnessApi = {
  async listTemplates(): Promise<HarnessTemplateSummary[]> {
    return (await request<{ templates: HarnessTemplateSummary[] }>('/harness/templates')).templates;
  },
  async resolveProjectRoot(root: string): Promise<string> {
    return (await request<{ project_root: string }>('/harness/projects/resolve', {
      method: 'POST', body: JSON.stringify({ root }),
    })).project_root;
  },
  async listManifests(projectRoot: string): Promise<SavedHarnessManifest[]> {
    return (await request<{ manifests: SavedHarnessManifest[] }>(`/harness/manifests?${rootQuery(projectRoot)}`)).manifests;
  },
  async getManifest(projectRoot: string, id: string): Promise<SavedHarnessManifest> {
    return request<SavedHarnessManifest>(`/harness/manifests/${encodeURIComponent(id)}?${rootQuery(projectRoot)}`);
  },
  async createManifest(manifest: HarnessManifest): Promise<SavedHarnessManifest> {
    return request('/harness/manifests', { method: 'POST', body: JSON.stringify({ manifest, expected_revision: 0 }) });
  },
  async updateManifest(manifest: HarnessManifest, expectedRevision: number): Promise<SavedHarnessManifest> {
    return request(`/harness/manifests/${encodeURIComponent(manifest.id)}`, {
      method: 'PUT', body: JSON.stringify({ manifest, expected_revision: expectedRevision }),
    });
  },
  async createFromTemplate(templateId: string, projectRoot: string): Promise<SavedHarnessManifest> {
    return request('/harness/manifests/from-template', {
      method: 'POST', body: JSON.stringify({ template_id: templateId, project_root: projectRoot, expected_revision: 0 }),
    });
  },
  async listApprovals(projectRoot: string, manifestId: string): Promise<HarnessApprovals> {
    const query = new URLSearchParams({ project_root: projectRoot, manifest_id: manifestId });
    return request<HarnessApprovals>(`/harness/approvals?${query.toString()}`);
  },
  async setApproval(input: { projectRoot: string; manifestId: string; manifestHash: string; commandId: string; decision: 'approved' | 'denied' }): Promise<{
    approval: { command_id: string; manifest_hash: string; decision: 'approved' | 'denied' };
  }> {
    return request<{ approval: { command_id: string; manifest_hash: string; decision: 'approved' | 'denied' } }>('/harness/approvals', {
      method: 'POST',
      body: JSON.stringify({ project_root: input.projectRoot, manifest_id: input.manifestId,
        manifest_hash: input.manifestHash, command_id: input.commandId, decision: input.decision }),
    });
  },
  async listRuns(projectRoot: string): Promise<HarnessRun[]> {
    return (await request<{ runs: HarnessRun[] }>(`/harness/runs?${rootQuery(projectRoot)}`)).runs;
  },
  async getRun(projectRoot: string, id: string): Promise<HarnessRun> {
    return (await request<{ run: HarnessRun }>(`/harness/runs/${encodeURIComponent(id)}?${rootQuery(projectRoot)}`)).run;
  },
  /**
   * Starts a run from a saved manifest. The server resolves the id against the
   * project root and answers only the new run's id (202); the panel then reads
   * every round and event back through `getRun`, so nothing here is invented.
   */
  async startRun(input: { projectRoot: string; manifestId: string; briefValues: Record<string, string> }): Promise<{ run_id: string }> {
    return request<{ run_id: string }>('/harness/runs', {
      method: 'POST',
      body: JSON.stringify({ project_root: input.projectRoot, manifest_id: input.manifestId, brief_values: input.briefValues }),
    });
  },
  /** Cancels an active run. The server answers once the run has settled. */
  async cancelRun(projectRoot: string, id: string): Promise<{ run_id: string; stop_reason: string }> {
    return request<{ run_id: string; stop_reason: string }>(
      `/harness/runs/${encodeURIComponent(id)}/cancel`,
      { method: 'POST', body: JSON.stringify({ project_root: projectRoot }) },
    );
  },
  async previewGuides(input: { project_root: string; manifest_id?: string; manifest?: HarnessManifest; role?: 'maker' | 'checker'; brief_values?: Record<string, string> }): Promise<{
    guides_rendered: true; text: string; truncated: boolean; provenance: string[];
  }> {
    return request('/harness/guides/preview', { method: 'POST', body: JSON.stringify(input) });
  },
};

