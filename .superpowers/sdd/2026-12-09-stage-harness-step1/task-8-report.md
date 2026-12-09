# Task 8 — `run_check` tool report

## Implemented

- Added `createRunCheckTool` and `renderRecord` in `server-jarvis/src/harness/stages/run-check-tool.ts`.
- Contract checks bypass approval only when the current session grant lists the command and `classifyCommand` marks its argv allowlisted. Browser checks run through the supplied browser callback. Offered library checks run without prompting when a session grant exists. Ad-hoc command strings are split with double-quote support, always require owner approval, and use `checkId: "adhoc"`.
- Denials return `command_denied` with `ok: false`; completed checks return `ok: true` even for failed experiment records. Rendering uses `renderLocated`, shows the bounded tail when there are no located errors, and caps output at 2,500 characters.
- Added optional `extraTools` to maker-tool options and `HarnessMakerInput`; the tools are appended after standard tools and passed through `execution.ts`.
- `stages/grant.ts` was present; imported its `ApprovalRequest` type.
- The brief did not prescribe an ad-hoc timeout. Used 180,000 ms, matching the existing experiment/check default.

## Tests

All commands ran from `server-jarvis/`.

### TDD RED

Command: `bun test src/harness/stages/run-check-tool.test.ts`

Output:

```text
error: Cannot find module './run-check-tool' from '.../stages/run-check-tool.test.ts'
0 pass
1 fail
1 error
```

### TDD GREEN and final checks

- `bun test src/harness/stages/run-check-tool.test.ts` — **9 pass, 0 fail, 23 expect() calls**.
- `bun test src/harness/maker-tools.test.ts` — **16 pass, 0 fail, 2 snapshots, 81 expect() calls**.
- `bun run typecheck` — **PASS** (`tsc --noEmit`, exit 0).
- `git diff --check` — **PASS**, no output (exit 0).

## Files changed

- `.superpowers/sdd/2026-12-09-stage-harness-step1/task-8-report.md` (this report)
- `server-jarvis/src/harness/stages/run-check-tool.ts` (new)
- `server-jarvis/src/harness/stages/run-check-tool.test.ts` (new)
- `server-jarvis/src/harness/maker-tools.ts`
- `server-jarvis/src/harness/controller.ts`
- `server-jarvis/src/harness/execution.ts`

## Self-review

- Reviewed the implementation and integration diff against base `ab15410`.
- `WRITE_DENIALS` was not changed; `command_denied` was not added to it.
- The maker's existing tool list stays unchanged when `extraTools` is omitted; extra tools are last when supplied.
- No unrelated files or existing user changes were present. No further concerns beyond the unspecified ad-hoc timeout noted above.
