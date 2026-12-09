# Phase 0: Quick Fixes in Today's Engine, Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Land the cheap, high-value fixes from the 2026-12-08 failure catalogue in today's selector engine, behind two flags, and measure them with stage probes on absolute outcomes before the stage machine is built.

**Architecture:**
- **Opt-in by flag.** Every behaviour change is gated by `quickFixes` or `midWorkChecks` in `SelectorTrialFlags`, following that file's existing rule: "independent switches so each rollout can be measured and disabled on its own". Both default to off.
- **The F1 ownership fix is unflagged:** it is a pure data bug.
- **Measurement.** A probe kit (runner, scorer, replays) drives the real server code headless against the live model. It compares flags off with flags on, on outcomes both arms can produce.

**Tech Stack:** Bun + TypeScript (`server-jarvis`), `bun test`, SQLite via `bun:sqlite`, llama.cpp with strict `json_schema` decoding.

**Spec:** `docs/superpowers/specs/2026-12-09-stage-harness-design.md`, section 8, Step 0 (revised 2026-12-09). Failure IDs (A1, B5, …) refer to `docs/superpowers/plans/2026-12-08-qwen4-failure-modes.md`. The deferred stage-engine plan `2026-12-09-stage-harness-group1.md` is the reference for Step 1. Several modules here (located errors, the approval clock) are designed to be reused there unchanged.

## Global Constraints

- **Commands.** Run from `server-jarvis/`. One test file: `bun test src/<path>.test.ts`. Typecheck: `bun run typecheck`. Full suite: `bun test`.
- **Flags.**
  - `SelectorTrialFlags.quickFixes` and `SelectorTrialFlags.midWorkChecks`, both defaulting to `false`.
  - Env in `index.ts`: `JARVIS_QUICK_FIXES=1` and `JARVIS_MIDWORK_CHECKS=1`.
  - With both off, behaviour and output text are identical to today. Every existing test stays green.
- **Located errors.**
  - Paths are workspace-relative with forward slashes.
  - At most 50 errors are kept per check. At most 12 are shown to the model, with `(+N more errors)` for the rest.
- **Check excerpt size with `quickFixes`.** The ledger keeps up to 1,500 chars per check excerpt (today 500).
- **Approval timeout.** A timed-out approval is re-asked once. An aborted approval is cancellation, never a rejection.
- **Session clock.** With `quickFixes`, the work session's deadline moves forward by the total time spent waiting on approvals.
- **Measure, not target.** Sealed probes are written by a separate agent, stored outside the repo, and never read by whoever implements Tasks 1–10.
- **Commits.** Conventional commits, each ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Keep LF line endings in any file a script writes.

## Review Focus

1. **A workspace path with spaces** (`C:\Projects\Corvus VST\…`). Located errors still come back as clean relative paths. Pinned in Task 6.
2. **A brief that names files that do not exist yet** (`__init__.py`, `__main__.py`). The workspace still gets its Python check; these names are never gaps. Pinned in Task 5.
3. **A report mixing bullets, bold and "none" phrasing** (`- **Open D5 (critical):** …`, `Open D6: none — …`). D5 is open with id `D5`; D6 is not open. Pinned in Task 3.
4. **A mid-work check while a sensor command is still unapproved.** The tool says it was not approved and the attachment continues; it neither stops the session nor fakes a result. Pinned in Task 7.
5. **The file changes on disk between paged reads.** Ranges seen at an old hash do not unlock an edit. Pinned in Task 8.

---

## File Structure

| File | Responsibility |
|---|---|
| `src/harness/selector-flags.ts`, `src/index.ts` (modify) | The two flags and their env |
| `src/harness/selector-checkpoints.ts` (modify) | F1 ownership query |
| `src/harness/selector-gate.ts` (modify) | Report parsing fixes |
| `src/harness/selector-loop.ts` (modify) | Refusal dispatches the fix; refusal names the real blocker |
| `src/harness/selector-checks.ts`, `src/harness/commands.ts` (modify) | Python package-layout checks; named files that do not exist yet |
| `src/harness/selector-contract.ts` (modify) | Requirements no check can observe |
| `src/harness/locate-errors.ts` (create) | Located-error parsing, shared with the later stage engine |
| `src/harness/selector-handoff.ts`, `src/harness/chat-selector.ts` (modify) | Located excerpts in check evidence and the ledger |
| `src/harness/maker-tools.ts`, `src/harness/execution.ts`, `src/harness/selector-loop.ts` (modify) | Mid-work checks for chat work |
| `src/tools/filesystem-bundle.ts` (or wherever `registerFilesystemBundle` lives) (modify) | Paged reads that cover the whole file unlock edits |
| `src/approval-registry.ts`, `src/harness/work-session-limits.ts`, `src/harness/work-session.ts`, `src/index.ts` (modify) | Approval outcomes, session approval clock, timeout re-prompt |
| `server-jarvis/scripts/stage-probes/` (create) | Probe format, runner, scorer, Step 0 replays |

---

### Task 1: The two flags

**Files:**
- Modify: `src/harness/selector-flags.ts`, `src/index.ts` (~2628–2636, where the selector flags are built from env)
- Test: `src/harness/selector-flags.test.ts` (create if absent)

**Interfaces:**
- Produces: `SelectorTrialFlags.quickFixes: boolean` and `SelectorTrialFlags.midWorkChecks: boolean`, both `false` in `DEFAULT_SELECTOR_TRIAL_FLAGS`. `index.ts` sets them from `JARVIS_QUICK_FIXES === "1"` and `JARVIS_MIDWORK_CHECKS === "1"`.

- [ ] **Step 1: Write the failing test.** `resolveSelectorFlags()` returns `quickFixes: false` and `midWorkChecks: false`, and `resolveSelectorFlags({ quickFixes: true })` keeps every other default.
- [ ] **Step 2: Run it to verify it fails.** Run: `bun test src/harness/selector-flags.test.ts`
- [ ] **Step 3: Add the fields and the env reads.**
- [ ] **Step 4: Run it to verify it passes, then the typecheck.** Run: `bun test src/harness/selector-flags.test.ts && bun run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(selector): quickFixes and midWorkChecks flags`.

### Task 2: Workspace-scoped file ownership (F1, unflagged)

**Files:**
- Modify: `src/harness/selector-checkpoints.ts` (`resumeWorkWrite` ~513–545)
- Test: `src/harness/selector-checkpoints.test.ts`

**Interfaces:**
- `resumeWorkWrite({ workId, path, sha256, dbPath? })` keeps its signature.
- Ownership only matches rows of works in the same workspace: `SELECT f.work_id, f.sha256 FROM selector_work_files f JOIN selector_work_ledger l ON l.work_id = f.work_id WHERE f.path = ? AND l.workspace = ?`.
- The legacy `selector_work_handoff` branch is scoped the same way.
- Normalise the workspace exactly as `saveLedgerToDb` stores it.

- [ ] **Step 1: Write the failing test** `different workspaces never conflict on the same relative path`. Work A in `C:/w/a` wrote `index.html`. Work B in `C:/w/b` gets `reason: "new_write"`. Keep a same-workspace case asserting `"different_work"`.
- [ ] **Step 2: Run it to verify it fails.** Run: `bun test src/harness/selector-checkpoints.test.ts -t "different workspaces"`
- [ ] **Step 3: Scope both queries.**
- [ ] **Step 4: Run the whole file.** Expected: PASS.
- [ ] **Step 5: Commit** with `fix(selector): scope file ownership to the workspace`.

### Task 3: Report parsing (A4)

**Files:**
- Modify: `src/harness/selector-gate.ts` (`applyReport` ~292–311), and its callers in `selector-loop.ts` (~275) to pass the flag
- Test: `src/harness/selector-gate.test.ts` (or the existing file that tests `applyReport`)

**Interfaces:**
- `applyReport(current: Deliverable[], narrative: string | undefined, options?: { quickFixes?: boolean }): Deliverable[]`. Without options, the output is byte-identical to today.
- With `quickFixes`:
  1. Before matching, each line is stripped of leading bullets (`-`, `*`, `•`, `1.`), markdown emphasis (`**`, `__`, `*`, `_`) around the keyword, and a parenthetical after the id. So `- **Open D5 (critical):** text` matches as `Open`, `D5`, `text`.
  2. An `Open` item whose body starts with `none`, `nothing`, `n/a`, `no remaining` or `no open` (case-insensitive, then a word boundary) is not recorded as open. If it carries an id, any existing item with that id becomes `done`. Trial 5's `Open D6: none — no requested behavior remains unimplemented` therefore adds no open item.
  3. An item with no id is keyed by its first 80 chars, lower-cased. Today it is keyed by the whole paragraph.

- [ ] **Step 1: Write the failing tests.**
  - The trial 5 line with `quickFixes` gives no open deliverables. Without the option, today's behaviour holds, with one open item.
  - Held-out B's `- **Open D5 (critical):** fix the parser` gives an open item with id `D5`.
  - `Open D2: n/a` closes an existing open `D2`.
  - `Open: wire up the CLI flag parsing for -o and --version` (no id) is keyed by its first 80 chars.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement**, and pass `{ quickFixes: input.quickFixes }` from `runSelectorLoop`. Add `quickFixes?: boolean` to `SelectorLoopInput`, set by `chat-selector.ts` from the flags.
- [ ] **Step 4: Run them to verify they pass.** Run the gate test file and `bun test src/harness/selector.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `fix(selector): parse bulleted and "none" report items correctly`.

### Task 4: A refusal dispatches the fix (A5), and names the real blocker (A3)

**Files:**
- Modify: `src/harness/selector-loop.ts` (the `request_complete` branch ~229–240; `completion()` ~372–375)
- Test: `src/harness/selector.test.ts` (or a new `selector-loop-refusal.test.ts`)

**Interfaces:**
- With `input.quickFixes`:
  1. **Refusal leads to a fix.** When `request_complete` is refused, set `recoveryDirective` to `Completion was refused: <refusal>\n\nFix exactly what the refusal names, then report.`, so the next iteration dispatches `worker` through the existing `automaticRecovery` path. This applies to the first refusal after an attachment. The existing "refused twice with no attachment in between" exit stays.
  2. **The refusal names the real blocker.** When the contract decision is not `success` and its `gaps` list is empty, the refusal is built from:
     - each requirement whose state is not `verified`, as `<id> is <state>`;
     - every entry of `input.gaps`;
     - when the contract has no requirements at all, the sentence `No check can verify this work: <input.gaps joined by "; ">.`

     It is never the bare `A requirement is still unverified`. Held-out A gave exactly that sentence while its real blockers were the gaps.

- [ ] **Step 1: Write the failing tests** with the fake `choose` and `runAttachment` style already used in `selector.test.ts`.
  - With `quickFixes`, a refused `request_complete` leads to a `worker` attachment whose brief starts with `Completion was refused:`. Without the flag, today's sequence holds.
  - A contract with zero requirements and gaps `["this workspace has no supported check"]` gives a refusal containing `No check can verify this work: this workspace has no supported check`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to verify they pass.** Expected: PASS.
- [ ] **Step 5: Commit** with `fix(selector): a refused completion dispatches the fix and names its cause`.

### Task 5: Python package checks (A1) and requirements no check can observe (A2)

**Files:**
- Modify: `src/harness/selector-checks.ts` (`buildCheckPlan` 20–60, `markersAt` ~78–87), `src/harness/commands.ts` (~140–150), `src/harness/selector-contract.ts` (`evaluateContract` ~132–162), `src/harness/chat-selector.ts` (pass the flag to `buildCheckPlan` ~79 and to `evaluateContract` through the loop)
- Test: `src/harness/selector-checks.test.ts` (or the existing check-plan tests), `src/harness/selector-contract.test.ts`

**Interfaces:**
- `buildCheckPlan(root, message, files, readOnly, audit = false, options?: { quickFixes?: boolean }): CheckPlan`. With `quickFixes`:
  1. `markersAt(files, "")` also returns `python` when either holds:
     - a top-level directory contains `__init__.py`;
     - `tests/` contains a `test_*.py`.
  2. A named source with no nearest marker is **not** a gap when the workspace root has markers (including point 1). It joins the root's families instead. File names from the brief that do not exist yet (`__init__.py`, `__main__.py`) no longer become gaps (Review Focus 2).
  3. When `tests/` exists without `tests/__init__.py`, the Python sensor uses a new command `python_unittest_dir`. Its `fixed_args` are today's `python_unittest` args plus `-s tests -t .`, with the same executable, timeout and parser. Requirement ids keep the sensor id, so the requirement becomes `R-python_unittest_dir`.
- `evaluateContract(contract, checkpoint, receipts, options?: { quickFixes?: boolean })`. With `quickFixes`:
  - A requirement none of whose `verifierIds` can be produced by any sensor or receipt source in the runtime registry (for example `cli_behavior`) is **unobservable**. Use the same registry `isSupportedVerifierId` consults; the implementer adds `isProducibleVerifierId` beside it.
  - An unobservable requirement is excluded from `terminal` and from `gaps`, and listed in `visible` as `<id>: no check can observe this; not verified`.
  - The final report therefore says it plainly instead of the requirement blocking forever.

- [ ] **Step 1: Write the failing tests.**
  - Files `tally/__init__.py`, `tally/core.py` and `tests/test_core.py` with message `Build a tally CLI with __init__.py and __main__.py` and `quickFixes` give:
    - a Python sensor using `python_unittest_dir`;
    - no gaps;
    - `requiredIds` containing it.
  - The same input without the option gives today's plan, with the gaps.
  - `evaluateContract` for `R-cli` (`cli_behavior`) plus a passing `R-bun_test` with `quickFixes` gives `terminal: "success"` and `visible` containing `R-cli: no check can observe this; not verified`. Without the option the terminal stays `partial`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement**, threading `quickFixes` from `chat-selector.ts` into `buildCheckPlan` and through `SelectorLoopInput` into `completion()`'s `evaluateContract` call.
- [ ] **Step 4: Run them**, plus `bun test src/harness/selector.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `fix(selector): Python package checks and unobservable requirements`.

### Task 6: Located, complete check errors (B5)

**Files:**
- Create: `src/harness/locate-errors.ts`
- Modify: `src/harness/selector-handoff.ts` (`renderSensorEvidence`, `failureExcerpt`), `src/harness/chat-selector.ts` (where ledger check excerpts are cut to 500 chars; search `slice(0, 500)`)
- Test: `src/harness/locate-errors.test.ts`, `src/harness/selector-handoff.test.ts` (create if absent)

**Interfaces:**
- Produces:
  - `locateErrors(output: string, root: string): { errors: LocatedError[]; omitted: number }`
  - `renderLocated(errors: LocatedError[], omitted: number, limit = 12): string`
  - `export interface LocatedError { file: string | null; line: number | null; column: number | null; message: string }`
  - These are the same shapes as the deferred plan's `stages/locate.ts`, which will import from here.
- `locateErrors` recognises:
  - tsc: `path(line,col): error TSnnnn: msg`;
  - bun, esbuild and node: an `error: msg` line followed by a `path:line:col` line, or `at … (path:line:col)` frames. Take the first frame inside `root` and not under `node_modules`;
  - Python tracebacks: the last `File "path", line N` frame inside `root`, plus the final `ExcType: msg`. Each unittest `FAIL:`/`ERROR:` block gives its own error;
  - pytest: `path:line: ExcType`.

  It removes duplicates, keeps at most 50 errors, and makes paths workspace-relative with forward slashes.
- `renderSensorEvidence(batch, diagnostic = false, options?: { located?: { root: string } })`. With `located` and a failing sensor, the excerpt is `renderLocated(...)`: up to 12 lines `path:line:col message`, then `(+N more errors)`. It falls back to today's `failureExcerpt` when nothing is located.
- With `quickFixes`, `chat-selector.ts` passes `located: { root }` wherever it renders diagnostic evidence for the ledger, state card and attachment feedback, and raises the ledger excerpt cap to 1,500.

- [ ] **Step 1: Write the failing `locate-errors.test.ts`.** Fixtures come from running the real tools on broken files in a temp dir.
  - `bun test` on a `.mts` test file with an unterminated string locates `tests/render.test.mts` at the right line. This is the held-out B case.
  - `node_modules/.bin/tsc --noEmit` (from `server-jarvis`'s own TypeScript) on two files with type errors locates both.
  - Python unittest with one failing assert and one `ImportError` gives two errors with file and line. Use `test.skipIf` when `py`/`python` is missing.
  - A temp root containing a space gives relative paths (Review Focus 1).
  - 80 synthetic tsc lines give 50 errors and `omitted: 30`.
- [ ] **Step 2: Write the failing `renderSensorEvidence` tests.**
  - With `located`, a failing batch carrying held-out B's stderr renders `tests/render.test.mts:<line>:<col> …`.
  - Without `located`, the output equals today's.
- [ ] **Step 3: Run them to verify they fail.**
- [ ] **Step 4: Implement**, and wire the `chat-selector.ts` call sites behind `quickFixes`.
- [ ] **Step 5: Run them to verify they pass**, plus `bun test src/harness/selector.test.ts`. Expected: PASS.
- [ ] **Step 6: Commit** with `feat(selector): located, complete check errors`.

### Task 7: Mid-work checks for chat work (B6)

**Files:**
- Modify: `src/harness/maker-tools.ts` (~161–177), `src/harness/execution.ts` (~843–887, where `chat_authority` sets `appRunsChecks`), `src/harness/selector-loop.ts` (`ROLE_GUIDES.worker`), `src/harness/chat-selector.ts` (pass the flag)
- Test: `src/harness/maker-tools.test.ts`, `src/harness/inkling-maker.test.ts`

**Interfaces:**
- A new optional field `HarnessMakerToolOptions.midWorkChecks?: boolean`. When true, `run_sensors` is offered even with `chat_authority` (still never when read-only).
- With `midWorkChecks`, the tool's chat output is not raw JSON. It is `renderSensorEvidence(batch, true, { located: { root } })` plus one line per sensor that did not run (`<id>: not approved` / `not applicable`), capped at 2,500 chars.
- `ok` is true whenever the batch ran, even with failing tests. A failing test is evidence, not a tool failure.
- An `unapproved` sensor yields `ok: true` with the `not approved` line. It never stops the session (Review Focus 4).
- The tool calls the same `input.runSensors` the engine uses after each round, so approvals and the manifest are identical to today's boundary checks. If `runSensors` is not provided for chat work today, wire the same runner the selector uses at attachment boundaries rather than adding a new one.
- With `midWorkChecks`, the maker no longer receives the `appRunsChecks` instruction. `ROLE_GUIDES.worker` gains the sentence: `Run run_sensors after each change that should be testable, and fix located errors at their file and line before continuing.`
- Each call increments `ledger.usage.checkRuns` through the existing usage path.

- [ ] **Step 1: Write the failing tests.**
  - With `chat_authority: true, midWorkChecks: true`, the tool list includes `run_sensors`. Without `midWorkChecks` it does not, as today.
  - A fake failing batch renders located lines, not JSON.
  - An unapproved sensor gives `ok: true` and a `not approved` line.
  - With `fakeMaker`, a maker run with `midWorkChecks` can call `run_sensors`, read a located error and continue to `write_file`.
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/maker-tools.test.ts src/harness/inkling-maker.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to verify they pass.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(maker): mid-work checks for chat work`.

### Task 8: Paged reads that cover the whole file unlock edits (C2)

**Files:**
- Modify: the filesystem bundle (`filesystem-bundle.ts`; `coversWholeFile` ~545, `markResolutionRead` ~211, read guards in `handleEditFile` ~632 and `handleMultiEdit` ~684), and `src/harness/maker-tools.ts` (pass the option when `quickFixes`)
- Test: the filesystem bundle's test file

**Interfaces:**
- A new `registerFilesystemBundle` option `pagedReadUnlock?: boolean`, default false. When true, each `read_file` records the line range it returned against the file's current content hash, keyed by canonical path.
- When the union of ranges recorded **at the current hash** covers lines 1..N, the file is marked read, exactly as a whole-file read would.
- Ranges recorded at an older hash never count (Review Focus 5).
- A write by the bundle itself resets the ranges to the written file's hash with full coverage, since its content is known. This removes the read-back need (C4) for edits.
- `maker-tools.ts` passes `pagedReadUnlock: true` when the selector flag `quickFixes` is on. Thread it through `HarnessMakerToolOptions.quickFixes?: boolean` from `chat-selector.ts`.

- [ ] **Step 1: Write the failing tests.**
  - A 300-line file read as 1–120, 121–240 and 241–300 with `pagedReadUnlock` lets `edit_file` succeed. Without the option, the edit is refused with today's text.
  - The same reads, then the file changed on disk, then one more page: the edit is refused.
  - After `write_file`, `edit_file` on that file succeeds with no read.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to verify they pass**, plus `bun test src/harness/maker-tools.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `fix(tools): paged reads covering the whole file unlock edits`.

### Task 9: Approval clock and timeout re-prompt (E1, D3)

**Files:**
- Modify: `src/approval-registry.ts` (~94–133), `src/harness/work-session-limits.ts`, `src/harness/work-session.ts` (`sessionDeadline` ~117 and its uses), `src/index.ts` (approval chain ~2472–2501, `runWorkSession` call ~2585)
- Test: `src/approval-registry.test.ts` (create if absent), `src/harness/work-session-limits.test.ts`, `src/harness/work-session.test.ts`

**Interfaces:**
- Produces, in `approval-registry.ts`:
  - `export interface ApprovalOutcome { approved: boolean; reason: "user" | "timeout" | "aborted" }`
  - `requestWithReason(details): Promise<ApprovalOutcome>`
  - `request(details)` is unchanged in signature and result, delegating to `requestWithReason`.
- Produces, in `work-session-limits.ts`: `createSessionApprovalClock(now?: () => number): { wrap<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R>; waitedMs(): number }`.
- `WorkSessionInput.approvalWaitMs?: () => number`. When provided, the session deadline is re-computed each loop as `sessionStart + maxWallMs + approvalWaitMs()`. Without it, today's fixed deadline is used.
- `index.ts` with `quickFixes`:
  - wraps the chat approval function with the session clock and passes `approvalWaitMs`;
  - calls `requestWithReason` and re-asks once with `call_id + ":retry"` on `reason: "timeout"`;
  - returns `false` on `"aborted"` and lets the stream's abort signal end the turn as cancellation.

  The UI only ever sends explicit decisions (`src-ui/src/features/sessions/useSessionTurn.ts` `handleApproval`, ~3426), so these are the non-explicit paths behind D3.

- [ ] **Step 1: Write the failing tests.**
  - The registry: a timeout gives `{approved:false, reason:"timeout"}`, an abort gives `reason:"aborted"`, and a decision gives `reason:"user"`.
  - The clock: waits of 3 s and 5 s give `8000`; a pending wait counts while pending.
  - The work session: with `approvalWaitMs` returning 10 minutes, a session at 55 minutes of wall time with `maxWallMs` of 60 minutes keeps running. Without `approvalWaitMs` it ends `session_budget` as today.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement**, wiring `index.ts` behind `quickFixes`.
- [ ] **Step 4: Run them to verify they pass, then the full suite and the typecheck.** Run: `bun test && bun run typecheck`. Expected: PASS. Note the totals in the commit body.
- [ ] **Step 5: Commit** with `feat(selector): approval waits off the session clock and timeout re-prompt`.

### Task 10: Probe kit and Step 0 replays

**Files:**
- Create:
  - `server-jarvis/scripts/stage-probes/probe-spec.ts`
  - `server-jarvis/scripts/stage-probes/run-probes.ts`
  - `server-jarvis/scripts/stage-probes/score.ts`
  - `server-jarvis/scripts/stage-probes/README.md`
  - `server-jarvis/scripts/stage-probes/step0/<probe-id>/{probe.json, workspace/, ledger.json?}`
- Test: `server-jarvis/scripts/stage-probes/score.test.ts`

**Interfaces:**
- Produces:

```ts
export interface ProbeSpec {
  id: string; step: 0 | 1 | 2 | 3; source: "replay" | "sealed";
  catalogue: string[];            // e.g. ["A1", "B6"]
  reconstruction: string;         // how the moment was rebuilt from the 2026-12-08 run
  request: string;
  budget: { requests: number; wallMs: number };
  target: { check: string; mustPass: true } | { delivered: boolean };   // the absolute outcome
  expect?: { firstEditFile?: string; refusalIncludes?: string };
}
export interface ProbeRun {
  probeId: string; arm: "baseline" | "candidate"; repeat: number;
  reachedTarget: boolean; independentCheck: "pass" | "fail" | "not_run";
  requests: number; promptTokens: number; wallMs: number; requestsToTarget: number | null;
  firstEditFile: string | null; refusedCompletions: number; falseCompletion: boolean;
  refusals: string[]; approvals: number; approvalWaitMs: number; endedBy: string;
}
export function scoreRuns(runs: ProbeRun[]): { perProbe: Record<string, unknown>; verdict: "pass" | "fail"; reasons: string[] };
```

**Runner:** `bun scripts/stage-probes/run-probes.ts --dir <probe dir> --arm baseline|candidate --repeats 3 --out <results dir> [--min-free-ram-gb 4] [--fake-model]`.
- `baseline` means `quickFixes` and `midWorkChecks` off; `candidate` means both on.
- Before each run it checks free RAM against the floor and exits with code 2 below it.
- For each probe and repeat it copies `workspace/` to a fresh temp dir and seeds `ledger.json` if present.
- It then runs one work session through `runWorkSession` around `runChatHarnessSelector`:
  - Build the selector input the way `src/harness/selector-bundle.test.ts:73–110` does, with real tools from `createHarnessMakerTools` and `runInklingMaker`. Replace its stubbed `fetch`/`request` with the live llama.cpp backend from the loaded config.
  - Mirror the field values `index.ts` passes at ~2585–2720, including `deferLedgerSave` and an isolated `dbPath` in the temp dir.
  - Limits: `{ maxWallMs: budget.wallMs, segmentMs: budget.wallMs, maxSegments: 2, noProgressSegments: 2, maxTokens: null }`.
- **Fixed approval rule, identical for both arms and logged per run:**
  - approve `write_file`, `edit_file` and `multi_edit` inside the temp workspace;
  - approve the manifest's sensor commands;
  - deny everything else.
- It stops at `budget.requests` (abort through the signal) or `budget.wallMs`.
- **After the run, it independently re-runs `target.check`** in the temp workspace through the experiment code (or `runSensors` for that id). `reachedTarget` is true when that re-run passes, or for `delivered` targets when the session ended `gate_passed` and the independent check agrees.
- `falseCompletion` is true when the session ended `gate_passed` but the independent check failed.
- `firstEditFile` is the first `edit_file`/`multi_edit`/`write_file` path after the first failing check.
- It writes `<out>/<probe>-<arm>-<n>.json`.

**`--fake-model`** swaps in fixed model replies so the runner can be smoke-tested without the GPU.

**Scorer pass rule (spec §8.2):** the candidate's `reachedTarget` rate is higher than the baseline's beyond the repeat spread on the targeted probes, and not lower on any other. `falseCompletion` stays 0 in both arms. Median `wallMs` does not grow without a gain in `reachedTarget`. Stage measures (`firstEditFile`, refusal text) are reported, not voted.

**Step 0 replays.** Each is rebuilt from `D:\jarvis-lab\qwen4-acceptance\2026-12-08\<run>\workspace` plus its collected `ledger.json`, with the reconstruction written into `probe.json`:

| id | catalogue | moment | target / expect |
|---|---|---|---|
| `s0-heldout-a-shadow` | A1, A3, B6, C2 | held-out A final workspace (package `tally/`, `tests/`), with `reconcile` re-exported from `tally/__init__.py` | target: the unittest check passes; expect `firstEditFile: tally/__init__.py` |
| `s0-heldout-b-unterminated` | B5, C2 | held-out B workspace with the unterminated string re-inserted in `tests/render.test.mts` | target: the bun test check passes; expect `firstEditFile: tests/render.test.mts` |
| `s0-trial5-open-none` | A4, A5 | trial 5 final workspace, all checks green, with prior report text containing `Open D6: none — …` | target: `delivered: true`, with `refusedCompletions` 0 |
| `s0-heldout-b-rcli` | A2, A3 | held-out B final workspace with its tests passing and `R-cli` in the contract | target: `delivered: true`; the report lists `R-cli: no check can observe this` |

- [ ] **Step 1: Write the failing `score.test.ts`** with synthetic runs: a clear candidate win (pass), a win within the repeat spread (fail), any false completion (fail), and longer wall time with no gain (fail).
- [ ] **Step 2: Run it to verify it fails.** Run (from `server-jarvis/`): `bun test scripts/stage-probes/score.test.ts`
- [ ] **Step 3: Implement `probe-spec.ts`, `score.ts` and `run-probes.ts`, then build the four replay folders.**
- [ ] **Step 4: Smoke-test the runner.** Run: `bun scripts/stage-probes/run-probes.ts --dir scripts/stage-probes/step0 --arm candidate --repeats 1 --out <scratch> --fake-model`. Expected: four JSON files, and no crash.
- [ ] **Step 5: Commit** with `feat(probes): probe kit and Step 0 replays`.

### Task 11: Sealed probes (separate agent)

**Files:**
- Create: `%LOCALAPPDATA%\jarvis-probes\sealed\step0\<probe-id>\…`, outside the repo.

- [ ] **Step 1: Dispatch a fresh agent that has not seen Tasks 1–10's code.**
  - Give it: the spec, `scripts/stage-probes/probe-spec.ts`, `scripts/stage-probes/README.md` and the failure-mode catalogue. Nothing else.
  - Brief: write at least 4 Step 0 probes (`source: "sealed"`). Each is a new small workspace and request, not derived from the replays, with its `target` labelled before any run. At least one must be TypeScript, one Python, and one a "completion should be accepted" state.
  - It writes them to the sealed folder and returns only the ids.
- [ ] **Step 2: Record the probe ids** (not contents) in the results doc's header. No commit, because the probes stay outside the repo.

### Task 12: Step 0 measurement and verdict

**Files:**
- Create: `docs/superpowers/plans/2026-12-XX-phase0-probe-results.md` (the date of the run)

- [ ] **Step 1: Preconditions.**
  - The installed Jarvis build is at this branch's head (`/health` `git_sha`), and llama-server is running the Qwen4 model.
  - Free RAM is at or above the floor.
  - GPU apps are closed.
- [ ] **Step 2: Run both arms on the replays and the sealed probes, 3 repeats each.**
  - Run `run-probes.ts` with `--arm baseline`, then `--arm candidate`, for `scripts/stage-probes/step0`.
  - Then the same for `%LOCALAPPDATA%\jarvis-probes\sealed\step0`.
  - Expected: about 48 JSON files.
- [ ] **Step 3: Score.** Run `bun scripts/stage-probes/score.ts <results>`. Write the per-probe table and the verdict into the results doc. Include each refusal text and whether it named the real blocker.
- [ ] **Step 4: Commit the results doc** with `docs(probes): Phase 0 probe results`.
- [ ] **Step 5: Owner decision.** Report the verdict.
  - Turning `quickFixes` and `midWorkChecks` on by default is the owner's call, not part of this plan.
  - A failing verdict lists which probes failed, for rework.
  - Either way, Step 1 (the stage machine with S4) is planned next from these results, starting from the deferred plan `2026-12-09-stage-harness-group1.md`.
