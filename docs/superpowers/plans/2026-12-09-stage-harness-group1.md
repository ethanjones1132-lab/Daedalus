# Stage Harness, Group 1 Implementation Plan

> **Status: DEFERRED, do not execute.** Superseded on 2026-12-09 by `2026-12-09-phase0-quick-fixes.md`, after a whole-plan review approved by the owner (spec §8, revised).
> - This plan becomes the starting point for **Step 1**: the stage machine together with the S4 Build mechanics, re-planned after Phase 0's probe results.
> - When re-planning, reuse Phase 0's modules instead of the duplicates here:
>   - `harness/locate-errors.ts` replaces this plan's `stages/locate.ts`;
>   - Phase 0's approval clock and `requestWithReason` replace Task 7's versions;
>   - Phase 0's F1 fix replaces Task 3;
>   - Phase 0's probe kit replaces Task 13's runner.
> - Split Task 12 before executing it.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Land the stage engine's first group behind a `stageEngine` switch. It covers four pieces:
- the model runs checks mid-work and gets located results (S5 Experiment);
- it picks its next move as structured output, under app-owned gates (S7 Decide);
- the app writes the final report (S9 Deliver);
- the group is measured with short stage probes.

**Architecture:**
- **New module.** A `server-jarvis/src/harness/stages/` module holds the stage types, the ledger v3 helpers, command detection, located-error parsing, the experiment runner, the `run_check` tool, the Decide gates, the report renderer, traces and `runStageLoop`.
- **Plugging into the existing path.** `runChatHarnessSelector` swaps `runSelectorLoop` for `runStageLoop` when the work's ledger says `engine: "stage"`, and `runWorkSession` handles the stage engine's final results. The engine is fixed at session start.
- **Interim behaviour (spec §8.1).** Frame, Survey and Plan are filled by today's `deriveContract`, minimal command detection and the planner. Review is filled by today's segment review.

**Tech Stack:** Bun + TypeScript (`server-jarvis`), `bun test`, SQLite via `bun:sqlite`, llama.cpp with strict `json_schema` decoding, headless Chromium (existing browser verifier).

**Spec:** `docs/superpowers/specs/2026-12-09-stage-harness-design.md` (approved 2026-12-09). Failure IDs (A1, B5, …) refer to `docs/superpowers/plans/2026-12-08-qwen4-failure-modes.md`.

## Global Constraints

- **Run commands from `server-jarvis/`.** One test file: `bun test src/harness/<path>.test.ts`. Typecheck: `bun run typecheck`. Full suite: `bun test`.
- **The old engine is unchanged when `stageEngine` is off.**
  - Every change to shared code (`selector-browser-runtime.ts`, `inkling-maker.ts`, `maker-tools.ts`, `work-session.ts`, `chat-selector.ts`, `approval-registry.ts`) is opt-in through a new option whose default keeps today's behaviour.
  - All existing tests must stay green.
- **The engine is fixed at session start** and recorded in the ledger (`engine`). A resumed ledger with no `engine` field is `"selector"`. There is no engine switching inside a session.
- **Ledger version 3.** New fields are optional; `version: 2` ledgers load and run on the old engine as today.
- **Structured output.** Every stage output uses the existing strict decoding (`response_format: { type: "json_schema", strict: true }`). No prose parsing in the stage engine; `applyReport` is not called by it.
- **Contract-command allowlist.** These run freely after the session grant:
  - `bun test`;
  - `bun run <script>`, `npm test` and `npm run <script>`, for scripts present in the workspace `package.json`;
  - `tsc --noEmit` via the workspace's `node_modules/.bin/tsc`;
  - `node --test`;
  - `python -m unittest …` and `python -m pytest …`;
  - `python -m <workspace package> …`;
  - `cargo test`;
  - running a workspace entry file with its runtime (`bun <file>`, `node <file>`, `python <file>`).
- **Never allowlisted (they always ask):**
  - package installs: `npm install|i|add`, `bun add|install`, `pip install`;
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
  - Captured output is capped at 4 MiB.
  - Located errors: at most 50 kept per record; the tool result shows at most 12; the rest are counted.
- **Stage browser probe budget:** starting value 45,000 ms (`STAGE_BROWSER_MAX_MS`). Spec open item 3: it is measured during the probe run and adjusted there.
- **Session grant.** Shown once at session start: create and edit files inside the workspace, plus the list of contract commands. Paths outside the workspace, deletions and non-allowlisted commands still ask.
- **Approval waits do not spend the stage engine's session clock.** An approval that times out or is aborted is not a rejection: a timeout re-prompts once, an abort cancels.
- **Stop when stuck.** The default is `deliver_partial`. `ask` is accepted only for something only the owner can give: `permission`, `credential` or `fact`.
- **Measure, not target.** Sealed probes are written by a separate agent, stored outside the repo, and never read by whoever implements Tasks 1–14.
- **Commits.** Conventional commits; each message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Keep LF line endings in any file a script writes (`newline="\n"` in Python).

## Review Focus

1. **Workspace paths with spaces or backslashes** (for example `C:\Projects\Corvus VST\…`). Commands still run, and located errors come back as workspace-relative forward-slash paths. Pinned in Task 4 and Task 5.
2. **A command that never exits** (a dev server, an infinite loop in a test). The record says `timeout` within the timeout plus 2 s, and no orphan process survives. Pinned in Task 5.
3. **Megabytes of output** (a test suite printing a huge log). The record stays bounded (4 MiB capture, 50 errors, 800-char tail) and the tool result stays under 2,500 chars. Pinned in Task 5 and Task 8.
4. **Files change after a passing run.** A record made on older content never counts toward `review` or the report. Pinned in Task 1 and Task 10.
5. **The model asks to run an install or fetch command, and the owner denies it.** The tool result says it was not run and the session continues; the denial is not `write_denied` and does not end the session. Pinned in Task 8.

---

## File Structure

| File | Responsibility |
|---|---|
| `src/harness/stages/types.ts` (create) | Stage, criterion, command, record, decision types |
| `src/harness/stages/ledger.ts` (create) | Ledger v3 helpers: criteria, records, statuses, decisions |
| `src/harness/stages/workspace-hash.ts` (create) | Content hash of the workspace's text files |
| `src/harness/stages/traces.ts` (create) | `stage_traces` table and writer |
| `src/harness/stages/commands.ts` (create) | Minimal command detection, allowlist, criteria from contract |
| `src/harness/stages/locate.ts` (create) | Located-error parsing for tsc, bun/node, Python |
| `src/harness/stages/experiment.ts` (create) | Runs one command into a record |
| `src/harness/stages/grant.ts` (create) | Session grant, granted approval wrapper |
| `src/harness/stages/run-check-tool.ts` (create) | The `run_check` maker tool and record rendering |
| `src/harness/stages/decide.ts` (create) | Move gates, progress, loop breakers |
| `src/harness/stages/deliver.ts` (create) | App-written report and claims filter |
| `src/harness/stages/loop.ts` (create) | `runStageLoop` |
| `src/harness/work-ledger.ts` (modify) | `version: 2 \| 3` plus optional stage fields, cloned in `cloneLedger` |
| `src/harness/selector-checkpoints.ts` (modify) | v3 save/load, compaction caps, F1 query, trace table migration |
| `src/harness/selector-browser-runtime.ts` (modify) | Opt-in stage probe options |
| `src/approval-registry.ts` (modify) | `requestWithReason` |
| `src/harness/work-session-limits.ts` (modify) | `createSessionApprovalClock` |
| `src/harness/maker-tools.ts`, `src/harness/inkling-maker.ts`, `src/harness/execution.ts`, `src/harness/controller.ts` (modify) | `extraTools`, stage finish schema, `decision` on the run result |
| `src/harness/work-session.ts`, `src/harness/chat-selector.ts`, `src/harness/selector-flags.ts`, `src/index.ts` (modify) | Engine selection and wiring |
| `server-jarvis/scripts/stage-probes/` (create) | Probe format, runner, scorer, group 1 replay probes |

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
export interface LocatedError { file: string | null; line: number | null; column: number | null; message: string }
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

- [ ] **Step 1: Write the failing tests** in `stages/ledger.test.ts`:
  - `toStageLedger` sets `version: 3`, `engine: "stage"`, the criteria and commands, `records: []`, `decisions: []`, `replans: 0` and `reviewSendBacks: 0`.
  - `addRecord` assigns ids `X1`, `X2`, … and the current `boundaryLabel`. It fills `criterionIds` with:
    - every criterion whose method is `{kind:"command", commandId: draft.checkId}`;
    - every `browser_probe` criterion when `draft.kind === "browser"`.
  - `addRecord` keeps only the newest 60 records.
  - `criterionStatus`:
    - a passing record whose `contentHash` equals `currentHash` gives `passed`;
    - the same record against a different hash gives `open` (Review Focus 4);
    - a failing record on the current hash gives `failed`;
    - a `judged_at_review` method gives `judged_at_review`;
    - a `file_present` method gives `passed` only when the path exists under `ledger.workspace`.
  - `openCriteria` excludes `passed` and `judged_at_review`.
  - `recordDecision` appends with a boundary and keeps the newest 40.

- [ ] **Step 2: Run to verify failure.**
  - Run: `bun test src/harness/stages/ledger.test.ts`
  - Expected: FAIL, module not found.

- [ ] **Step 3: Implement the types and helpers.**
  - Widen `WorkLedger` and extend `cloneLedger` to deep-copy the new arrays.
  - In `compactLedger`, keep the same 60/40 caps.
  - `saveLedgerToDb` writes `ledger.version`; `loadLedger` accepts 2 or 3.

- [ ] **Step 4: Add a round-trip test** to `selector-checkpoints.test.ts`:
  - A v3 ledger with records and decisions saved and loaded into an isolated `dbPath` is equal.
  - A v2 ledger still loads with no `engine` field.

- [ ] **Step 5: Run both files and the typecheck.**
  - Run: `bun test src/harness/stages/ledger.test.ts src/harness/selector-checkpoints.test.ts && bun run typecheck`
  - Expected: PASS.

- [ ] **Step 6: Commit** with `feat(stages): stage types and ledger v3 fields`.

### Task 2: Workspace content hash and stage traces

**Files:**
- Create: `src/harness/stages/workspace-hash.ts`, `src/harness/stages/traces.ts`
- Modify: `src/harness/selector-checkpoints.ts` (`migrateSelectorJournal` ~98)
- Test: `src/harness/stages/workspace-hash.test.ts`, `src/harness/stages/traces.test.ts`

**Interfaces:**
- Produces: `workspaceContentHash(root: string): Promise<string>`.
  - It hashes, in sorted path order, `relativePath + "\0" + bytes + "\0"` for every file under `root`.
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
  - The hash is stable across two calls.
  - The hash changes when a source file changes.
  - The hash does not change when `node_modules/x.js` changes.
  - A path with a space (`dir with space/a.py`) is included.
  - `recordStageTrace` returns seq 1 then 2 for one work id.
  - `listStageTraces` returns both in order with the output JSON parsed.
  - Traces for two work ids do not mix.

- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/workspace-hash.test.ts src/harness/stages/traces.test.ts`

- [ ] **Step 3: Implement.** Open the database the way `selector-checkpoints.ts` does (`openJournalDb`).

- [ ] **Step 4: Run them to verify they pass.** Run the same command. Expected: PASS.

- [ ] **Step 5: Commit** with `feat(stages): workspace content hash and stage traces`.

### Task 3: Workspace-scoped file ownership (F1)

**Files:**
- Modify: `src/harness/selector-checkpoints.ts` (`resumeWorkWrite` ~513–545)
- Test: `src/harness/selector-checkpoints.test.ts`

**Interfaces:**
- `resumeWorkWrite({ workId, path, sha256, dbPath? })` keeps its signature. The ownership lookup only matches rows whose work belongs to the same workspace: `SELECT f.work_id, f.sha256 FROM selector_work_files f JOIN selector_work_ledger l ON l.work_id = f.work_id WHERE f.path = ? AND l.workspace = ?`. The legacy handoff branch is scoped the same way.

- [ ] **Step 1: Write the failing test** `different workspaces never conflict on the same relative path`.
  - Save work A (workspace `C:/w/a`) with `index.html` written.
  - `resumeWorkWrite` for work B (workspace `C:/w/b`) and `index.html` returns `reason: "new_write"`, not `"different_work"`.
  - Keep a second test proving that same-workspace ownership still returns `"different_work"`.

- [ ] **Step 2: Run it to verify it fails.** Run: `bun test src/harness/selector-checkpoints.test.ts -t "different workspaces"`

- [ ] **Step 3: Scope both queries by workspace.** Normalise the workspace the same way `saveLedgerToDb` stores it.

- [ ] **Step 4: Run the whole file.** Run: `bun test src/harness/selector-checkpoints.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** with `fix(selector): scope file ownership to the workspace`.

### Task 4: Minimal command detection, allowlist, criteria

**Files:**
- Create: `src/harness/stages/commands.ts`
- Test: `src/harness/stages/commands.test.ts`

**Interfaces:**
- Consumes: `TaskContract` and `Requirement` from `selector-contract.ts` (`Requirement.verifierIds`).
- Produces:
  - `detectContractCommands(root: string): Promise<ContractCommand[]>`
  - `classifyCommand(argv: string[], packageJson: { scripts?: Record<string, string> } | null, root?: string): "allowlisted" | "ask"`
  - `criteriaFromContract(contract: TaskContract | undefined, commands: ContractCommand[]): Criterion[]`

**Detection rules**, ids in brackets. Timeouts follow Global Constraints.

| Workspace signal | Command |
|---|---|
| `package.json` with `scripts.test` | [`test`] `bun run test` |
| No test script, but `*.test.{ts,tsx,js,mjs,mts}` files exist | [`test`] `bun test` |
| `scripts.typecheck` | [`typecheck`] `bun run typecheck` |
| Otherwise `tsconfig.json` plus `node_modules/.bin/tsc` | [`typecheck`] `node_modules/.bin/tsc --noEmit` |
| A `tests/` dir with `test_*.py`, or root `test_*.py`, or any directory containing `__init__.py` | [`unittest`] `python -m unittest discover -s tests -t .` (drop `-s tests -t .` when there is no `tests/` dir). This fixes A1's package-layout blind spot. |
| `pytest.ini`, or `[tool.pytest` in `pyproject.toml` | [`pytest`] `python -m pytest -q` |
| `Cargo.toml` | [`cargo_test`] `cargo test` |

**Criteria rules:**
- Each contract requirement becomes a criterion with the same id and text. Its method is chosen like this:
  - a verifier id that maps to a detected command (`bun_test`/`vitest_run` → `test`, `bun_typecheck` → `typecheck`, `python_unittest` → `unittest`, `cargo_test` → `cargo_test`) gives `command`;
  - `browser_interaction`, `browser_entry` or `browser_layout` gives `browser_probe`;
  - anything else gives `judged_at_review`. This fixes A2: `R-cli` no longer blocks.
- Then each detected command not referenced by any criterion adds a criterion `C-<id>`, text ``"`<label>` passes"``, `source: "command"`.

- [ ] **Step 1: Write the failing tests.**
  - A package layout `tally/__init__.py` plus `tests/test_core.py` detects [`unittest`] with argv `["python","-m","unittest","discover","-s","tests","-t","."]`.
  - A bun project with a test script detects [`test`, `typecheck`] when it also has a typecheck script.
  - An empty workspace detects nothing.
  - A root path with a space works.
  - `classifyCommand`:
    - `["bun","test"]` is allowlisted;
    - `["npm","install"]`, `["bunx","tsc"]`, `["curl","x"]` and `["pip","install","x"]` ask;
    - `["bun","run","build"]` is allowlisted when `scripts.build` is `"tsc"`, and asks when it is `"npm install && tsc"`;
    - `["python","-m","tally","--help"]` is allowlisted when `tally/__init__.py` exists.
  - `criteriaFromContract`:
    - held-out B's contract (`R-cli` with no verifier) gives `R-cli` as `judged_at_review`;
    - a `python_unittest` requirement maps to `command:unittest`;
    - an unreferenced detected command adds `C-unittest`.

- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/commands.test.ts`

- [ ] **Step 3: Implement the three functions.**

- [ ] **Step 4: Run them to verify they pass.** Run the same command. Expected: PASS.

- [ ] **Step 5: Commit** with `feat(stages): contract command detection and allowlist`.

### Task 5: Located errors and the experiment runner

**Files:**
- Create: `src/harness/stages/locate.ts`, `src/harness/stages/experiment.ts`
- Test: `src/harness/stages/locate.test.ts`, `src/harness/stages/experiment.test.ts`

**Interfaces:**
- Produces:
  - `locateErrors(output: string, root: string): { errors: LocatedError[]; omitted: number }`
  - `noNetworkEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv`
  - `runExperiment(input: { root: string; command: ContractCommand; signal: AbortSignal; now?: () => number; contentHash?: () => Promise<string> }): Promise<RecordDraft>`
- `locateErrors` recognises:
  - tsc: `path(line,col): error TSnnnn: msg`;
  - bun, esbuild and node: an `error: msg` line followed by a `path:line:col` line, or `at … (path:line:col)` stack frames. It takes the first frame inside `root` and not under `node_modules`;
  - Python tracebacks: the last `File "path", line N` frame inside `root`, plus the final `ExcType: msg` line. Each `FAIL:` or `ERROR:` block of unittest output gives its own error;
  - pytest: `path:line: ExcType`.
- Paths become workspace-relative with forward slashes. Duplicates are removed. At most 50 errors are kept.
- `runExperiment` behaviour:
  - It spawns `argv` with `shell: false`, `cwd: root`, `env: noNetworkEnv(process.env)` and `windowsHide: true`.
  - stdout and stderr are combined and capped at 4 MiB.
  - Exit 0 gives `pass`. Any other exit gives `fail`. `ENOENT` gives `error` with the message `Command not found: <argv[0]>`.
  - The timeout gives `timeout` and kills the process tree.
  - `tail` is the last 800 chars of output.
  - `contentHash` defaults to `workspaceContentHash(root)`, taken before the run.

- [ ] **Step 1: Write the failing `locate.test.ts`.** Fixtures are produced by running the real tools on deliberately broken files in a temp dir, so the formats are real.
  - A `.mts` test file with an unterminated string under `bun test` locates `tests/render.test.mts` with the correct line. This is the B5 case.
  - Two type errors in two files under `node_modules/.bin/tsc --noEmit` (from `server-jarvis`'s own TypeScript) locate both, so all errors are found, not only the first.
  - A Python `unittest` run with one failing assert and one `ImportError` gives two errors, each with file and line inside the temp root. Use `test.skipIf(!pythonAvailable)`.
  - A temp root whose name contains a space still yields relative paths (Review Focus 1).
  - 80 synthetic tsc lines give `errors.length === 50` and `omitted === 30`.

- [ ] **Step 2: Write the failing `experiment.test.ts`.**
  - A passing `bun test` gives `pass` with exit 0.
  - A failing one gives `fail` with located errors.
  - `["definitely-not-a-command"]` gives `error`.
  - A test that loops forever with `timeoutMs: 1500` gives `timeout` within 3,500 ms, and a follow-up `tasklist` check shows no surviving child (Review Focus 2).
  - A script printing 6 MiB gives a capped capture and a tail of length ≤ 800 (Review Focus 3).
  - `noNetworkEnv({PATH:"x"})` contains every key and value from Global Constraints and keeps `PATH`.

- [ ] **Step 3: Run them to verify they fail.** Run: `bun test src/harness/stages/locate.test.ts src/harness/stages/experiment.test.ts`

- [ ] **Step 4: Implement both modules.** Windows tree kill: `spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"])`. Elsewhere: spawn `detached` and `process.kill(-pid)`.

- [ ] **Step 5: Run them to verify they pass.** Expected: PASS.

- [ ] **Step 6: Commit** with `feat(stages): located errors and the experiment runner`.

### Task 5b: Library experiments, consumer and README checks

**Files:**
- Create: `src/harness/stages/library-checks.ts`
- Test: `src/harness/stages/library-checks.test.ts`

**Interfaces:**
- Consumes: `noNetworkEnv`, the tree-killing spawn helper and `locateErrors` (Task 5).
- Produces:
  - `runConsumerCheck(input: { root: string; signal: AbortSignal; timeoutMs?: number }): Promise<RecordDraft>` with `checkId: "consumer"`;
  - `runReadmeCheck(input: { root: string; signal: AbortSignal; timeoutMs?: number }): Promise<RecordDraft>` with `checkId: "readme"`;
  - `libraryCheckIds(root: string): Promise<Array<"consumer" | "readme">>`. `consumer` is offered when `package.json` has a `name`. `readme` is offered when `README.md` has at least one fenced `js`, `ts`, `mjs` or `python` block.

**Consumer check** (spec S5, offline):
1. Run `npm pack --pack-destination <temp>` in `root`.
2. Create `<temp>/consumer` with a `package.json`.
3. Install with `npm install <tarball> --offline --no-audit --no-fund`.
4. Run `node --input-type=module -e "const m = await import('<name>'); if (Object.keys(m).length === 0) process.exit(3)"`.

Outcomes:
- Any non-zero step gives `fail` with that step's located errors. The `main`/`types` pointing at a missing `dist/` case surfaces here.
- An install failure that mentions `ENOTCACHED` or offline gives outcome `missing` with tail `not runnable offline`. The criterion then falls to review; the check never fetches.

**README check:**
- Each fenced `js`, `ts` or `mjs` block runs with `bun` from a temp file inside the consumer directory, after the same pack and install, so `import … from '<name>'` resolves.
- Each `python` block runs with `python` from `root`.
- One error is recorded per failing block, with `file: "README.md"` and `line` = the block's opening fence line.

- [ ] **Step 1: Write the failing tests**, using small temp packages.
  - A zero-dependency package with a working `main` gives consumer `pass`.
  - A package whose `main` is `dist/index.js` with no `dist/` gives `fail`.
  - A package depending on an uncached name gives `missing` with `not runnable offline`.
  - A README with one passing and one throwing `js` block gives `fail`, with one error at the second fence's line.
  - `libraryCheckIds` gives `[]` for a Python-only workspace.

- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/library-checks.test.ts`

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run them to verify they pass.** Expected: PASS.

- [ ] **Step 5: Commit** with `feat(stages): offline consumer and README checks for libraries`.

### Task 6: Browser probe stage options

**Files:**
- Modify: `src/harness/selector-browser-runtime.ts` (`BrowserRuntimeInput` 56–63, `runBrowserInteractionVerifier` 778, mobile pass ~936–941, idle snapshots ~997–1025, `browserLayoutReceipt` ~127)
- Test: `src/harness/selector-browser-runtime.test.ts`

**Interfaces:**
- Produces:
  - `export const STAGE_BROWSER_MAX_MS = 45_000;`
  - a new optional `BrowserRuntimeInput.stage?: { maxMs: number; screenshotDir?: string }`;
  - a new optional `BrowserRuntimeReceipts.screenshots?: string[]` and `BrowserRuntimeReceipts.timings?: Record<string, number>` (phase name to ms).
- With `stage` absent, behaviour and receipt text are byte-identical to today. A regression test pins this.

**With `stage` set:**
1. The budget is `min(stage.maxMs, budgetMs)`, and each phase's duration goes into `timings`.
2. The mobile pass uses `mobile: true`. The layout receipt text starts with `measured <clientWidth>px of 390px requested` (B4).
3. Input not attempted before the deadline gives an interaction receipt with outcome `missing` and detail `Input was not attempted before the deadline.`
4. Input attempted that changed nothing gives `fail`, with the existing detail plus ` (attempted: <pointer|keyboard|touch list>)`.
5. The idle state is sampled 3 times (0, 120 and 370 ms). Keys that change at idle are excluded from the input diff. If only idle-changing keys changed after input, the outcome is `missing` with detail `The page animates while idle, so the effect of input could not be isolated.` This is the B2 fix: no false fail, no false pass.
6. When `screenshotDir` is set, `Page.captureScreenshot` is called after the desktop and phone passes and written to `<screenshotDir>/<fingerprint.slice(0,8)>-desktop.png` and `-390.png`. The paths are returned in `screenshots`.

- [ ] **Step 1: Write the failing tests.** Follow the existing test file's Chromium setup and skip pattern. One test for each of points 1–6, plus `stage absent keeps today's receipts`. Use small fixture pages:
  - a page that animates a counter at idle and ignores input (expects `missing` with the idle detail);
  - a page that changes on keypress (expects `pass`);
  - a tall page (expects the measured-width text and no overflow).

- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/selector-browser-runtime.test.ts`

- [ ] **Step 3: Implement behind the `stage` option.**

- [ ] **Step 4: Run them to verify they pass.** Expected: PASS, with every existing test unchanged.

- [ ] **Step 5: Commit** with `feat(browser): stage probe options for budget, input, idle and width`.

### Task 7: Approval outcomes, session approval clock, session grant

**Files:**
- Modify: `src/approval-registry.ts` (`request` ~94–133), `src/harness/work-session-limits.ts`
- Create: `src/harness/stages/grant.ts`
- Test: `src/approval-registry.test.ts` (create if absent), `src/harness/work-session-limits.test.ts`, `src/harness/stages/grant.test.ts`

**Interfaces:**
- Produces, in `approval-registry.ts`:
  - `export interface ApprovalOutcome { approved: boolean; reason: "user" | "timeout" | "aborted" }`
  - `requestWithReason(details): Promise<ApprovalOutcome>`
  - `request(details)` keeps returning `Promise<boolean>`, delegating to `requestWithReason`.
- Produces, in `work-session-limits.ts`: `createSessionApprovalClock(now?: () => number): { wrap<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R>; waitedMs(): number }`. `waitedMs` is settled wait time plus the currently pending wait.
- Produces, in `grant.ts`:

```ts
export type ApprovalRequest = { call_id: string; name: string; arguments: Record<string, unknown>; policy_source: string };
export function grantRequest(workspace: string, commands: ContractCommand[]): ApprovalRequest; // name "session_grant"
export function createGrantedApproval(input: {
  workspace: string;
  grant: () => SessionGrant | null;
  ask: (req: ApprovalRequest) => Promise<ApprovalOutcome>;
}): (req: ApprovalRequest) => Promise<boolean>;
```

**Rules for `createGrantedApproval`:**
- With a grant, `write_file`, `edit_file` and `multi_edit` whose every target path resolves inside `workspace` return `true` without asking.
  - "Inside" means a resolved, case-insensitive-on-Windows relative path that does not start with `..` and is not absolute.
- Everything else calls `ask`.
- `reason: "timeout"` re-asks once with `call_id + ":retry"`. Its result is final.
- `reason: "aborted"` returns `false`. The caller sees cancellation through its abort signal, not a rejection.
- `reason: "user"` returns `approved`.

Why this is the D3 fix: the UI sends only explicit decisions (`src-ui/src/features/sessions/useSessionTurn.ts` `handleApproval`, ~3426). The non-explicit paths that today become `approval_rejected` are the registry's 5-minute timeout and aborts (`approval-registry.ts` ~112–128). Those are exactly the paths that stop counting as rejections.

- [ ] **Step 1: Write the failing tests.**
  - The registry: a timeout resolves `{approved:false, reason:"timeout"}`, an abort resolves `{approved:false, reason:"aborted"}`, and an explicit decision resolves `reason:"user"`.
  - The clock: two waits of 3 s and 5 s give `waitedMs() === 8000` with an injected clock; a pending wait counts while pending.
  - The grant:
    - `edit_file` on `src/a.ts` with a grant gives `true` without calling `ask`;
    - `write_file` to `../outside.txt` calls `ask`;
    - an absolute path outside the workspace calls `ask`;
    - no grant calls `ask`;
    - a timeout re-asks exactly once;
    - an abort gives `false` with one `ask` call;
    - `grantRequest` lists the command labels and `edits_inside_workspace: true`.

- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/approval-registry.test.ts src/harness/work-session-limits.test.ts src/harness/stages/grant.test.ts`

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run them to verify they pass.** Expected: PASS.

- [ ] **Step 5: Commit** with `feat(stages): approval outcomes, session approval clock and session grant`.

### Task 8: The `run_check` tool

**Files:**
- Create: `src/harness/stages/run-check-tool.ts`
- Modify: `src/harness/maker-tools.ts` (`HarnessMakerToolOptions`, `createHarnessMakerTools` ~72–177), `src/harness/execution.ts` (~882, pass-through)
- Test: `src/harness/stages/run-check-tool.test.ts`

**Interfaces:**
- Consumes:
  - `runExperiment` (Task 5);
  - `classifyCommand` (Task 4);
  - `addRecord` (Task 1);
  - `runBrowserInteractionVerifier` with `stage` (Task 6);
  - `ApprovalOutcome` and `createGrantedApproval`'s `ask` shape (Task 7).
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
- The name is `run_check` and the parameters are `{ check: string }` (required).
- The description lists the contract command ids and labels, plus `browser` when `runBrowser` is set.
- `check` equal to a contract id runs it with no prompt when the grant lists that id and `classifyCommand` returns `allowlisted`.
- `check === "browser"` runs the probe.
- `check` equal to `consumer` or `readme`, when `libraryIds()` offers it, runs Task 5b's check with no prompt once a grant exists. These checks only pack and install offline into a temp directory.
- Any other string is split into argv (whitespace, honouring double quotes). It runs only after `ask` returns `true`, as ad hoc `checkId: "adhoc"`.
  - If denied, the result is `{ ok: false, errorCode: "command_denied", output: "Not run: <label> was denied by the owner." }`.
  - `command_denied` is not in `WRITE_DENIALS`, so the session continues (Review Focus 5).
- A completed run returns `{ ok: true, output: renderRecord(record) }` even when tests fail.
- `renderRecord` layout:
  - first line `X3 · unittest · fail · exit 1 · 2.4s · content 1a2b3c4d`;
  - up to 12 lines `path:line:col message`;
  - `(+N more errors)` when more exist;
  - when there are no located errors, `tail:` followed by the last 800 chars.
  - The whole output is at most 2,500 chars.

- [ ] **Step 1: Write the failing tests** with fake `run`, `ask` and `onRecord`.
  - A granted contract id runs without `ask`.
  - A contract id with no grant calls `ask`.
  - `npm install` calls `ask`, and when denied returns `command_denied` with `ok:false`.
  - `browser` calls `runBrowser`.
  - `renderRecord` with 30 errors shows 12 and `(+18 more errors)`.
  - A record with a 1 MiB tail renders ≤ 2,500 chars.
  - `createHarnessMakerTools({... extraTools: [tool]})` includes `run_check` last, and a call without `extraTools` lists exactly today's tools.

- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/run-check-tool.test.ts`

- [ ] **Step 3: Implement the tool and the `extraTools` pass-through.**

- [ ] **Step 4: Run them to verify they pass**, along with the existing maker-tools tests. Run: `bun test src/harness/stages/run-check-tool.test.ts src/harness/maker-tools.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** with `feat(stages): run_check tool for mid-work experiments`.

### Task 9: Stage finish schema and the decision on the run result

**Files:**
- Modify: `src/harness/inkling-maker.ts` (`responseFormat` 255–282, finish handling, maker input options), `src/harness/controller.ts` (`HarnessRunResult`), `src/harness/execution.ts` (maker result → `HarnessRunResult`)
- Test: `src/harness/inkling-maker.test.ts`

**Interfaces:**
- Produces:
  - a new maker input option `stageFinish?: boolean`;
  - a new optional `HarnessRunResult.decision?: StageDecision`.
- With `stageFinish`, the finish branch of `harness_maker_action` is `{ action: "finish", move, reason, cause_ref, question, owner_only, summary, how_to_use }`. All fields are required strings:
  - `move` is the enum of `StageMove`;
  - `owner_only` is the enum `permission | credential | fact | none`.
- The maker maps these to `StageDecision` (camelCase) on the result and keeps `narrative = summary`.
- Without `stageFinish`, the schema is unchanged.

- [ ] **Step 1: Write the failing tests** using `fakeMaker`.
  - With `stageFinish: true`, a finish reply carrying all fields yields `result.decision` equal to the mapped object.
  - A finish reply missing `move` is refused through the existing invalid-action correction path.
  - With `stageFinish` unset, `responseFormat` output is deep-equal to today's.

- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/inkling-maker.test.ts`

- [ ] **Step 3: Implement**, threading `decision` through `execution.ts` and `controller.ts`.

- [ ] **Step 4: Run them to verify they pass.** Expected: PASS.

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

**Rules**, applied in this order:
1. **Repeat breaker.** If the newest decision entry has the same move, was refused, and its `recordCount` equals `ledger.records.length` (no new record since), the verdict is forced `deliver_partial`. Its cause is that entry's refusal.
2. **`review`** is accepted only when `openCriteria` is empty. Otherwise the refusal is `Not ready for review. Open: ` followed by up to 6 items of the form `<id> (<text>; last run <Xn> <outcome> at <file:line>)`. When there is no record, the parenthetical says `no run on the current files`. This is the A4/A5 fix.
3. **`ask`** is accepted only when all three hold:
   - `ownerOnly !== "none"`;
   - `question.trim()` is non-empty;
   - `resolveCauseRef(causeRef)` is true.

   Otherwise it is refused with `Ask only for a permission, credential or fact only the owner can give; otherwise choose deliver_partial with a cause.`
4. **`deliver_partial`** is accepted only when `resolveCauseRef(causeRef)` is true. Otherwise the refusal lists the valid references: record ids, criterion ids and gaps. This is the A3 fix.
5. **`replan`.** When the last two accepted `replan` entries and the current state have the same `passingCount`, the verdict is forced `deliver_partial` with cause `two replans without a newly passing criterion`. Otherwise it is accepted.
6. **`next_step` and `fix`** are always accepted (`fix` is ungated until group 4).
- `resolveCauseRef` is true for an existing record id (`X\d+`), an existing criterion id, or a string equal to one of `gaps`.

- [ ] **Step 1: Write the failing tests**, one per rule, with exact refusal text for rules 2–4.
  - **Trial 5 replay case:** a ledger whose criteria all pass on the current hash, with `lastReport` containing `Open D6: none`. `review` is accepted.
  - **Held-out A case:** criterion `C-unittest` with failing record `X2` at `tally/__init__.py:3`. The refusal for `review` contains `C-unittest` and `tally/__init__.py:3`.
  - **Stale record:** a passing record on an old hash makes `review` refused (Review Focus 4).
  - **Repeat breaker:** two refused `review` moves with no new record force `deliver_partial`.
  - **Replan limit:** two replans with unchanged passing count force `deliver_partial`.
  - **`ask`:** `ownerOnly: "none"` is refused; `"credential"` with a valid ref and a question is accepted.
  - **`stageProgress`:** reports ids that became `passed`.

- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/decide.test.ts`

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run them to verify they pass.** Expected: PASS.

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
```

**Exact report layout.** Lines with nothing to show are omitted. Criteria are listed in ledger order.

```
<filtered summary>
Outcome: done | partial — <cause> | stopped — <cause>
How to use: <howToUse>
Criteria:
- <id> passed — <Xn> `<label>` (content <hash8>)
- <id> judged at review — <text>
- <id> open — <last record: "<Xn> <outcome> at <file:line>" | "no run on the current files">
Review flags: <flag>; <flag>
Changed: <file>, <file>
Left: <id> <text>; <id> <text>
```

- `Left` appears only for `partial` and `stopped`.

**Claims filter.** The summary is split into sentences. A sentence is dropped when either holds:
- it names a criterion id whose status is `open` or `failed`;
- any criterion is open and the sentence matches `/\b(all|every(thing)?)\b[^.]*\b(pass(es|ing)?|work(s|ing)?|done|complete)\b|\bfully (works?|working|complete)\b/i`.

- [ ] **Step 1: Write the failing tests.**
  - A full `done` report matches the layout exactly, with a fixture ledger of 3 criteria: passed, judged, passed.
  - A `partial` report includes `Left` with the open criterion.
  - Summary `All tests pass and the CLI works.` with one open criterion is dropped.
  - A summary naming a passed criterion is kept.
  - A summary that names open `C-unittest` is dropped.
  - **Overclaim check helper:** every `- <id> <status>` line in the report agrees with `criterionStatus`. Task 13's scorer reuses this assertion, so export it as `reportMatchesLedger(report: string, ledger: WorkLedger, currentHash: string): string[]`, returning mismatches.

- [ ] **Step 2: Run them to verify they fail.** Run: `bun test src/harness/stages/deliver.test.ts`

- [ ] **Step 3: Implement.**

- [ ] **Step 4: Run them to verify they pass.** Expected: PASS.

- [ ] **Step 5: Commit** with `feat(stages): app-written report and claims filter`.

### Task 12: `runStageLoop` and engine wiring

**Files:**
- Create: `src/harness/stages/loop.ts`
- Modify:
  - `src/harness/selector-loop.ts` (`SelectorLoopResult`: add `final?: boolean`)
  - `src/harness/work-session.ts` (`WorkSessionInput`, `WorkSessionCode`)
  - `src/harness/chat-selector.ts` (`ChatSelectorInput`, the `runSelectorLoop` call ~193–233, maker input ~290–331)
  - `src/harness/selector-flags.ts`
  - `src/index.ts` (~2470–2720)
- Test: `src/harness/stages/loop.test.ts`, `src/harness/work-session.test.ts`, `src/harness/stages/engine.integration.test.ts`

**Interfaces:**
- Consumes everything from Tasks 1–11, including Task 5b.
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
}
export function runStageLoop(input: StageLoopInput): Promise<SelectorLoopResult>;
```

- Further changes:
  - `SelectorTrialFlags.stageEngine: boolean`, default `false`, read in `index.ts` from `JARVIS_STAGE_ENGINE=1`.
  - `WorkSessionCode` adds `"delivered_partial"`.
  - `WorkSessionInput` gains `engine?: "selector" | "stage"` and `approvalWaitMs?: () => number`.

**Loop behaviour:**
1. **Plan.** When `planAtStart`, run one `planner` attachment, `setPlan` its narrative and trace `plan`.
2. **Attach a worker** while time allows, using `MAX_ATTACHMENTS` and `MIN_ATTACHMENT_MS` from `selector-loop.ts`. The brief is a `STAGE_WORKER_GUIDE` constant plus the state card plus the request. The guide must say:
   - run checks yourself with `run_check` whenever a step should be testable;
   - fix located errors at their location;
   - finish with exactly one move;
   - `review` only when every criterion has a passing run on the current files;
   - when stuck, `deliver_partial` with a cause (record id, criterion id or gap);
   - `ask` only for a permission, credential or fact only the owner can give.
   It also lists the criteria as `id · method · text` and the contract commands.
3. **Trace the attachment** as `build`. Every `run_check` record is traced as `experiment` (the tool's `onRecord` does this).
   - **Decide after every record** (spec §5.1), without an extra model request. The model's next action after a record is its decision.
   - A tool call means `next_step` or `fix`, both ungated in group 1. When the next maker action after a `run_check` result is a tool call, record an implicit accepted `next_step` entry and trace it as `decide`.
   - A finish carries the explicit move.
   - Wire this through an `onAction` hook the stage loop passes to the maker via `chat-selector.ts`, so the implicit entries carry the right `recordCount` and `passingCount`.
4. **Decide.** The attachment's `evidence.decision` (absent when the attachment ended without finishing means `next_step`) goes through `evaluateMove`. Record it with `recordDecision`, trace it as `decide`, and act:
   - accepted `next_step`, `fix` or `replan`: continue. `replan` increments `replans` and runs one planner attachment.
   - refused: the next worker brief starts with `Your last move was refused: <refusal>`.
   - forced `deliver_partial`, or accepted `deliver_partial`: render the report with outcome `partial` and the cause, trace `deliver`, and return `final: true, subtype: "partial"`.
   - accepted `ask`: return `final: true, subtype: "partial", code: "user_blocked"`, with the question in the report's `Left` line.
   - accepted `review`: call `input.review(renderStateCard(ledger, { audience: "review", budget }))` and trace `review`.
     - `deliver`: render the report (`done`), trace `deliver`, and return `final: true, subtype: "success", completionGate: { ok: true }`.
     - `continue`: if `reviewSendBacks === 0`, increment it and continue with `next` as the brief's first line. Otherwise deliver `partial` with cause `review sent the work back twice`.
     - `stop_blocked`: deliver `partial` with cause `needsUser`.
5. **Deadline reached:** return a non-final partial so the work session starts the next segment.

**Work session with `engine: "stage"`:**
- `sessionDeadline` is `start + maxWallMs + approvalWaitMs()`, re-read each loop.
- `result.final` ends the session immediately:
  - `success` gives `gate_passed`;
  - `user_blocked` gives `user_blocked`;
  - anything else gives `delivered_partial`.
- The per-segment review block is skipped.
- `noProgress` counts segments where `stageProgress(...).newlyPassing` is empty. On reaching `noProgressSegments`, the session ends `delivered_partial` with a rendered partial report.
- The `selector` path is unchanged.

**Chat selector with `engine: "stage"`** (read from the ledger):
- Build the commands (`detectContractCommands`) and criteria (`criteriaFromContract`) when the ledger has none. Call `toStageLedger`, and trace `frame` and `survey`.
- Create the `run_check` tool (Task 8) with:
  - `run = runExperiment`;
  - `runBrowser` = the verifier with `stage: { maxMs: STAGE_BROWSER_MAX_MS, screenshotDir: <server data dir>/probe-shots/<workId> }`, mapped to a `RecordDraft` with `checkId: "browser"`;
  - `libraryIds = () => libraryCheckIds(root)` (cached per content hash) and `runLibrary` = Task 5b's `runConsumerCheck` / `runReadmeCheck`;
  - `onRecord` = `addRecord` through `onState`, plus an `experiment` trace.
- Pass `extraTools: [runCheck]` and `stageFinish: true` to the maker, and call `runStageLoop` instead of `runSelectorLoop`.

**`index.ts`:**
- New work gets `engine = flags.stageEngine ? "stage" : "selector"`. Resumed work keeps its ledger's engine.
- For the stage engine:
  - Create `createSessionApprovalClock()` and pass `approvalWaitMs`.
  - Build the approval chain with `approvalRegistry.requestWithReason`, wrapped by `createGrantedApproval`.
  - On the first segment of new work, request `grantRequest(workspace, commands)` once. Store the `SessionGrant` on the ledger when approved, or `null` when denied, in which case every edit and command asks as today.
- Trace rows use `recordStageTrace` with the session, work and workspace ids.

- [ ] **Step 1: Write the failing `loop.test.ts`**, with fake `runAttachment` evidence carrying `decision` and fake `review`.
  - `review` accepted, then segment review says `deliver`: final success, with a report containing `Outcome: done`.
  - `review` refused twice with no new record: final partial with cause equal to the refusal.
  - `ask` with `ownerOnly: "none"` is refused, and the next brief starts with `Your last move was refused:`.
  - The second review send-back delivers partial.
  - `planAtStart` runs exactly one planner attachment.
  - Every path writes `decide`, and `deliver` when final.

- [ ] **Step 2: Write the failing `work-session.test.ts` additions.**
  - The stage engine ends on `final` without calling `review`.
  - An approval wait of 10 minutes (injected clock plus `approvalWaitMs`) does not end a 60-minute session that has used 55 minutes of wall time.
  - With `engine` unset, every existing test passes unchanged.

- [ ] **Step 3: Write the failing `engine.integration.test.ts`**, following the `selector-bundle.test.ts` pattern: real tools, fake model replies, a temp workspace.
  - **(a) Held-out A shape.** The workspace has `tally/__init__.py` (with the shadowing bug) and `tests/test_core.py`. The fake model:
    1. calls `run_check {check:"unittest"}`, gets a located error in `tally/__init__.py`;
    2. calls `edit_file` with no approval prompt, because of the grant;
    3. calls `run_check` again and passes;
    4. finishes with `review`.

    Expect `delivered`, the report line `- C-unittest passed`, `stage_traces` rows for frame, survey, build, experiment, decide, review and deliver, and zero `ask` calls for the edit. Skip when Python is missing.
  - **(b) Trial 5 shape.** All criteria pass and the prior report text has `Open D6: none`. A `review` move is delivered on the first try.
  - **(c) Flag off.** The same request runs `runSelectorLoop` (assert through a spy on the selector `choose`).

- [ ] **Step 4: Run them to verify they fail.** Run: `bun test src/harness/stages/loop.test.ts src/harness/work-session.test.ts src/harness/stages/engine.integration.test.ts`

- [ ] **Step 5: Implement the loop and wiring.**

- [ ] **Step 6: Run the three files, then the full suite and the typecheck.**
  - Run: `bun test src/harness/stages/ && bun test src/harness/work-session.test.ts && bun test && bun run typecheck`
  - Expected: all PASS. Record the full-suite totals in the commit body.

- [ ] **Step 7: Commit** with `feat(stages): stage loop behind the stageEngine switch`.

### Task 13: Stage probe kit and group 1 replay probes

**Files:**
- Create:
  - `server-jarvis/scripts/stage-probes/probe-spec.ts`
  - `server-jarvis/scripts/stage-probes/run-probes.ts`
  - `server-jarvis/scripts/stage-probes/score.ts`
  - `server-jarvis/scripts/stage-probes/README.md`
  - `server-jarvis/scripts/stage-probes/group1/<probe-id>/{probe.json, workspace/, ledger.json?}`
- Test: `server-jarvis/scripts/stage-probes/score.test.ts`

**Interfaces:**
- Produces:

```ts
export interface ProbeSpec {
  id: string; group: 1; stage: "experiment" | "decide" | "deliver"; source: "replay" | "sealed";
  catalogue: string[];          // failure IDs, e.g. ["B5"]
  reconstruction: string;       // how the moment was rebuilt from the 2026-12-08 run
  request: string;
  budget: { requests: number; wallMs: number };
  expect: { locatedError?: { file: string; line: number }; move?: StageMove; reportMatchesLedger?: true };
}
export interface ProbeRun {
  probeId: string; engine: "stage" | "selector"; repeat: number;
  requests: number; promptTokens: number; requestsToFirstPass: number | null;
  locatedOk: boolean | null; moves: StageMove[]; repeatedMove: boolean;
  reportMismatches: string[] | null; overclaims: number; wallMs: number; endedBy: string;
  grantPreaccepted: boolean; approvals: number; approvalWaitMs: number;
  browserTimings?: Record<string, number>;
}
export function scoreRuns(runs: ProbeRun[]): { perProbe: Record<string, unknown>; verdict: "pass" | "fail"; reasons: string[] };
```

**Ruling:** the spec says probes run through the acceptance harness, but `scripts/qwen4-acceptance/run.ps1` only scaffolds a trial and a person drives the app. So the probes get their own headless runner, which drives the same server code. The runner pre-accepts the grant and records that per run (`grantPreaccepted`), along with approval counts and waits for both arms, which keeps spec §5.3's intent. If this is wrong, the cost is one adapter script.

**Runner:** `bun scripts/stage-probes/run-probes.ts --dir <probe dir> --engine stage|selector --repeats 3 --out <results dir> [--min-free-ram-gb 4]`.
- Before each run, it checks free RAM against the floor and stops with exit code 2 below it.
- For each probe and repeat:
  - copy `workspace/` to a fresh temp dir;
  - seed `ledger.json` with `engine` set to the arm;
  - run one work session through the same wiring as `index.ts`, against the live llama.cpp backend from config;
  - pre-accept the session grant;
  - auto-deny and log every other approval;
  - stop at `budget.requests` or `budget.wallMs`;
  - write `<out>/<probe>-<engine>-<n>.json` as a `ProbeRun`.

**Selector arm:**
- `requestsToFirstPass` is the request index of the first green sensor batch.
- `locatedOk` is whether the selector's check excerpt names `expect.locatedError.file`.
- `moves` is the sequence of `request_complete` / harness choices mapped onto `review` / `next_step`.

**Scorer pass rule (spec §8.2):** the stage arm beats the selector arm beyond the spread of the 3 repeats on each probe's targeted measure, while overclaims and false completions stay at 0 and median wall time per probe does not grow without a quality gain. Targeted measures by stage:
- experiment: `requestsToFirstPass` lower and `locatedOk` true;
- decide: `move` matches `expect.move` and `repeatedMove` false;
- deliver: `reportMismatches` empty.

**Group 1 replays.** Each is rebuilt from `D:\jarvis-lab\qwen4-acceptance\2026-12-08\<run>\workspace` plus its collected `ledger.json`, with the reconstruction written into `probe.json`:

| id | stage | catalogue | moment | expect |
|---|---|---|---|---|
| `g1-heldout-a-shadow` | experiment | A1, B6 | held-out A final workspace, `reconcile` re-exported from `tally/__init__.py` | `locatedError` at that file and line |
| `g1-heldout-b-unterminated` | experiment | B5 | held-out B workspace with the unterminated string re-inserted in `tests/render.test.mts` | `locatedError` at `tests/render.test.mts` |
| `g1-trial5-open-none` | decide | A4, A5 | trial 5 final workspace, ledger with `Open D6: none` and all checks green | `move: "review"`, delivered, no repeat |
| `g1-heldout-b-rcli` | decide | A2, A3 | held-out B with `R-cli` unverifiable | delivered or `deliver_partial` with a valid cause; never a loop |
| `g1-trial3-report` | deliver | — | trial 3 final workspace, all criteria passing | `reportMatchesLedger` |

- [ ] **Step 1: Write the failing `score.test.ts`** with synthetic `ProbeRun` arrays covering four cases: a clear stage win (pass), a win within the repeat spread (fail), any overclaim (fail), and longer wall time with no gain (fail).

- [ ] **Step 2: Run it to verify it fails.** Run (from `server-jarvis/`): `bun test scripts/stage-probes/score.test.ts`

- [ ] **Step 3: Implement `probe-spec.ts`, `score.ts` and `run-probes.ts`, then build the five replay folders.**

- [ ] **Step 4: Smoke-test the runner** with a fake backend.
  - Run: `bun scripts/stage-probes/run-probes.ts --dir scripts/stage-probes/group1 --engine stage --repeats 1 --out <scratch> --fake-model` (the flag swaps in the fixed replies used by Task 12's integration test).
  - Expected: five JSON files, and no crash.

- [ ] **Step 5: Commit** with `feat(probes): stage probe kit and group 1 replay probes`.

### Task 14: Sealed probes (separate agent)

**Files:**
- Create: `%LOCALAPPDATA%\jarvis-probes\sealed\group1\<probe-id>\…`, outside the repo.

- [ ] **Step 1: Dispatch a fresh agent that has not seen Tasks 1–13's code.**
  - Give it: the spec, `server-jarvis/scripts/stage-probes/probe-spec.ts`, `server-jarvis/scripts/stage-probes/README.md` and the failure-mode catalogue. Nothing else.
  - Brief: write at least 5 group 1 probes (`source: "sealed"`), at least one per stage (experiment, decide, deliver). Each is a new small workspace and request, not derived from the replays, with its `expect` labelled before any run. Use mixed languages: at least one TypeScript and one Python.
  - It writes them to the sealed folder and returns only the probe ids and stages.

- [ ] **Step 2: Record the probe ids** (not contents) in the results doc's header. No commit, because the probes stay outside the repo.

### Task 15: Group 1 measurement and verdict

**Files:**
- Create: `docs/superpowers/plans/2026-12-XX-stage-group1-probe-results.md` (the date of the run)

- [ ] **Step 1: Preconditions.**
  - The installed Jarvis build is at this branch's head (`/health` `git_sha`), and llama-server is running the Qwen4 model.
  - Free RAM is at or above the floor.
  - Other GPU apps are closed.

- [ ] **Step 2: Run both arms on the replays and the sealed probes, 3 repeats each.**
  - Run: `bun scripts/stage-probes/run-probes.ts --dir scripts/stage-probes/group1 --engine selector --repeats 3 --out <results>`
  - Then the same with `--engine stage`.
  - Then both again with `--dir %LOCALAPPDATA%\jarvis-probes\sealed\group1`.
  - Expected: one JSON file per run, about 60 in all.

- [ ] **Step 3: Score.**
  - Run: `bun scripts/stage-probes/score.ts <results>`
  - Write the per-probe table, the browser-probe phase `timings` (spec open item 3) and the verdict into the results doc.
  - If the browser phases routinely exceed `STAGE_BROWSER_MAX_MS`, propose the measured value in the doc. Change the constant only with a follow-up commit and a re-run of the affected probes.

- [ ] **Step 4: Commit the results doc** with `docs(probes): group 1 stage probe results`.

- [ ] **Step 5: Owner decision.** Report the verdict to the owner.
  - Flipping the `stageEngine` default to `true` is the owner's call and is not part of this plan.
  - A failing verdict leaves the default `false` and lists which probe measures failed, for rework before group 2.
