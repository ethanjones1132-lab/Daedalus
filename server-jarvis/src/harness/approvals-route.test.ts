import { expect, test } from "bun:test";
import { handleHarnessRequest } from "./routes";
import { HarnessStore } from "./store";
import type { HarnessManifest } from "./manifest";

const ROOT = "/known/project";

function manifest(): HarnessManifest {
  return {
    schema_version: 1, id: "approvals", project_root: ROOT, project_kind: "typescript_node",
    purpose: "bug_fix", template_family: "typescript_node",
    guides: { rules: [], brief_template: "", skills: [], references: [], banned_defaults: [] },
    maker_agent_id: "maker", checker: { enabled: true, agent_id: "checker", rubric: "Review" },
    sensors: [
      { id: "typecheck", kind: "command", command_id: "bun_typecheck", args: [], timeout_ms: 1000,
        zero_threshold: 0, failure_message: "must pass", required: true },
      { id: "lint", kind: "command", command_id: "bun_typecheck", args: [], timeout_ms: 1000,
        zero_threshold: 0, failure_message: "must pass", required: false },
      { id: "review", kind: "unavailable", args: [], timeout_ms: 1000,
        zero_threshold: 0, failure_message: "manual review", required: false },
    ],
    loop: { max_rounds: 3, abort_on_no_progress: true }, approval: { required_for_new_commands: true },
  };
}

test("GET /harness/approvals returns exact per-command decisions for the current manifest hash", async () => {
  const store = new HarnessStore({ dbPath: ":memory:" });
  const saved = store.saveManifest(manifest(), 0);
  store.recordApproval({ command_id: "bun_typecheck", project_root: ROOT, manifest_hash: saved.manifest_hash, decision: "approved" });
  store.recordApproval({ command_id: "bun_typecheck", project_root: ROOT, manifest_hash: saved.manifest_hash, decision: "denied" });
  const request = (path: string) => handleHarnessRequest(new Request(`http://local${path}`), {
    store, resolveKnownProjectRoot: (root) => root === ROOT ? ROOT : null,
  });

  const response = await request(`/harness/approvals?project_root=${encodeURIComponent(ROOT)}&manifest_id=approvals`);
  expect(await response?.json()).toEqual({
    manifest_hash: saved.manifest_hash,
    commands: [
      { command_id: "bun_typecheck", decision: "denied" },
      { command_id: "bun_typecheck", decision: "denied" },
    ],
  });
  expect((await request("/harness/approvals?project_root=%2Funknown&manifest_id=approvals"))?.status).toBe(404);
  expect((await request(`/harness/approvals?project_root=${encodeURIComponent(ROOT)}&manifest_id=missing`))?.status).toBe(404);
  expect((await request(`/harness/approvals?project_root=${encodeURIComponent(ROOT)}`))?.status).toBe(400);
});
