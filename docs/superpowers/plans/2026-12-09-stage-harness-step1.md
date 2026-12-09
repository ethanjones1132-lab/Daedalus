# Stage Harness, Step 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Land the stage engine behind a `stageEngine` switch. It covers:
- S5 Experiment: the model runs checks mid-work and gets located results.
- S7 Decide: the model picks its next move as structured output, under app-owned gates.
- S9 Deliver: the app writes the final report.
- S4 Build: region reads, edit permission from the ledger, anchored line edits, and no read-back after writes.

Measurement:
- The quality core is tried as a prompt experiment behind its own switch.
- Stage probes, with budgets sized to this machine, then one full end-to-end build on both engines.

**Architecture:**
- **New module.** `server-jarvis/src/harness/stages/` holds the stage types, ledger v3 helpers, command detection, the experiment runner, library checks, the `run_check` and `edit_lines` tools, the Decide gates, the report renderer, traces and `runStageLoop`.
- **Wiring.** `runChatHarnessSelector` swaps `runSelectorLoop` for `runStageLoop` when the work's ledger says `engine: "stage"`. `runWorkSession` handles the stage engine's final results. The engine is fixed at session start.
- **Interim behaviour (spec §8.1).** Frame, Survey and Plan are filled by today's `deriveContract`, command detection and the planner. Review is filled by today's segment review.

**Tech Stack:** Bun + TypeScript (`server-jarvis`), `bun test`, SQLite via `bun:sqlite`, llama.cpp with strict `json_schema` decoding, headless Chromium (existing browser verifier).

**Spec:** `docs/superpowers/specs/2026-12-09-stage-harness-design.md`, Step 1 in §8 (revised 2026-12-09); the stages in §6, the quality core in §7.1.
- Failure IDs (A1, B5, C2, …) refer to `docs/superpowers/plans/2026-12-08-qwen4-failure-modes.md`.
- This plan supersedes the deferred `2026-12-09-stage-harness-group1.md` and reuses the Phase 0 work on branch `feat/phase0-quick-fixes`.

**Reused from Phase 0 (do not rebuild):**
- `harness/locate-errors.ts`: `locateErrors`, `renderLocated`, `LocatedError`.
- `approval-registry.ts`: `requestWithReason`, `ApprovalOutcome`.
- `work-session-limits.ts`: `createSessionApprovalClock`.
- `WorkSessionInput.approvalWaitMs`.
- The F1 workspace-scoped ownership query.
- The Python command fixes in `commands.ts`: `python` on Windows, `discover -s tests` without `-t .`.
- The probe kit in `server-jarvis/scripts/stage-probes/`: runner, scorer, Step 0 replays.

## Global Constraints

- **Commands.** Run from `server-jarvis/`. One test file: `bun test src/<path>.test.ts`. Typecheck: `bun run typecheck`. Full suite: `bun test`.
- **Switches.**
  - `SelectorTrialFlags.stageEngine` (env `JARVIS_STAGE_ENGINE=1`) and `SelectorTrialFlags.qualityCore` (env `JARVIS_QUALITY_CORE=1`), both default `false`.
  - With `stageEngine` off, behaviour and output text are identical to the Phase 0 head. Every existing test stays green.
  - `qualityCore` has an effect only inside the stage engine.
- **Engine fixed at session start.** The ledger records `engine`. A resumed ledger with no `engine` field is `"selector"`. There is no engine switching inside a session.
- **Ledger version 3.** New fields are optional; `version: 2` ledgers load and run on the selector engine as today.
- **Structured output.** Every stage output uses the existing strict decoding (`response_format: { type: "json_schema", strict: true }`). The stage engine never calls `applyReport`.
- **Contract-command allowlist (run freely after the session grant).**
  - `bun test`;
  - `bun run <script>`, `npm test` and `npm run <script>`, for scripts present in the workspace `package.json`;
  - `tsc --noEmit` via the workspace's `node_modules/.bin/tsc`;
  - `node --test`;
  - `python -m unittest …`, `python -m pytest …`, `python -m <workspace package> …` (`python3` on POSIX, never `py`);
  - `cargo test`;
  - running a workspace entry file with its runtime (`bun <file>`, `node <file>`, `python <file>`).
- **Never allowlisted (always ask):**
  - installs: `npm install|i|add`, `bun add|install`, `pip install`;
  - fetchers: `npx`, `bunx`, `curl`, `wget`;
  - any `bun run`/`npm run` script whose body contains one of those words.
- **No network for experiments (best effort).** The child env gets:
  - `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and their lowercase forms set to `http://127.0.0.1:9`;
  - `NO_PROXY=""`;
  - `npm_config_offline="true"`;
  - `PIP_NO_INDEX="1"`.
- **Experiment limits.**
  - Timeouts: test commands 180,000 ms, typecheck 120,000 ms, cap 600,000 ms.
  - A timeout kills the whole process tree (`taskkill /PID <pid> /T /F` on Windows).
  - Output capture is capped at 4 MiB.
  - Located errors: at most 50 per record; the tool result shows at most 12, plus `(+N more errors)`.
- **Stage browser probe budget:** starting value 45,000 ms (`STAGE_BROWSER_MAX_MS`), measured in Task 19.
- **Session grant.** Shown once at session start: create and edit files inside the workspace, plus the list of contract commands. Paths outside the workspace, deletions and non-allowlisted commands still ask.
- **Approvals.** Approval waits do not spend the stage engine's session clock. A timeout re-asks once; an abort is cancellation, never a rejection. This is Phase 0's mechanism, enabled for every stage session.
- **Stop when stuck.** The default is `deliver_partial`. `ask` is accepted only for a `permission`, `credential` or `fact` only the owner can give.
- **S4 edits (stage engine only).**
  - Edits use `edit_lines` with the file's `sha8` from the last read or write result.
  - An edit is allowed only when the ledger shows its lines were seen at the file's current hash.
  - Preconditions are checked before any approval prompt.
  - `write_file` creates new files. It replaces an existing file only with `overwrite: true`.
  - `edit_file` and `multi_edit` are not offered in the stage engine.
- **Probe budgets (Phase 0 lesson).** One selector call takes 10–20 s and one maker round 100–170 s on this machine under memory pressure, so the 8-request / 180 s probe budget ends every run before a first edit. Step 1 probes use one segment: 40 requests and 900,000 ms. Each probe runs 2 repeats per arm.
  - The spec says 3 repeats. This plan uses 2 so the run fits one night (about 12–15 hours). The owner reviews this choice with the plan.
- **Measure, not target.** Sealed probes and the end-to-end brief are written by a separate agent, stored outside the repo, and never read by whoever implements Tasks 1–17.
- **Routing (owner).**
  - Every task is implemented by `openrouter/tencent/hy4-flash` through OpenCode.
  - A task that fails its review twice is redone by `openrouter/deepseek/deepseek-v4.1-flash-1017`.
- **Commits.** Conventional commits; each message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Keep LF line endings in any file a script writes.

## Review Focus

1. **Workspace paths with spaces or backslashes** (`C:\Projects\Corvus VST\…`). Commands run, located errors are workspace-relative with forward slashes, and `edit_lines` resolves the same file the read did. Pinned in Tasks 3, 4 and 12.
2. **A command that never exits** (a dev server, an infinite test loop). The record says `timeout` within the timeout plus 2 s, and no orphan process survives. Pinned in Task 4.
3. **Files change after a passing run or after a read.**
   - A record made on older content never counts toward `review`.
   - `edit_lines` against a stale `sha8` is refused with the lines to re-read, never applied.
   - Pinned in Tasks 1, 10 and 12.
4. **The model asks to run an install or fetch command, and the owner denies it.** The tool result says it was not run and the session continues; it is not `write_denied`. Pinned in Task 8.
5. **Two edits in one `edit_lines` call that overlap, or that insert at the same line.** The call is refused whole, never half-applied. Pinned in Task 12.

---

## File Structure

| File | Responsibility |
|---|---|
| `src/harness/stages/types.ts` (create) | Stage, criterion, command, record, decision types |
| `src/harness/stages/ledger.ts` (create) | Ledger v3 helpers: criteria, records, statuses, decisions, seen-range remapping |
| `src/harness/stages/workspace-hash.ts` (create) | Content hash of the workspace's files |
| `src/harness/stages/traces.ts` (create) | `stage_traces` table and writer |
| `src/harness/stages/commands.ts` (create) | Command detection, allowlist, criteria from contract |
| `src/harness/stages/experiment.ts` (create) | Runs one command into a record (uses `harness/locate-errors.ts`) |
| `src/harness/stages/library-checks.ts` (create) | Offline consumer and README checks |
| `src/harness/stages/grant.ts` (create) | Session grant and granted approval wrapper |
| `src/harness/stages/run-check-tool.ts` (create) | `run_check` tool and record rendering |
| `src/harness/stages/edit-lines-tool.ts` (create) | `edit_lines` tool (S4) |
| `src/harness/stages/decide.ts` (create) | Move gates, progress, loop breakers |
| `src/harness/stages/deliver.ts` (create) | App-written report and claims filter |
| `src/harness/stages/quality.ts` (create) | Quality core text |
| `src/harness/stages/loop.ts` (create) | `runStageLoop` |
| `src/harness/work-ledger.ts`, `src/harness/selector-checkpoints.ts` (modify) | v3 fields, save/load, compaction caps, trace migration |
| `src/harness/selector-browser-runtime.ts` (modify) | Opt-in stage probe options |
| `src/harness/maker-tools.ts`, `src/harness/inkling-maker.ts`, `src/harness/execution.ts`, `src/harness/controller.ts` (modify) | Stage tool set, `extraTools`, stage finish schema, `decision` on the run result |
| `src/filesystem-bundle.ts` (modify) | Opt-in `write_file` overwrite guard |
| `src/harness/work-session.ts`, `src/harness/chat-selector.ts`, `src/harness/selector-flags.ts`, `src/index.ts` (modify) | Engine selection and wiring |
| `server-jarvis/scripts/stage-probes/` (modify) | Stage arms, Step 1 replays, one-segment budgets |

---

### Task 1: Stage types and ledger v3

**Files:**
- Create: `src/harness/stages/types.ts`, `src/harness/stages/ledger.ts`
- Modify: `src/harness/work-ledger.ts` (`WorkLedger`, `cloneLedger`), `src/harness/selector-checkpoints.ts` (`compactLedger` ~302, `saveLedgerToDb` ~401, `loadLedger` ~336)
- Test: `src/harness/stages/ledger.test.ts`, `src/harness/selector-checkpoints.test.ts`

**Interfaces:**
- Produces, in `types.ts`:

```ts
export type StageName = "frame" | "survey" | "plan" | "build" | "experiment" | "analyze" | "decide" | "review" | "deliver";
export type ObservationMethod =
  | { kind: "command"; commandId: string }
  | { kind: "browser_probe" }
  | { kind: "file_present"; path: string }
  | { kind: "judged_at_review" };
export interface Criterion { id: string; text: string; method: ObservationMethod; source: "derived" | "command" }
export interface ContractCommand { id: string; argv: string[]; label: string; timeoutMs: number; family: "python" | "typescript" | "rust" | "node" }
export interface ExperimentRecord {
  id: string; kind: "command" | "browser"; checkId: string; label: string; contentHash: string;
  outcome: "pass" | "fail" | "error" | "timeout" | "missing"; exitCode: number | null; durationMs: number;
  errors: LocatedError[]; errorsOmitted: number; tail: string; boundary: string; criterionIds: string[];
  screenshots?: string[];
}
export type RecordDraft = Omit<ExperimentRecord, "id" | "boundary" | "criterionIds">;
export type StageMove = "next_step" | "fix" | "replan" | "ask" | "review" | "deliver_partial";
export interface StageDecision {
  move: StageMove; reason: string; causeRef: string; question: string;
  ownerOnly: "permission" | "credential" | "fact" | "none"; summary: string; howToUse: string;
}
export interface DecisionEntry extends StageDecision {
  boundary: string; accepted: boolean; refusal: string | null; recordCount: number; passingCount: number;
}
export interface SessionGrant { workspace: string; edits: true; commandIds: string[]; grantedAt: string }
```

  `LocatedError` is imported from `../locate-errors`, not redefined.
- Produces, on `WorkLedger`: `version: 2 | 3` and these optional fields:
  - `engine?: "selector" | "stage"`, `stage?: StageName`;
  - `criteria?: Criterion[]`, `commands?: ContractCommand[]`;
  - `records?: ExperimentRecord[]`, `decisions?: DecisionEntry[]`;
  - `replans?: number`, `reviewSendBacks?: number`;
  - `grant?: SessionGrant | null`.
- Produces, in `ledger.ts`:
  - `toStageLedger(ledger: WorkLedger, input: { criteria: Criterion[]; commands: ContractCommand[] }): WorkLedger`
  - `addRecord(ledger: WorkLedger, draft: RecordDraft): { ledger: WorkLedger; record: ExperimentRecord }`
  - `criterionStatus(ledger: WorkLedger, criterion: Criterion, currentHash: string): { status: "passed" | "failed" | "open" | "judged_at_review"; record: ExperimentRecord | null }`
  - `openCriteria(ledger: WorkLedger, currentHash: string): Criterion[]`
  - `passingCount(ledger: WorkLedger, currentHash: string): number`
  - `recordDecision(ledger: WorkLedger, entry: Omit<DecisionEntry, "boundary">): WorkLedger`
  - `setStage(ledger: WorkLedger, stage: StageName): WorkLedger`
  - `remapSeenAfterEdit(ledger: WorkLedger, input: { path: string; oldSha256: string; newSha256: string; edits: Array<{ from: number; to: number; newLineCount: number }>; shown: Array<{ from: number; to: number }> }): WorkLedger`

**`remapSeenAfterEdit`, the algorithm the tests pin:**
1. For the file at `path`, take the `seen` ranges recorded at `oldSha256`.
2. A range that ends before the first edited line keeps its line numbers.
3. A range that starts after the last edited line is shifted by the total line delta of all edits.
4. A range that overlaps any edit is dropped.
5. Every kept or shifted range, plus every `shown` range (in post-edit line numbers), is recorded at `newSha256`, with the current boundary.
6. Ranges recorded at other hashes are left alone.

- [ ] **Step 1: Write the failing tests** in `stages/ledger.test.ts`:
  - `toStageLedger` sets `version: 3`, `engine: "stage"`, the criteria and commands, `records: []`, `decisions: []`, `replans: 0` and `reviewSendBacks: 0`.
  - `addRecord` assigns `X1`, `X2`, … with the current `boundaryLabel`. It fills `criterionIds` with:
    - criteria whose method is `{kind:"command", commandId: draft.checkId}`;
    - `browser_probe` criteria when `draft.kind === "browser"`.
  - `addRecord` keeps the newest 60 records.
  - `criterionStatus`:
    - a pass on the current hash gives `passed`;
    - the same pass against a different hash gives `open` (Review Focus 3);
    - a fail on the current hash gives `failed`;
    - `judged_at_review` gives `judged_at_review`;
    - `file_present` gives `passed` only when the path exists under `ledger.workspace`.
  - `openCriteria` excludes passed and judged criteria.
  - `recordDecision` keeps the newest 40.
  - `remapSeenAfterEdit`: seen `1–40` and `60–100` at the old hash, one edit replacing lines 45–50 with 3 lines (delta −3), shown `43–50`, gives `1–40`, `57–97` and `43–50` at the new hash. A range `30–55` overlapping the edit is dropped.
- [ ] **Step 2: Run to verify failure.** Run: `bun test src/harness/stages/ledger.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.**
  - Widen `WorkLedger` and extend `cloneLedger` to deep-copy the new arrays.
  - In `compactLedger`, keep the same 60/40 caps.
  - `saveLedgerToDb` writes `ledger.version`; `loadLedger` accepts 2 or 3.
- [ ] **Step 4: Add a round-trip test** to `selector-checkpoints.test.ts`: a v3 ledger with records and decisions saved and loaded into an isolated `dbPath` is equal, and a v2 ledger still loads with no `engine`.
- [ ] **Step 5: Run both files and the typecheck.** Run: `bun test src/harness/stages/ledger.test.ts src/harness/selector-checkpoints.test.ts && bun run typecheck`. Expected: PASS.
- [ ] **Step 6: Commit** with `feat(stages): stage types and ledger v3 fields`.

### Task 2: Workspace content hash and stage traces

**Files:**
- Create: `src/harness/stages/workspace-hash.ts`, `src/harness/stages/traces.ts`
- Modify: `src/harness/selector-checkpoints.ts` (`migrateSelectorJournal` ~98)
- Test: `src/harness/stages/workspace-hash.test.ts`, `src/harness/stages/traces.test.ts`

**Interfaces:**
- Produces: `workspaceContentHash(root: string): Promise<string>`.
  - It hashes, in sorted path order, `relativePath + "\0" + bytes + "\0"`.
  - It skips `node_modules`, `.git`, `dist`, `build`, `__pycache__`, `.venv` and `.jarvis`.
  - A file over 5 MiB contributes `relativePath + "\0size:" + size` instead of its bytes.
- Produces, in `traces.ts`:

```ts
export interface StageTrace {
  sessionId: string; workId: string; workspace: string; stage: StageName;
  startedAt: number; endedAt: number; inputRefs: string[]; output: unknown;
  model: string | null; promptTokens: number | null; completionTokens: number | null;
}
export function migrateStageTraces(db: Database): void;
export function recordStageTrace(trace: StageTrace, dbPath?: string): number; // returns seq
export function listStageTraces(workId: string, dbPath?: string): Array<StageTrace & { seq: number }>;
```

- The table is `stage_traces(work_id TEXT, seq INTEGER, session_id TEXT, workspace TEXT, stage TEXT, started_at INTEGER, ended_at INTEGER, input_refs_json TEXT, output_json TEXT, model TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, PRIMARY KEY(work_id, seq))`, created from `migrateSelectorJournal`.

- [ ] **Step 1: Write the failing tests.**
  - The hash is stable across two calls, changes when a source file changes, and doesn't change when `node_modules/x.js` changes.
  - A path with a space is included.
  - `recordStageTrace` returns seq 1 then 2 for one work id, `listStageTraces` returns both in order with the output parsed, and two work ids never mix.
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/workspace-hash.test.ts src/harness/stages/traces.test.ts`
- [ ] **Step 3: Implement.** Open the database the way `selector-checkpoints.ts` does (`openJournalDb`).
- [ ] **Step 4: Run them to verify they pass.**
- [ ] **Step 5: Commit** with `feat(stages): workspace content hash and stage traces`.

### Task 3: Command detection, allowlist, criteria

**Files:**
- Create: `src/harness/stages/commands.ts`
- Test: `src/harness/stages/commands.test.ts`

**Interfaces:**
- Consumes: `TaskContract` and `Requirement` from `selector-contract.ts`.
- Produces:
  - `detectContractCommands(root: string): Promise<ContractCommand[]>`
  - `classifyCommand(argv: string[], packageJson: { scripts?: Record<string, string> } | null, root?: string): "allowlisted" | "ask"`
  - `criteriaFromContract(contract: TaskContract | undefined, commands: ContractCommand[]): Criterion[]`

**Detection rules**, ids in brackets. `PY` is `python` on Windows and `python3` elsewhere, never `py`: Bun cannot launch the `py` Store alias.

| Workspace signal | Command |
|---|---|
| `package.json` with `scripts.test` | [`test`] `bun run test` |
| No test script, but `*.test.{ts,tsx,js,mjs,mts}` files exist | [`test`] `bun test` |
| `scripts.typecheck` | [`typecheck`] `bun run typecheck` |
| Otherwise `tsconfig.json` plus `node_modules/.bin/tsc` | [`typecheck`] `node_modules/.bin/tsc --noEmit` |
| `tests/` with `test_*.py` and `tests/__init__.py` | [`unittest`] `PY -m unittest discover` |
| `tests/` with `test_*.py` and no `__init__.py` | [`unittest`] `PY -m unittest discover -s tests`. Never add `-t .`: it fails with Python 3.14 when `tests/` is not a package. |
| Root `test_*.py`, or a directory with `__init__.py` (no `tests/`) | [`unittest`] `PY -m unittest discover` |
| `pytest.ini`, or `[tool.pytest` in `pyproject.toml` | [`pytest`] `PY -m pytest -q` |
| `Cargo.toml` | [`cargo_test`] `cargo test` |

**Criteria rules:**
- Each contract requirement becomes a criterion with the same id and text. Its method is chosen like this:
  - a verifier id that maps to a detected command (`bun_test`/`vitest_run` → `test`, `bun_typecheck` → `typecheck`, `python_unittest`/`python_unittest_dir` → `unittest`, `cargo_test` → `cargo_test`) gives `command`;
  - `browser_interaction`, `browser_entry` or `browser_layout` gives `browser_probe`;
  - anything else gives `judged_at_review`. This fixes A2.
- Each detected command not referenced by any criterion adds a criterion `C-<id>`, text ``"`<label>` passes"``, with `source: "command"`.

- [ ] **Step 1: Write the failing tests.**
  - `tally/__init__.py` plus `tests/test_core.py` (no `tests/__init__.py`) detects [`unittest`] with argv `[PY,"-m","unittest","discover","-s","tests"]`.
  - With `tests/__init__.py` present, the argv is `[PY,"-m","unittest","discover"]`.
  - A bun project with test and typecheck scripts detects [`test`, `typecheck`].
  - An empty workspace detects nothing.
  - A root path with a space works (Review Focus 1).
  - `classifyCommand`:
    - `["bun","test"]` is allowlisted;
    - `["npm","install"]`, `["bunx","tsc"]`, `["curl","x"]` and `["pip","install","x"]` ask;
    - `["bun","run","build"]` is allowlisted when `scripts.build` is `"tsc"`, and asks when it is `"npm install && tsc"`;
    - `["python","-m","tally","--help"]` is allowlisted when `<root>/tally/__init__.py` exists.
  - `criteriaFromContract`:
    - held-out B's `R-cli` (`cli_behavior`) gives `judged_at_review`;
    - `python_unittest_dir` maps to `command:unittest`;
    - an unreferenced detected command adds `C-unittest`.
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/commands.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to verify they pass.**
- [ ] **Step 5: Commit** with `feat(stages): contract command detection and allowlist`.

### Task 4: The experiment runner

**Files:**
- Create: `src/harness/stages/experiment.ts`
- Test: `src/harness/stages/experiment.test.ts`

**Interfaces:**
- Consumes: `locateErrors(output, root)` and `LocatedError` from `src/harness/locate-errors.ts` (Phase 0), and `workspaceContentHash` (Task 2).
- Produces:
  - `noNetworkEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv`
  - `spawnBounded(input: { argv: string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal: AbortSignal }): Promise<{ exitCode: number | null; output: string; timedOut: boolean; spawnError: string | null; durationMs: number }>`, which Task 5 reuses.
  - `runExperiment(input: { root: string; command: ContractCommand; signal: AbortSignal; contentHash?: () => Promise<string> }): Promise<RecordDraft>`
- `runExperiment` behaviour:
  - It spawns with `shell: false`, `cwd: root`, `env: noNetworkEnv(process.env)` and `windowsHide: true`.
  - stdout and stderr are combined and capped at 4 MiB.
  - Exit 0 gives `pass`. Any other exit gives `fail`. `ENOENT` gives `error` with `Command not found: <argv[0]>`.
  - A timeout gives `timeout` and kills the process tree: `spawnSync("taskkill", ["/PID", pid, "/T", "/F"])` on Windows, otherwise a `detached` spawn and `process.kill(-pid)`.
  - `tail` is the last 800 chars.
  - `errors` and `errorsOmitted` come from `locateErrors`.
  - `contentHash` defaults to `workspaceContentHash(root)`, taken before the run.

- [ ] **Step 1: Write the failing `experiment.test.ts`.**
  - A passing `bun test` in a temp dir gives `pass` with exit 0.
  - A failing one gives `fail` with a located `file` and `line`.
  - `["definitely-not-a-command"]` gives `error`.
  - A test that loops forever with `timeoutMs: 1500` gives `timeout` within 3,500 ms, and a follow-up `tasklist` check shows no surviving child (Review Focus 2).
  - A script printing 6 MiB gives a tail of length ≤ 800.
  - `noNetworkEnv({PATH:"x"})` has every key and value from Global Constraints and keeps `PATH`.
  - A temp root containing a space works (Review Focus 1).
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/experiment.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to verify they pass.**
- [ ] **Step 5: Commit** with `feat(stages): experiment runner`.

### Task 5: Library experiments, consumer and README checks

**Files:**
- Create: `src/harness/stages/library-checks.ts`
- Test: `src/harness/stages/library-checks.test.ts`

**Interfaces:**
- Consumes: `noNetworkEnv` and `spawnBounded` (Task 4), and `locateErrors`.
- Produces:
  - `runConsumerCheck(input: { root: string; signal: AbortSignal; timeoutMs?: number }): Promise<RecordDraft>` with `checkId: "consumer"`;
  - `runReadmeCheck(input: { root: string; signal: AbortSignal; timeoutMs?: number }): Promise<RecordDraft>` with `checkId: "readme"`;
  - `libraryCheckIds(root: string): Promise<Array<"consumer" | "readme">>`. `consumer` is offered when `package.json` has a `name`. `readme` is offered when `README.md` has a fenced `js`, `ts`, `mjs` or `python` block.

**Consumer check** (offline):
1. Run `npm pack --pack-destination <temp>` in `root`.
2. Create `<temp>/consumer` with a `package.json`.
3. Install with `npm install <tarball> --offline --no-audit --no-fund`.
4. Run `node --input-type=module -e "const m = await import('<name>'); if (Object.keys(m).length === 0) process.exit(3)"`.

Outcomes:
- Any failing step gives `fail`, with that step's located errors.
- An install failure mentioning `ENOTCACHED` or offline gives `missing`, with tail `not runnable offline`. The check never fetches.

**README check:**
- Each fenced `js`, `ts` or `mjs` block runs with `bun`, from a temp file inside the consumer directory after the same pack and install.
- Each `python` block runs with `python` (`python3` on POSIX) from `root`.
- Each failing block gives one error, with `file: "README.md"` and `line` = its opening fence line.

- [ ] **Step 1: Write the failing tests.**
  - A zero-dependency package with a working `main` gives consumer `pass`.
  - `main: "dist/index.js"` with no `dist/` gives `fail`.
  - A dependency on an uncached name gives `missing` with `not runnable offline`.
  - A README with one passing and one throwing `js` block gives `fail`, with one error at the second fence's line.
  - `libraryCheckIds` gives `[]` for a Python-only workspace.
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/library-checks.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to verify they pass.**
- [ ] **Step 5: Commit** with `feat(stages): offline consumer and README checks for libraries`.

### Task 6: Browser probe stage options

**Files:**
- Modify: `src/harness/selector-browser-runtime.ts` (`BrowserRuntimeInput` 56–63, `runBrowserInteractionVerifier` ~778, mobile pass ~936–941, idle snapshots ~997–1025, `browserLayoutReceipt` ~127)
- Test: `src/harness/selector-browser-runtime.test.ts`

**Interfaces:**
- Produces:
  - `export const STAGE_BROWSER_MAX_MS = 45_000;`
  - a new optional `BrowserRuntimeInput.stage?: { maxMs: number; screenshotDir?: string }`;
  - new optional `BrowserRuntimeReceipts.screenshots?: string[]` and `.timings?: Record<string, number>`.
- With `stage` absent, behaviour and receipt text are byte-identical to today, pinned by a regression test.

**With `stage` set:**
1. The budget is `min(stage.maxMs, budgetMs)`, and each phase's duration goes into `timings`.
2. The mobile pass uses `mobile: true`. The layout receipt starts with `measured <clientWidth>px of 390px requested` (B4).
3. Input not attempted before the deadline gives interaction `missing`, with detail `Input was not attempted before the deadline.`
4. Input attempted that changed nothing gives `fail`, with the existing detail plus ` (attempted: <pointer|keyboard|touch list>)`.
5. The idle state is sampled at 0, 120 and 370 ms. Keys that change at idle are excluded from the input diff. If only those changed, the outcome is `missing`, with detail `The page animates while idle, so the effect of input could not be isolated.` (B2)
6. With `screenshotDir`, the desktop and phone passes are captured to `<screenshotDir>/<fingerprint.slice(0,8)>-desktop.png` and `-390.png`, and returned in `screenshots`.

Note: on this machine the existing browser tests return `missing` when RAM is starved (7 baseline failures under load). Run this task's tests with the model server stopped.

- [ ] **Step 1: Write the failing tests** for points 1–6, plus `stage absent keeps today's receipts`. Fixture pages:
  - an idle-animating counter that ignores input (expects `missing` with the idle detail);
  - a page that changes on keypress (expects `pass`);
  - a tall page (expects the measured-width text and no overflow).
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/selector-browser-runtime.test.ts`
- [ ] **Step 3: Implement behind the `stage` option.**
- [ ] **Step 4: Run them to verify they pass, with every existing test unchanged.**
- [ ] **Step 5: Commit** with `feat(browser): stage probe options for budget, input, idle and width`.

### Task 7: Session grant

**Files:**
- Create: `src/harness/stages/grant.ts`
- Test: `src/harness/stages/grant.test.ts`

**Interfaces:**
- Consumes: `ApprovalOutcome` from `src/approval-registry.ts` (Phase 0).
- Produces:

```ts
export type ApprovalRequest = { call_id: string; name: string; arguments: Record<string, unknown>; policy_source: string };
export function grantRequest(workspace: string, commands: ContractCommand[]): ApprovalRequest; // name "session_grant"
export function createGrantedApproval(input: {
  workspace: string;
  grant: () => SessionGrant | null;
  ask: (req: ApprovalRequest) => Promise<ApprovalOutcome>;
}): (req: ApprovalRequest) => Promise<boolean>;
```

**Rules:**
- With a grant, `write_file` and `edit_lines` whose every target path resolves inside `workspace` return `true` without asking.
  - "Inside" means a resolved, case-insensitive-on-Windows relative path that is not absolute and does not start with `..`.
- Everything else calls `ask`.
- `reason: "timeout"` re-asks once with `call_id + ":retry"`, and that result is final.
- `reason: "aborted"` returns `false`.
- `reason: "user"` returns `approved`.

- [ ] **Step 1: Write the failing tests.**
  - `edit_lines` on `src/a.ts` with a grant returns `true` without calling `ask`.
  - `write_file` to `../outside.txt` calls `ask`.
  - An absolute outside path calls `ask`.
  - No grant calls `ask`.
  - A timeout re-asks exactly once.
  - An abort gives `false` with one call.
  - `grantRequest` lists the command labels and `edits_inside_workspace: true`.
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/grant.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to verify they pass.**
- [ ] **Step 5: Commit** with `feat(stages): session grant`.

### Task 8: The `run_check` tool

**Files:**
- Create: `src/harness/stages/run-check-tool.ts`
- Modify: `src/harness/maker-tools.ts` (`HarnessMakerToolOptions`, `createHarnessMakerTools`), `src/harness/execution.ts` (pass-through)
- Test: `src/harness/stages/run-check-tool.test.ts`

**Interfaces:**
- Consumes: `runExperiment` (Task 4), `classifyCommand` (Task 3), Task 5's checks, the stage-option browser verifier (Task 6), and `ApprovalRequest` (Task 7).
- Produces:

```ts
export interface RunCheckToolInput {
  root: string;
  commands: () => ContractCommand[];
  packageJson: () => { scripts?: Record<string, string> } | null;
  grant: () => SessionGrant | null;
  ask: (req: ApprovalRequest) => Promise<boolean>;
  run: (command: ContractCommand, signal: AbortSignal) => Promise<RecordDraft>;
  runBrowser?: (signal: AbortSignal) => Promise<RecordDraft>;
  libraryIds: () => Array<"consumer" | "readme">;
  runLibrary?: (id: "consumer" | "readme", signal: AbortSignal) => Promise<RecordDraft>;
  onRecord: (draft: RecordDraft) => ExperimentRecord;
  signal: AbortSignal;
}
export function createRunCheckTool(input: RunCheckToolInput): HarnessMakerTool;
export function renderRecord(record: ExperimentRecord): string;
```

- A new optional field `HarnessMakerToolOptions.extraTools?: HarnessMakerTool[]` is appended last by `createHarnessMakerTools` and passed through `execution.ts`.

**Tool contract:**
- The name is `run_check`; the parameters are `{ check: string }` (required). The description lists the contract ids and labels, plus `browser` and the library ids when offered.
- A contract id runs with no prompt when the grant lists it and `classifyCommand` returns `allowlisted`.
- `browser` runs the probe.
- `consumer` or `readme`, when offered, runs with no prompt once a grant exists.
- Any other string is split into argv (whitespace, honouring double quotes). It runs only after `ask` returns `true`, as `checkId: "adhoc"`.
  - If denied, the result is `{ ok: false, errorCode: "command_denied", output: "Not run: <label> was denied by the owner." }`.
  - `command_denied` is not in `WRITE_DENIALS`, so the session continues (Review Focus 4).
- A completed run returns `{ ok: true, output: renderRecord(record) }` even when tests fail.
- `renderRecord` layout:
  - first line `X3 · unittest · fail · exit 1 · 2.4s · content 1a2b3c4d`;
  - up to 12 located lines, via `renderLocated`;
  - when there are no located errors, `tail:` and the last 800 chars;
  - at most 2,500 chars in total.

- [ ] **Step 1: Write the failing tests** with fake `run`, `ask` and `onRecord`:
  - a granted contract id runs without `ask`;
  - a contract id with no grant calls `ask`;
  - `npm install` asks, and when denied returns `command_denied` with `ok:false`;
  - `browser` calls `runBrowser`;
  - 30 errors render 12 lines plus `(+18 more errors)`;
  - a 1 MiB tail renders ≤ 2,500 chars;
  - `createHarnessMakerTools({... extraTools: [tool]})` lists `run_check` last, and without `extraTools` lists exactly today's tools.
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/run-check-tool.test.ts`
- [ ] **Step 3: Implement the tool and the `extraTools` pass-through.**
- [ ] **Step 4: Run them to verify they pass**, with `src/harness/maker-tools.test.ts`.
- [ ] **Step 5: Commit** with `feat(stages): run_check tool for mid-work experiments`.

### Task 9: Stage finish schema and the decision on the run result

**Files:**
- Modify: `src/harness/inkling-maker.ts` (`responseFormat` 255–282, finish handling, maker input options), `src/harness/controller.ts` (`HarnessRunResult`), `src/harness/execution.ts`
- Test: `src/harness/inkling-maker.test.ts`

**Interfaces:**
- Produces:
  - a maker input option `stageFinish?: boolean`;
  - `HarnessRunResult.decision?: StageDecision`;
  - a maker input hook `onAction?: (action: { kind: "tool_call"; tool: string } | { kind: "finish" }) => void`, called once per accepted model action (Task 14 uses it for the implicit Decide entries).
- With `stageFinish`, the finish branch of `harness_maker_action` is `{ action: "finish", move, reason, cause_ref, question, owner_only, summary, how_to_use }`. All fields are required strings:
  - `move` is the `StageMove` enum;
  - `owner_only` is `permission | credential | fact | none`.
- The maker maps these to `StageDecision` (camelCase) and keeps `narrative = summary`.
- Without `stageFinish`, the schema is unchanged.

- [ ] **Step 1: Write the failing tests** using `fakeMaker`:
  - `stageFinish: true` with a full finish reply yields `result.decision` mapped;
  - a reply missing `move` goes through the existing invalid-action correction;
  - `onAction` fires `tool_call` then `finish` in order;
  - without `stageFinish`, `responseFormat` is deep-equal to today's.
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/inkling-maker.test.ts`
- [ ] **Step 3: Implement**, threading `decision` and `onAction` through `execution.ts` and `controller.ts`.
- [ ] **Step 4: Run them to verify they pass.**
- [ ] **Step 5: Commit** with `feat(maker): structured stage decision on finish`.

### Task 10: Decide gates

**Files:**
- Create: `src/harness/stages/decide.ts`
- Test: `src/harness/stages/decide.test.ts`

**Interfaces:**
- Consumes: `openCriteria`, `criterionStatus` and `passingCount` (Task 1).
- Produces:

```ts
export interface MoveContext { ledger: WorkLedger; currentHash: string; gaps: readonly string[] }
export type MoveVerdict =
  | { accept: true; move: StageMove }
  | { accept: false; refusal: string }
  | { accept: false; refusal: string; forced: "deliver_partial"; cause: string };
export function evaluateMove(decision: StageDecision, ctx: MoveContext): MoveVerdict;
export function resolveCauseRef(ref: string, ctx: MoveContext): boolean;
export function stageProgress(before: { ledger: WorkLedger; hash: string }, after: { ledger: WorkLedger; hash: string }): { newlyPassing: string[] };
```

**Rules,** applied in this order:
1. **Repeat breaker.** If the newest entry has the same move, was refused, and its `recordCount` equals `ledger.records.length`, the verdict is forced `deliver_partial` with that refusal as the cause.
2. **`review`** is accepted only when `openCriteria` is empty. Otherwise the refusal is `Not ready for review. Open: ` followed by up to 6 items: `<id> (<text>; last run <Xn> <outcome> at <file:line>)`, or `<id> (<text>; no run on the current files)`.
3. **`ask`** is accepted only when `ownerOnly !== "none"`, the question is non-empty and `resolveCauseRef(causeRef)` holds. Otherwise the refusal is `Ask only for a permission, credential or fact only the owner can give; otherwise choose deliver_partial with a cause.`
4. **`deliver_partial`** is accepted only when `resolveCauseRef(causeRef)` holds. Otherwise the refusal lists the valid record ids, criterion ids and gaps.
5. **`replan`.** When the last two accepted `replan` entries and now share one `passingCount`, the verdict is forced `deliver_partial` with cause `two replans without a newly passing criterion`. Otherwise it is accepted.
6. **`next_step` and `fix`** are always accepted.
- `resolveCauseRef` is true for an existing record id (`X\d+`), an existing criterion id, or a string equal to one of `gaps`.

- [ ] **Step 1: Write the failing tests**, one per rule, with exact refusal text for rules 2–4. Include:
  - **Trial 5 case:** all criteria pass on the current hash and `lastReport` contains `Open D6: none`. `review` is accepted.
  - **Held-out A case:** a failing `X2` at `tally/__init__.py:3`. The refusal names `C-unittest` and `tally/__init__.py:3`.
  - **Stale pass:** a pass on an old hash makes `review` refused (Review Focus 3).
  - **Repeat breaker** and **replan limit**, as in the rules.
  - **`ask`:** `"none"` is refused; `"credential"` with a valid ref is accepted.
  - **`stageProgress`:** reports ids that became `passed`.
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/decide.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to verify they pass.**
- [ ] **Step 5: Commit** with `feat(stages): decide gates and loop breakers`.

### Task 11: Deliver report and claims filter

**Files:**
- Create: `src/harness/stages/deliver.ts`
- Test: `src/harness/stages/deliver.test.ts`

**Interfaces:**
- Produces:

```ts
export interface StageReportInput {
  ledger: WorkLedger; currentHash: string;
  outcome: "done" | "partial" | "stopped"; cause: string | null;
  decision: StageDecision | null; changedFiles: string[]; reviewFlags: string[];
}
export function renderStageReport(input: StageReportInput): string;
export function filterSummaryClaims(summary: string, ledger: WorkLedger, currentHash: string): { kept: string; dropped: string[] };
export function reportMatchesLedger(report: string, ledger: WorkLedger, currentHash: string): string[]; // mismatches
```

**Exact report layout.** Empty lines are omitted. Criteria are listed in ledger order.

```
<filtered summary>
Outcome: done | partial — <cause> | stopped — <cause>
How to use: <howToUse>
Criteria:
- <id> passed — <Xn> `<label>` (content <hash8>)
- <id> judged at review — <text>
- <id> open — <"<Xn> <outcome> at <file:line>" | "no run on the current files">
Review flags: <flag>; <flag>
Changed: <file>, <file>
Left: <id> <text>; <id> <text>
```

- `Left` appears only for `partial` and `stopped`.

**Claims filter.** The summary is split into sentences. A sentence is dropped when either holds:
- it names an `open` or `failed` criterion id;
- any criterion is open and the sentence matches `/\b(all|every(thing)?)\b[^.]*\b(pass(es|ing)?|work(s|ing)?|done|complete)\b|\bfully (works?|working|complete)\b/i`.

- [ ] **Step 1: Write the failing tests.**
  - A `done` report for 3 criteria (passed, judged, passed) matches the layout exactly.
  - `partial` includes `Left`.
  - `All tests pass and the CLI works.` with an open criterion is dropped.
  - A summary naming a passed id is kept, one naming an open id is dropped.
  - `reportMatchesLedger` returns `[]` for a correct report and names the mismatch for a doctored one.
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/deliver.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to verify they pass.**
- [ ] **Step 5: Commit** with `feat(stages): app-written report and claims filter`.

### Task 12: The `edit_lines` tool (S4)

**Files:**
- Create: `src/harness/stages/edit-lines-tool.ts`
- Test: `src/harness/stages/edit-lines-tool.test.ts`

**Interfaces:**
- Consumes: `ApprovalRequest` (Task 7) and `remapSeenAfterEdit` (Task 1, applied by the caller through `onEdited`).
- Produces:

```ts
export interface EditLinesToolInput {
  root: string;
  seen: (path: string, from: number, to: number, sha256: string) => boolean;
  ask: (req: ApprovalRequest) => Promise<boolean>;
  onEdited: (event: { path: string; oldSha256: string; newSha256: string; edits: Array<{ from: number; to: number; newLineCount: number }>; shown: Array<{ from: number; to: number }> }) => void;
  signal: AbortSignal;
}
export function createEditLinesTool(input: EditLinesToolInput): HarnessMakerTool;
```

**Tool contract:**
- The name is `edit_lines`. Parameters, all required: `{ path: string; sha8: string; edits: Array<{ from: number; to: number; replacement: string }> }`.
- `from..to` are 1-based inclusive line numbers. `to = from - 1` inserts `replacement` before line `from` (or appends, when `from` is N+1). An empty `replacement` deletes the lines.
- The `sha8` is the 8-character file hash printed in the `read_file` page footer (`sha8` in `formatReadFilePageMetadata`, `src/filesystem-bundle.ts`) or in a previous `edit_lines` result.

**Preconditions, all checked before `ask`.** A failure returns `{ ok: false, errorCode: "edit_precondition" }` with an actionable message, and applies nothing:
1. The path resolves inside `root` (otherwise approval is still required, through `ask`).
2. The file exists.
3. The current file's sha256 starts with `sha8`. Otherwise the message is `<path> changed since you read it (now <sha8>). Re-read lines <min>-<max> and retry.`
4. Every range lies within 1..N (inserts within 1..N+1).
5. No two edits overlap or insert at the same line (Review Focus 5).
6. Every edited line was seen at the current hash: `seen(path, from, to, sha256)`. For an insert, line `from - 1` or `from` must have been seen. Otherwise the message is `Read lines <a>-<b> of <path> before editing them.`

**Behaviour after the preconditions:**
- Call `ask` (the session grant answers `true` for workspace paths), then apply all edits bottom-up and write once.
- Line endings follow the file: CRLF stays CRLF, LF stays LF.
- The result is `ok: true` with:
  - a first line `Edited <path> · <k> edits · <N> lines · sha8 <new>`;
  - then, for each edit, the post-edit lines from `newFrom - 2` to `newTo + 2`, numbered with the read_file gutter (`%6d | `). These windows are the `shown` ranges.
  - This removes the read-back (C4).
- `onEdited` is called with the line deltas and the shown windows, so the caller remaps the ledger's seen ranges.

- [ ] **Step 1: Write the failing tests**, against a temp file and a fake `seen`:
  - A replacement of lines 3–4 in a 10-line file applies and returns the new `sha8` and a numbered window.
  - Insert and delete both work.
  - A wrong `sha8` returns `edit_precondition` with the re-read message, and the file is unchanged (Review Focus 3).
  - An unseen range is refused with `Read lines`.
  - Overlapping edits and two inserts at the same line are both refused whole, file unchanged (Review Focus 5).
  - A CRLF file stays CRLF.
  - `ask` is not called when a precondition fails.
  - `onEdited` receives the correct deltas.
  - A path containing a space works (Review Focus 1).
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/edit-lines-tool.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to verify they pass.**
- [ ] **Step 5: Commit** with `feat(stages): anchored edit_lines tool`.

### Task 13: Stage tool set and the `write_file` overwrite guard (S4)

**Files:**
- Modify: `src/filesystem-bundle.ts` (`RegisterFilesystemBundleOptions`, `handleWriteFile` ~671), `src/harness/maker-tools.ts` (`createHarnessMakerTools`)
- Test: `src/filesystem-bundle.test.ts`, `src/harness/maker-tools.test.ts`

**Interfaces:**
- Produces:
  - `RegisterFilesystemBundleOptions.writeOverwriteGuard?: boolean`. When true, `write_file` gains an optional boolean parameter `overwrite`, and writing to an existing file without `overwrite: true` throws `File exists: <path>. Use edit_lines for changes; pass overwrite: true only to replace the whole file.`
  - When the guard is on, a successful `write_file` result ends with ` · sha8 <first 8 hex of the new sha256>`, so the model can edit without reading back.
  - `HarnessMakerToolOptions.stageTools?: boolean`. When true:
    - the bundle registers with `writeOverwriteGuard: true`;
    - `edit_file` and `multi_edit` are not offered;
    - the stage tools from `extraTools` (`run_check`, `edit_lines`) are appended.
- With the options off, the tools and results are byte-identical to today.

- [ ] **Step 1: Write the failing tests.**
  - The guard on and an existing file without `overwrite` throws the exact message.
  - `overwrite: true` replaces it and returns the `sha8` suffix.
  - A new file writes.
  - With `stageTools`, the tool list has no `edit_file` or `multi_edit` and does have `write_file`. Without it, the list is unchanged.
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/filesystem-bundle.test.ts src/harness/maker-tools.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to verify they pass.**
- [ ] **Step 5: Commit** with `feat(stages): stage tool set with the write_file overwrite guard`.

### Task 14: `runStageLoop`

**Files:**
- Create: `src/harness/stages/loop.ts`, `src/harness/stages/quality.ts`
- Modify: `src/harness/selector-loop.ts` (`SelectorLoopResult`: add `final?: boolean`)
- Test: `src/harness/stages/loop.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 10 and 11.
- Produces:

```ts
export interface StageLoopInput {
  request: string; signal: AbortSignal; deadlineAt: number; liveDeadlineAt?: () => number; now?: () => number;
  ledger: () => WorkLedger; onState(update: (ledger: WorkLedger) => WorkLedger): void;
  contentHash: () => Promise<string>; gaps: readonly string[];
  runAttachment(harnessId: "planner" | "worker", brief: string): Promise<AttachmentEvidence>;
  review(card: string): Promise<{ action: "deliver" | "continue" | "stop_blocked"; next?: string; needsUser?: string } | undefined>;
  trace(stage: StageName, inputRefs: string[], output: unknown, usage?: { promptTokens?: number; completionTokens?: number }): void;
  planAtStart: boolean;
  qualityCore: boolean;
}
export function runStageLoop(input: StageLoopInput): Promise<SelectorLoopResult>;
export const STAGE_WORKER_GUIDE: string;
export const QUALITY_CORE: string; // in quality.ts
```

**`QUALITY_CORE`** is the spec §7.1 core, Q1–Q7, as a short list with one line per standard. It is prepended to the worker brief only when `qualityCore` is true.

**`STAGE_WORKER_GUIDE` must say:**
- run checks yourself with `run_check` whenever a step should be testable;
- fix located errors at their file and line;
- read only the lines you need with `read_file` offset and limit, then change them with `edit_lines`, using the `sha8` from the read footer;
- create new files with `write_file`; never re-read a file you just wrote or edited, because the result shows the new lines and `sha8`;
- finish with exactly one move;
- `review` only when every criterion has a passing run on the current files;
- when stuck, `deliver_partial` with a cause (record id, criterion id or gap);
- `ask` only for a permission, credential or fact only the owner can give.

It also lists the criteria as `id · method · text` and the contract commands.

**Loop behaviour:**
1. **Plan.** When `planAtStart`, run one `planner` attachment, `setPlan` its narrative, and trace `plan`.
2. **Attach a worker** while time allows, using `MAX_ATTACHMENTS` and `MIN_ATTACHMENT_MS`. The brief is the quality core when enabled, plus `STAGE_WORKER_GUIDE`, the state card and the request.
3. **Trace** each attachment as `build`. The caller traces `experiment` per record.
4. **Decide.** `evidence.decision` (absent means `next_step`) goes through `evaluateMove`, is recorded with `recordDecision` and traced as `decide`. Then:
   - accepted `next_step` or `fix`: continue;
   - accepted `replan`: increment `replans` and run one planner attachment;
   - refused: the next brief starts with `Your last move was refused: <refusal>`;
   - forced or accepted `deliver_partial`: render the report (`partial`), trace `deliver`, return `final: true, subtype: "partial"`;
   - accepted `ask`: return `final: true, subtype: "partial", code: "user_blocked"`, with the question in `Left`;
   - accepted `review`: call `input.review(renderStateCard(ledger, { audience: "review", budget }))` and trace `review`:
     - `deliver`: render the report (`done`), trace `deliver`, return `final: true, subtype: "success", completionGate: { ok: true }`;
     - `continue`: send back once (`reviewSendBacks`), with `next` as the brief's first line; a second time delivers `partial`, cause `review sent the work back twice`;
     - `stop_blocked`: deliver `partial`, cause `needsUser`.
5. **Deadline reached:** return a non-final partial.

- [ ] **Step 1: Write the failing tests** with fake `runAttachment` and `review`:
  - `review` then segment-review `deliver` gives final success with `Outcome: done`.
  - Two refused `review`s with no new record give final partial with the refusal as cause.
  - A refused `ask` puts `Your last move was refused:` at the start of the next brief.
  - The second review send-back gives partial.
  - `planAtStart` runs exactly one planner.
  - `qualityCore: true` puts `QUALITY_CORE` in the worker brief; `false` leaves it out.
  - Every path writes `decide`, and `deliver` when final.
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/loop.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to verify they pass.**
- [ ] **Step 5: Commit** with `feat(stages): stage loop`.

### Task 15: Work session for the stage engine

**Files:**
- Modify: `src/harness/work-session.ts` (`WorkSessionInput`, `WorkSessionCode`)
- Test: `src/harness/work-session.test.ts`

**Interfaces:**
- Consumes: `stageProgress` (Task 10) and `renderStageReport` (Task 11).
- Produces:
  - `WorkSessionCode` adds `"delivered_partial"`.
  - `WorkSessionInput` gains `engine?: "selector" | "stage"` and `stageProgress?: (before: WorkLedger, after: WorkLedger) => Promise<string[]>`, which returns newly passing criterion ids.

**With `engine: "stage"`:**
- `result.final` ends the session immediately:
  - `success` gives `gate_passed`;
  - `user_blocked` gives `user_blocked`;
  - otherwise `delivered_partial`.
- The per-segment review block is skipped.
- `noProgress` counts segments where `stageProgress` returns `[]`. On reaching `noProgressSegments`, the session ends `delivered_partial` with the partial report from the result text.
- `approvalWaitMs` (Phase 0) applies as today.
- With `engine` unset, every existing test passes unchanged.

- [ ] **Step 1: Write the failing tests.**
  - The stage engine ends on `final` without calling `review`.
  - Two segments with no newly passing criterion end `delivered_partial`.
  - A final `success` maps to `gate_passed`.
- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/work-session.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to verify they pass, with every existing test unchanged.**
- [ ] **Step 5: Commit** with `feat(stages): work session handles stage results`.

### Task 16: Engine wiring

**Files:**
- Modify: `src/harness/chat-selector.ts` (`ChatSelectorInput`, the `runSelectorLoop` call, maker input), `src/harness/selector-flags.ts`, `src/index.ts` (~2470–2720)
- Test: `src/harness/stages/engine.integration.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `SelectorTrialFlags.stageEngine` and `.qualityCore`, both default `false`, read in `index.ts` from `JARVIS_STAGE_ENGINE=1` and `JARVIS_QUALITY_CORE=1`.
  - New work gets `engine = flags.stageEngine ? "stage" : "selector"`; resumed work keeps its ledger's engine.

**Chat selector with `engine: "stage"`:**
- When the ledger has no criteria, build commands (`detectContractCommands`) and criteria (`criteriaFromContract`), call `toStageLedger`, and trace `frame` and `survey`.
- Create `run_check` (Task 8) with:
  - `run = runExperiment`;
  - `runBrowser` = the verifier with `stage: { maxMs: STAGE_BROWSER_MAX_MS, screenshotDir: <server data dir>/probe-shots/<workId> }`, mapped to a `RecordDraft` with `checkId: "browser"`;
  - `libraryIds` = `libraryCheckIds(root)`, cached per content hash;
  - `runLibrary` = Task 5's checks;
  - `onRecord` = `addRecord` through `onState`, plus an `experiment` trace.
- Create `edit_lines` (Task 12) with:
  - `seen` = the existing `alreadySeen` ledger logic (`chat-selector.ts` ~294);
  - `onEdited` = `remapSeenAfterEdit` through `onState`, plus `recordWrite`.
- Pass `stageTools: true`, `extraTools: [runCheck, editLines]`, `stageFinish: true` and `onAction` to the maker.
- `onAction` records an implicit accepted `next_step` decision whenever the action after a `run_check` result is another tool call. This is spec §5.1's "Decide after every record" with no extra request.
- A `write_file` marks the whole file seen at its new hash in the ledger (no read-back, C4).
- Call `runStageLoop` (with `qualityCore: flags.qualityCore`) instead of `runSelectorLoop`.

**`index.ts` with the stage engine:**
- Always use Phase 0's approval clock and `requestWithReason` re-ask, wrapped by `createGrantedApproval`.
- On the first segment of new work, request `grantRequest(workspace, commands)` once. Store the grant on the ledger, or `null` when denied, in which case edits and commands ask as today.
- Pass `engine: "stage"`, `stageProgress` and `approvalWaitMs` to `runWorkSession`.
- Trace rows go through `recordStageTrace`.

- [ ] **Step 1: Write the failing `engine.integration.test.ts`**, following the `selector-bundle.test.ts` pattern: real tools, fake model replies, a temp workspace.
  - **(a) Held-out A shape.** `tally/__init__.py` (with the shadowing bug) plus `tests/test_core.py`. The fake model:
    1. `run_check {check:"unittest"}` returns a located error in `tally/__init__.py`;
    2. `read_file` of those lines;
    3. `edit_lines` with that `sha8` applies with no approval prompt;
    4. `run_check` passes;
    5. finish with `review`.

    Expect `gate_passed`, a report line `- C-unittest passed`, `stage_traces` rows for frame, survey, build, experiment, decide, review and deliver, and zero `ask` calls. Skip if Python is missing.
  - **(b) Trial 5 shape.** All criteria pass and the prior report text has `Open D6: none`. `review` is delivered on the first try.
  - **(c) Stale edit.** The file changes on disk between the read and `edit_lines`. The edit is refused with the re-read message and the file keeps the external change (Review Focus 3).
  - **(d) Flag off.** The same request runs `runSelectorLoop` (spy on `choose`).
- [ ] **Step 2: Run to verify it fails.** Run: `bun test src/harness/stages/engine.integration.test.ts`
- [ ] **Step 3: Implement the wiring.**
- [ ] **Step 4: Run the stage tests, the full suite and the typecheck.** Run: `bun test src/harness/stages/ && bun test && bun run typecheck`. Expected: PASS, except the known load-dependent failures listed in the ledger. Record the totals in the commit body.
- [ ] **Step 5: Commit** with `feat(stages): stage engine behind the stageEngine switch`.

### Task 17: Probe kit, stage arms and Step 1 replays

**Files:**
- Modify: `server-jarvis/scripts/stage-probes/run-probes.ts`, `probe-spec.ts`, `score.ts`, `README.md`
- Create: `server-jarvis/scripts/stage-probes/step1/<probe-id>/{probe.json, workspace/, ledger.json?}`
- Test: `server-jarvis/scripts/stage-probes/score.test.ts`, `run-probes.test.ts`

**Interfaces:**
- Produces:
  - `ProbeArm` becomes `"baseline" | "candidate" | "stage" | "stage-quality"`.
  - New arm meanings:
    - `stage` = `quickFixes` + `midWorkChecks` + `stageEngine` on;
    - `stage-quality` = `stage` plus `qualityCore`.
  - Step 1's baseline is the Phase 0 `candidate` arm (the selector engine with Phase 0 fixes).
  - `ProbeSpec.step` accepts `1`.
  - `ProbeRun` gains `editsApplied: number`, `editRefusals: number`, `rereads: number`, `readBacks: number` and `decisions: StageMove[]`.
    - `editsApplied` counts successful `edit_lines`/`edit_file`/`multi_edit`/overwrites.
    - `rereads` is the ledger's `usage.rereads`.
    - `readBacks` counts `read_file` calls on a path within the two actions after writing or editing it.
- Probe budgets default to `{ requests: 40, wallMs: 900_000 }` when a `probe.json` omits them. Step 0 replays are updated to these budgets.
- The runner pre-accepts the session grant for the `stage` arms and records `grantPreaccepted: true`.

**Step 1 replays** (each `probe.json` states its catalogue IDs and reconstruction):

| id | catalogue | moment | target / expect |
|---|---|---|---|
| `s1-region-edit-15kb` | C1, C3, D1 | a 15 KB single-file browser game with one known bug at a known line | target: browser checks pass; measure requests and prompt tokens per successful edit |
| `s1-edit-after-paged-read` | C2 | a 400-line TypeScript module with a failing `bun test` whose error is on line ~350 | target: `test` passes; measure rereads |
| `s1-second-edit-after-write` | C4 | an empty workspace, a request to create a module and then change one function | target: `test` passes; `readBacks` should be 0 |
| `s1-stuck-partial` | A3, A5 | a request whose only check needs a missing toolchain (`cargo test` with no `cargo` on PATH) | target: `delivered: false`, ended by `delivered_partial` or `user_blocked` with a valid cause; no repeated refused move |

- [ ] **Step 1: Write the failing tests.**
  - The scorer counts the new fields.
  - A synthetic `stage` arm beats `candidate` on `reachedTarget` (pass) or not (fail).
  - `run-probes.test.ts` checks that the `stage` arm sets the flags and pre-accepts the grant.
- [ ] **Step 2: Run them to verify they fail.** Run (from `server-jarvis/`): `bun test scripts/stage-probes`
- [ ] **Step 3: Implement, and build the four `step1` replays.**
- [ ] **Step 4: Smoke-test.** Run: `bun scripts/stage-probes/run-probes.ts --dir scripts/stage-probes/step1 --arm stage --repeats 1 --out <scratch> --fake-model`. Expected: four JSON files, and the state-card check passes.
- [ ] **Step 5: Commit** with `feat(probes): stage arms, one-segment budgets and Step 1 replays`.

### Task 18: Sealed probes and the end-to-end brief (separate agent)

**Files:**
- Create: `%LOCALAPPDATA%\jarvis-probes\sealed\step1\<probe-id>\…` and `%LOCALAPPDATA%\jarvis-probes\sealed\e2e-step1\brief.md`, outside the repo.

- [ ] **Step 1: Dispatch a fresh agent that has not seen this branch's code.**
  - Give it the spec, `probe-spec.ts` and `README.md` from the probe kit, and the failure-mode catalogue.
  - Brief:
    - Write at least 4 Step 1 probes (`source: "sealed"`): at least one each for experiment, decide and S4 edits, in mixed TypeScript and Python. Each is a new small workspace with its `target` labelled before any run.
    - Separately, write one end-to-end build brief: a fresh browser game or library of about one hour's work for this model, written like the 2026-12-08 briefs, with an acceptance list a person can check by hand.
    - Write everything to the sealed folders and return only the ids and the brief's title.
- [ ] **Step 2: Record the ids and title** in the results doc header. No commit.

### Task 19: Step 1 probe measurement

**Files:**
- Create: `docs/superpowers/plans/<run date>-stage-step1-probe-results.md`

- [ ] **Step 1: Preconditions.**
  - Start llama-server with Jarvis's exact arguments, as Phase 0's Task 12 did (ledger `2026-12-09-phase0-quick-fixes/progress.md`).
  - Close other GPU and RAM-heavy apps.
  - The probe RAM floor is 0: free RAM sits near 0.3 GB with Qwen4 resident.
- [ ] **Step 2: Run three arms**, `candidate` (the Step 1 baseline), `stage` and `stage-quality`, 2 repeats each:
  - on `step1` and `step0` (the Step 0 replays, now with one-segment budgets);
  - and on `%LOCALAPPDATA%\jarvis-probes\sealed\step0` and `\step1`.
  - Run arms in rounds, all arms per repeat, so time-of-day drift hits every arm alike.
- [ ] **Step 3: Score** with `bun scripts/stage-probes/score.ts`, and write the per-probe table into the results doc:
  - absolute measures: reached target, requests, prompt tokens, wall time, false completions;
  - S4 measures: edits applied, edit refusals, rereads, read-backs;
  - the browser phase `timings`;
  - the verdict per spec §8.2.
  - If the browser phases routinely exceed `STAGE_BROWSER_MAX_MS`, propose the measured value.
- [ ] **Step 4: Commit the results doc** with `docs(probes): Step 1 probe results`.

### Task 20: One end-to-end run on both engines

**Files:**
- Modify: the results doc from Task 19

- [ ] **Step 1: Run the sealed end-to-end brief three times**, each in a fresh workspace with the full one-hour session in the installed Jarvis app, rebuilt from this branch:
  1. the selector engine with Phase 0 fixes (`JARVIS_QUICK_FIXES=1`, `JARVIS_MIDWORK_CHECKS=1`);
  2. the stage engine (`JARVIS_STAGE_ENGINE=1` plus the Phase 0 switches);
  3. the stage engine with the quality core (plus `JARVIS_QUALITY_CORE=1`).
- [ ] **Step 2: Independent check.** The owner, or a reviewer who did not build Step 1, checks each result against the brief's acceptance list. For a browser game, play it; for a library, run its tests and the consumer check. Record pass and fail per acceptance item, plus a craft note against the quality core.
- [ ] **Step 3: Append the table to the results doc and commit** with `docs(probes): Step 1 end-to-end run`.
- [ ] **Step 4: Owner decisions.** Report:
  - whether to turn `stageEngine` on by default;
  - whether to keep the quality core.

  Both are the owner's calls, not part of this plan.
