# Stage Harness Step 2: Frame, Survey and Plan Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the thin `frame` and `survey` trace stages and the unused planner with three real stages: S1 Frame drafts and validates the contract, S2 Survey scans the workspace and confirms every contract command can run, S3 Plan cuts the work into small steps with predictions. Each lands behind a flag and is measured with stage probes.

**Architecture:**
- One new orchestrator, `stages/front.ts`, runs at session start inside the stage engine: scan, Frame turn, command confirmation, one repair turn, an owner prompt for any new commands, Plan turn. It takes the model as an injected function, so everything is testable without a GPU.
- Frame and Plan are structured turns (strict JSON schema, the same decoding the review and selector calls use) validated by pure app code. Survey is pure app code plus a bounded `--version` toolchain probe.
- The stage loop reads the new ledger fields (`facts`, `steps`, `extras`): it adds a fact line and an app-computed "current step" card to each worker brief, and the `replan` move re-runs the Plan turn instead of a planner attachment.
- With `frontStages` off, nothing changes.

**Tech Stack:** Bun + TypeScript (`server-jarvis`), `bun test`, llama-server with Qwen4-35B-A3B for measurement (GPU hold: see Task 10).

**Spec:** `docs/superpowers/specs/2026-12-09-stage-harness-design.md` §5.3, §6 (S1, S2, S3), §8 (Step 2, "group 3"), §8.1, §8.2. The cores design (`2026-12-10-quality-cores-design.md`) supplies the plan page and task pages the Plan turn reuses.

## Decisions taken (owner: "go with your picks", 2026-12-12)

1. **One plan, built in the order Survey, Frame, Plan.** Plan is the riskiest and comes last; the flag lets each be dropped.
2. **Frame does not draft the task kind.** `classifyTaskKind` plus the baseline check stay authoritative; Frame output has no kind field. Revisit when probes show classifier misses.
3. **Build first, measure later.** Tasks 1–8 need no GPU. Tasks 9–10 wait for the owner to lift the GPU hold. No push to `origin`.
4. **Crew:** workers are Muse Ember 1.1 free, GLM 5.3 Flash free and Hy4 Flash through OpenCode; Haiku 5.5 reviews; the driver reads every diff and does Task 7 itself.
5. **Frame-drafted commands ask the owner once.** The session-start grant already shows detected commands. Drafted commands that pass the allowlist are shown in one follow-up prompt (`session_grant_addendum`) and, if approved, added to `grant.commandIds`. If the owner declines, the drafted commands are dropped. If there is no grant (declined at start), drafted commands stay and ask on each run, like detected ones.
6. **A plan that fails validation twice is dropped,** and the worker proceeds as it does today. Plan can only add context, never block.

## Global Constraints

**From the spec (verbatim values)**
- Hardware: 16 GB RAM, 0.3–1.0 GB available with the model mapped in; prefill ~90 tok/s, decode ~18 tok/s. Prompt tokens and whole-file writes dominate cost.
- Default session: `max_wall_ms` 3,600,000, `segment_ms` 900,000, `max_segments` 8, `no_progress_segments` 2.
- S1 gate: "at least one executable observation; every criterion has a method". Today's derived requirements stay as a floor the draft cannot drop. Anything that cannot be executed is marked `judged_at_review`.
- S2: "A command that cannot [run] is returned to Frame once for repair; if still unrunnable, its criterion becomes `judged_at_review` and a gap is recorded with the real cause." Facts are tied to file hashes so they go stale when files change.
- S3: every step has an intent, the files it touches, a prediction and an observation. Step 1 must be runnable on its own. The plan carries an extras list, scheduled after the required criteria pass. "No approval pause for the plan." Gate: every step has a prediction and an observation; step 1 is runnable.
- Command vetting (§5.3): only allowlisted commands run freely (`classifyCommand(...) === "allowlisted"`). Package installs and network fetches are never on the allowlist.
- Anti-goals: no heavy grading; a stage that adds wall time without a measured quality gain is reverted; probes measure and are never tuning targets.
- Frame and Plan are structured turns using `response_format: { type: "json_schema", strict: true }`; no prose parsing, no free-text repair loop.

**Project rules**
- Flag `frontStages` (`JARVIS_FRONT_STAGES`, default false). Probe arm `stage-front` = `stageEngine` + `frontStages`, `qualityCore` off. With `frontStages` off, no prompt, ledger field or trace changes.
- Ledger fields `facts`, `steps`, `extras` are optional ledger-v3 fields, absent on older ledgers. A resumed session never re-runs Frame, Survey or Plan.
- Existing `stage`-arm prompts must not change when the flag is off (lesson from Fix 4: do not alter shared state-card rendering).
- Conventional commits ending `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`. Never commit anything under `.superpowers/`.
- Run `bun test` and `bun run typecheck` from PowerShell in `server-jarvis`. First set `$env:npm_config_cache = "C:\Projects\home-base-recovered\.claude\worktrees\phase0-quick-fixes\.superpowers\sdd\2026-12-10-quality-cores\npm-cache"`. Load-sensitive tests (headless browser verifier, sandbox memory cap) are rerun alone.
- Bun cannot launch the `py` alias; use `python` (`PY` in `commands.ts`).
- No GPU, no llama-server, no model-loading probe until the owner lifts the hold. Sealed probes are written by a separate agent and never read by implementers.
- Quality or taste verdicts go to Sonnet 5.5, Grok 4.7 or Sol 6.2 only; the local model never judges.

**Not in this plan:** quality-page use in Frame (§7.3; waits for the packs in Step 3); S6 Analyze and S8 Review; changing `buildCheckPlan` (Step 0 already fixed Python package layouts; contract commands replace it on the stage engine); web research in Survey; a stronger sandbox.

## Review Focus

1. **A drafted command outside the allowlist** (`pip install pytest`, `npm install`, `curl …`, a `cmd /c` wrapper): dropped, its criterion becomes `judged_at_review`, nothing runs. Test in Task 4.
2. **Frame or Plan output that is empty, truncated (`finish_reason: length` returns `""`), unparseable or off-schema:** Frame falls back to the floor contract, Plan to no plan, the session proceeds, nothing throws. Tests in Tasks 3, 4, 5 and 6.
3. **Resuming a session** whose ledger already has `criteria`, `facts` or `steps`: no Frame, Survey or Plan turn, no addendum prompt, nothing re-traced. Test in Task 7.
4. **Owner declines the addendum, or there is no grant:** declined drops drafted commands and downgrades their criteria; no grant keeps them but no command is ever added to a grant that does not exist. Tests in Tasks 6 and 7.
5. **Odd workspaces:** empty, nested directories, a file over 512 KB, a binary file, a path with spaces, a hung `--version` probe. Survey stays bounded (rendered facts ≤ 1,200 characters, each probe ≤ 5 s) and does not throw. Test in Task 2.

---

### Task 1: Types, ledger fields, flag and trace durations

**Files:**
- Modify: `server-jarvis/src/harness/stages/types.ts`
- Modify: `server-jarvis/src/harness/work-ledger.ts` (`WorkLedger` fields; the ledger clone near line 140–160)
- Modify: `server-jarvis/src/harness/selector-checkpoints.ts` (the ledger serializer near line 325–340, so the fields survive a save and load)
- Modify: `server-jarvis/src/harness/selector-flags.ts`
- Modify: `server-jarvis/src/index.ts` (read the env flag near line 2481 and pass it near line 2727)
- Modify: `server-jarvis/src/harness/stages/ledger.ts` (export `filePresentUnder`)
- Modify: `server-jarvis/src/harness/stages/commands.ts` (export `PY` and `IGNORED_DIRS`)
- Test: `server-jarvis/src/harness/stages/ledger.test.ts`, `server-jarvis/src/harness/selector-flags.test.ts` (create it if it does not exist)

**Interfaces:**
- Produces (in `types.ts`):
  - `Criterion.source: "derived" | "command" | "frame"`.
  - `interface FactFile { path: string; bytes: number; sha8: string; outline: string[] }`
  - `interface ToolFact { tool: "bun" | "node" | "python" | "cargo"; available: boolean; version: string | null }`
  - `interface CommandCheck { commandId: string; runnable: boolean; reason: string | null }`
  - `interface FactSheet { contentHash: string; files: FactFile[]; filesOmitted: number; toolchain: ToolFact[]; commandChecks: CommandCheck[] }`
  - `interface PlanStep { id: string; intent: string; files: string[]; prediction: string; observation: string }` where `id` is `"S1"`, `"S2"`, … and `observation` is `command:<id>`, `browser_probe`, `file:<path>` or `review`.
  - On `WorkLedger`: `facts?: FactSheet`, `steps?: PlanStep[]`, `extras?: string[]`.
  - `SelectorTrialFlags.frontStages: boolean` (default `false`).
  - `export function filePresentUnder(workspace: string, filePath: string): boolean` (existing function, now exported).
  - `export const PY: string` and `export const IGNORED_DIRS: ReadonlySet<string>` from `commands.ts`.
- Consumes: nothing new.

- [ ] **Step 1: Branch and worktree.** The worktree `.claude/worktrees/step2-front-stages` on branch `feat/stage-harness-step2` already exists, cut from `master` at `362614f`, with `server-jarvis/node_modules` junctioned to the Step 1 worktree's. Do not delete the junction with a shell `rm`; unlink it with PowerShell (`(Get-Item <path>).Delete()`) and confirm it is gone before any `git worktree remove`.
- [ ] **Step 2: Write failing tests.**
  - In `ledger.test.ts`, `"facts, steps and extras survive a ledger clone and a checkpoint save and load"`: build a ledger with all three fields, clone it with the function `work-ledger.ts` exports for copying a ledger, save and load it through `selector-checkpoints.ts` (use the same helper the existing checkpoint round-trip test uses), and assert deep equality of `facts`, `steps` and `extras`, and that mutating the clone's `steps[0].files` leaves the original unchanged.
  - `"a version-2 ledger loads with the new fields undefined"`.
  - In the flags test: `"frontStages defaults to false and resolves from a partial"`: `resolveSelectorFlags({}).frontStages === false`; `resolveSelectorFlags({ frontStages: true }).frontStages === true`.
- [ ] **Step 3: Run to see them fail.** `bun test src/harness/stages/ledger.test.ts src/harness/selector-flags.test.ts`. Expected: FAIL (fields missing).
- [ ] **Step 4: Implement** the types and fields above. Copy the clone and serializer handling that `commands` and `criteria` already get (deep-copy arrays and objects, conditional spread so absent stays absent). Add `frontStages: false` to `DEFAULT_SELECTOR_TRIAL_FLAGS`, read `envSelectorFlag("JARVIS_FRONT_STAGES", false)` in `index.ts` beside `qualityCore`, and pass `frontStages` wherever `qualityCore` is passed into `runChatHarnessSelector`.
- [ ] **Step 5: Trace durations.** In `chat-selector.ts` the stage block's `trace(...)` helper sets `startedAt: endedAt`. Extend the helper's `usage` parameter to `{ promptTokens?: number; completionTokens?: number; durationMs?: number }` and set `startedAt = endedAt - (usage?.durationMs ?? 0)`. Make the same widening in `StageLoopInput.trace` (`stages/loop.ts`). Add a test in `traces.test.ts` or `chat-selector` tests asserting a trace written with `durationMs: 250` has `endedAt - startedAt === 250`.
- [ ] **Step 6: Run the tests and typecheck.** `bun test src/harness/stages src/harness/selector-flags.test.ts` and `bun run typecheck`. Expected: all pass, no type errors.
- [ ] **Step 7: Commit** `feat(stages): ledger fields and flag for the front stages`.

### Task 2: S2 Survey, the workspace fact sheet

**Files:**
- Create: `server-jarvis/src/harness/stages/survey.ts`
- Test: `server-jarvis/src/harness/stages/survey.test.ts`

**Interfaces:**
- Consumes: `FactSheet`, `FactFile`, `ToolFact`, `CommandCheck`, `ContractCommand` (Task 1 and `types.ts`); `spawnBounded`, `noNetworkEnv` from `experiment.ts`; `PY`, `IGNORED_DIRS` from `commands.ts`.
- Produces:
  - `type ToolProbe = (tool: ToolFact["tool"]) => Promise<{ available: boolean; version: string | null }>`
  - `function defaultToolProbe(signal: AbortSignal): ToolProbe`: runs `<exe> --version` (`bun`, `node`, `PY`, `cargo`) with `spawnBounded`, `timeoutMs: 5_000`, `env: noNetworkEnv(process.env)`; a spawn error or non-zero exit is `{ available: false, version: null }`; the version is the first output line, trimmed, at most 60 characters.
  - `async function scanWorkspace(input: { root: string; contentHash: string; probe: ToolProbe }): Promise<FactSheet>`: walks files skipping `IGNORED_DIRS` and symlinks, keeps at most 40 files ordered by depth then path (`filesOmitted` counts the rest), records `bytes` and `sha8` (first 8 hex characters of the SHA-256; `"large"` for files over 512 KB, `"binary"` for files containing a NUL byte in the first 4 KB), and an `outline` of at most 6 lines per text file under 64 KB whose line starts with `export`, `function`, `class`, `interface`, `type`, `const`, `def`, `fn`, `pub fn`, `struct` or `enum` (each trimmed to 100 characters). `toolchain` has one entry per tool, probed in parallel. `commandChecks` is `[]`.
  - `function confirmCommands(facts: FactSheet, commands: ContractCommand[], root: string): FactSheet`: pure. For each command, the executable is `bun`→bun, `node`→node, `python`/`python3`→python, `cargo`→cargo, and an argv[0] that is a workspace-relative path (for example `node_modules/.bin/tsc`) is runnable when that file exists under `root` (also try a `.cmd` suffix). The result is `{ commandId, runnable, reason }` with reason `"<tool> was not found on this machine"`, `"<path> is not installed in the workspace"` or `"unknown tool <name>"`. Returns a new sheet with `commandChecks` set.
  - `function renderFacts(facts: FactSheet, currentHash: string, maxChars?: number): string`, default 1,200. Lines: `Workspace facts (surveyed at the start):`; `Toolchain: python 3.14.0, bun 1.3.2; cargo missing`; one `Cannot run: <label> (<reason>)` per unrunnable check (needs the command label, so take `commands` as an optional fourth argument `labels: Record<string, string>`); and, only when `facts.contentHash === currentHash`, `Files: path (bytes) outline…` in the same order, truncated with `and N more`. When the hash differs, the files section is replaced by `Files: changed since the survey; list them with a read.` Output never exceeds `maxChars`.

- [ ] **Step 1: Write failing tests** in `survey.test.ts` using temp directories:
  - `"scanWorkspace lists files, hashes and outlines in depth order and caps at 40"`: 45 small files plus `node_modules/x.js` and `.git/y` → 40 files, `filesOmitted === 5`, ignored directories absent, the first entry is a root-level file, an exported function's line appears in its `outline`.
  - `"a binary file and a file over 512 KB get marker hashes and no outline"`.
  - `"an empty workspace and a path with spaces do not throw"`.
  - `"toolchain comes from the injected probe"`: a fake probe returning `available: false` for cargo yields a `cargo` entry with `available: false`.
  - `"defaultToolProbe reports unavailable for a tool that cannot spawn"`: temporarily use a probe built with an executable name that does not exist (pass the tool through a small internal map you can override, or assert on the exported helper `probeExecutable(exe, signal)`), and assert `{ available: false, version: null }` without hanging.
  - `"confirmCommands marks cargo unrunnable when cargo is missing, with the reason"`: facts with cargo unavailable and a command `{ id: "cargo_test", argv: ["cargo", "test"] }` → `{ commandId: "cargo_test", runnable: false, reason: "cargo was not found on this machine" }`; `python -m unittest discover` with python available → `runnable: true`; `node_modules/.bin/tsc` missing in the workspace → `runnable: false` with the path in the reason.
  - `"renderFacts omits the file section when the workspace changed and stays within maxChars"`: same sheet rendered with the matching hash lists files; with another hash contains `changed since the survey`; a sheet of 40 long-named files rendered with `maxChars: 1200` has length ≤ 1200.
- [ ] **Step 2: Run to see them fail.** `bun test src/harness/stages/survey.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `survey.ts` as specified. Use `readdirSync` with `withFileTypes` (as `commands.ts` does) and never follow symlinks.
- [ ] **Step 4: Run tests and typecheck.** Expected: all pass.
- [ ] **Step 5: Commit** `feat(stages): survey the workspace and confirm contract commands`.

### Task 3: Structured turn helper

**Files:**
- Create: `server-jarvis/src/harness/stages/structured.ts`
- Test: `server-jarvis/src/harness/stages/structured.test.ts`

**Interfaces:**
- Consumes: `createHarnessRequestSignal`, `LOCAL_HARNESS_PREFIX`, `ChoiceRequest` from `../selector-model`; `startInferenceAttempt` from `../../inference-metrics`; `StopCauseError`, `stopCauseFrom` from `../../orchestration/turn-budget`.
- Produces:
  - `interface StructuredRequest { url: string; model: string; system: string; user: string; schemaName: string; schema: object; maxTokens: number; stage: string; signal: AbortSignal; fetch?: typeof fetch; session_id?: string; run_id?: string; onUsage?: ChoiceRequest["onUsage"]; deadlineAt?: number }`
  - `async function requestStructured(input: StructuredRequest): Promise<string>`: the same request shape and error handling as `requestSegmentReview` in `segment-review.ts` (read it and mirror it): system message is `LOCAL_HARNESS_PREFIX + " " + input.system`, one user message, `response_format: { type: "json_schema", json_schema: { name, strict: true, schema } }`, `stream: false`, `cache_prompt: true`, `temperature: 0`, `chat_template_kwargs: { enable_thinking: false }`, `max_tokens: input.maxTokens`. Returns the message content, `""` when `finish_reason` is `length` or the content is not a string.

- [ ] **Step 1: Write failing tests** with a fake `fetch`:
  - `"sends a strict json_schema request and returns the content"`: assert the parsed body has `response_format.json_schema.strict === true`, the given `name`, `temperature === 0`, `chat_template_kwargs.enable_thinking === false`, `max_tokens`, a system message starting with `LOCAL_HARNESS_PREFIX`; the return value equals the fake content.
  - `"a truncated completion returns an empty string"` (`finish_reason: "length"`).
  - `"an HTTP error throws with the status"` (status 500, body `boom`): rejects with a message containing `500`.
  - `"usage is reported through onUsage"`: `usage: { prompt_tokens: 12, completion_tokens: 5 }` → `onUsage` called with `{ prompt: 12, completion: 5 }`.
- [ ] **Step 2: Run to see them fail.** `bun test src/harness/stages/structured.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `requestStructured`.
- [ ] **Step 4: Run tests and typecheck.** Expected: pass.
- [ ] **Step 5: Commit** `feat(stages): shared structured turn for frame and plan`.

### Task 4: S1 Frame, schema, prompt and validation

**Files:**
- Create: `server-jarvis/src/harness/stages/frame.ts`
- Test: `server-jarvis/src/harness/stages/frame.test.ts`

**Interfaces:**
- Consumes: `Criterion`, `ContractCommand`, `CommandCheck`, `TaskKind` (`types.ts`); `classifyCommand` (`commands.ts`).
- Produces:
  - `interface FrameDraft { criteria: Array<{ text: string; method: "command" | "browser_probe" | "file_present" | "judged_at_review"; commandId: string; path: string }>; commands: Array<{ id: string; argv: string[] }> }` (`commandId` and `path` are `""` when not used; the flat shape keeps strict decoding simple).
  - `const FRAME_SCHEMA: object` (strict object; `criteria` 1–10 items, `text` 1–200 characters; `commands` 0–3 items, `id` 2–24 characters, `argv` 1–8 strings of 1–120 characters; all fields required, `additionalProperties: false`).
  - `function parseFrame(raw: string): FrameDraft | undefined`: `JSON.parse`, then shape-check every field; any violation returns `undefined`.
  - `function buildFramePrompt(input: { request: string; kind: TaskKind; floor: Criterion[]; commands: ContractCommand[]; files: string[]; repair?: string }): { system: string; user: string }`. The system text states: draft only what the request asks for plus what a user expects to work; give every criterion a method; use `judged_at_review` for anything no command, browser probe or file check can observe; only propose commands of these forms: `bun test`, `bun run <script>`, `npm test`, `npm run <script>`, `node --test`, `python -m unittest …`, `python -m pytest …`, `python -m <package>`, `python <file>`, `node <file>`, `tsc --noEmit`, `cargo test`; never installs, downloads, shells or deletions. The user text lists the request, the kind, the floor criteria as `id · method · text`, the detected commands as `id: argv`, up to 60 paths, and, when `repair` is set, a final `Fix this: <repair>` line. Total user text stays under 3,500 characters (truncate the file list first). The wording is the implementer's; the test below pins the required content.
  - `interface FrameResult { criteria: Criterion[]; commands: ContractCommand[]; notes: string[]; executable: boolean }`
  - `function validateFrame(input: { draft: FrameDraft | undefined; floor: Criterion[]; detected: ContractCommand[]; packageJson: { scripts?: Record<string, string> } | null; root: string; browserAllowed: boolean }): FrameResult`. Rules: the floor criteria and detected commands are kept unchanged and first. Each drafted command is accepted only if its `id` matches `^[a-z][a-z0-9_]{1,23}$`, is not already taken, its argv is not a duplicate of an existing command, `classifyCommand(argv, packageJson, root) === "allowlisted"`, and fewer than 3 were already accepted; accepted commands become `ContractCommand` with `label: argv.join(" ")`, `timeoutMs: 180_000` and `family` from the executable (`python`, `node`, `typescript` for `tsc`, `rust` for `cargo`). Each drafted criterion becomes `{ id: "F<n>" (n counts from 1), text, method, source: "frame" }`; a criterion whose normalized text (lower case, whitespace collapsed) equals a floor criterion's is dropped; `command` with an unknown or rejected `commandId` → `judged_at_review`; `file_present` with an absolute path, a `..` segment, a leading `-` or an empty path → `judged_at_review`; `browser_probe` when `browserAllowed` is false → `judged_at_review`. Every downgrade and drop adds a line to `notes`. `draft === undefined` returns the floor and detected commands with a note. `executable` is true when any criterion's method is not `judged_at_review`.
  - `function downgradeUnrunnable(input: { criteria: Criterion[]; commands: ContractCommand[] }, unrunnable: CommandCheck[]): { criteria: Criterion[]; commands: ContractCommand[] }`: criteria whose method is `command` with a listed id become `judged_at_review` with ` [cannot be run here: <reason>]` appended to the text; those commands are removed.

- [ ] **Step 1: Write failing tests** in `frame.test.ts`:
  - `"parseFrame accepts a valid draft and rejects missing, extra or wrong-typed fields and non-JSON"`.
  - `"the floor and detected commands are kept first and unchanged"`: floor `[R1 (command:test), R-cli (judged_at_review)]`, detected `[test]`, draft adds one new criterion → result criteria ids `["R1","R-cli","F1"]`, `commands` still contains `test` first.
  - `"a drafted criterion that repeats a floor criterion is dropped"` (same text, different case and spacing).
  - `"an allowlisted drafted command is accepted with a label and family"`: `{ id: "unittest", argv: ["python","-m","unittest","discover","-s","tests"] }` → accepted, `family: "python"`, `label` is the joined argv.
  - `"non-allowlisted commands are dropped and their criteria downgraded"`: drafts `pip install pytest`, `npm install`, `curl http://x`, `cmd /c dir` with criteria pointing at them → none appear in `commands`; each criterion's method is `judged_at_review`; `notes` mentions each rejection. (Review Focus 1.)
  - `"an id collision or duplicate argv is dropped"`.
  - `"more than three drafted commands: only the first three allowlisted ones are kept"`.
  - `"file_present with .., an absolute path or a leading dash is downgraded"`; `"browser_probe is downgraded when browserAllowed is false"`.
  - `"an undefined draft returns the floor, a note, and executable per the floor"`. (Review Focus 2.)
  - `"executable is false when every method is judged_at_review"`.
  - `"buildFramePrompt includes the request, the floor ids, the detected command ids, the allowed command forms and, for a repair, the repair text; user text is at most 3500 characters with 200 files"`.
  - `"downgradeUnrunnable rewrites the criterion text with the reason and removes the command"`.
- [ ] **Step 2: Run to see them fail.** `bun test src/harness/stages/frame.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `frame.ts`.
- [ ] **Step 4: Run tests and typecheck.** Expected: pass.
- [ ] **Step 5: Commit** `feat(stages): frame the contract with a validated model draft`.

### Task 5: S3 Plan, schema, validation and step tracking

**Files:**
- Create: `server-jarvis/src/harness/stages/plan.ts`
- Test: `server-jarvis/src/harness/stages/plan.test.ts`

**Interfaces:**
- Consumes: `PlanStep`, `Criterion`, `ContractCommand`, `TaskKind`; `criterionStatus` and `filePresentUnder` (`ledger.ts`); `WorkLedger`.
- Produces:
  - `interface PlanDraft { steps: Array<{ intent: string; files: string[]; prediction: string; observation: string }>; extras: string[] }`
  - `const PLAN_SCHEMA: object` (strict; `steps` 1–8 items: `intent` 1–160, `files` 0–4 strings of 1–120, `prediction` 1–200, `observation` 1–120; `extras` 0–5 strings of 1–120; all required, `additionalProperties: false`).
  - `function parsePlan(raw: string): PlanDraft | undefined` (same strictness as `parseFrame`).
  - `function buildPlanPrompt(input: { request: string; kind: TaskKind; criteria: Criterion[]; commands: ContractCommand[]; facts: string; quality: string; statuses?: string; reason?: string; repair?: string }): { system: string; user: string }`. The system text states the observation grammar (`command:<id>`, `browser_probe`, `file:<path>`, `review`), that each step is small enough to finish and check inside one 15-minute segment, riskiest unknown first, step 1 runnable on its own, craft planned into the steps and feature extras listed in `extras` for after the required criteria pass, and that `quality` (the existing plan page and task page, empty when `qualityCore` is off) comes after it. The user text lists request, kind, criteria, commands, facts, and, on a replan, `statuses` (each existing step with done or open) and `reason`. User text stays under 4,000 characters.
  - `type PlanValidation = { ok: true; steps: PlanStep[]; extras: string[] } | { ok: false; problems: string[] }`
  - `function validatePlan(draft: PlanDraft | undefined, ctx: { criteria: Criterion[]; commands: ContractCommand[]; browserCriterion: boolean }): PlanValidation`. Problems: no draft; no steps; a step with an empty intent or prediction; an observation outside the grammar; `command:<id>` naming a command not in `ctx.commands`; `browser_probe` when `browserCriterion` is false; a `file:` path that is absolute, contains `..`, or is empty; step 1's observation is `review` or otherwise not executable. Valid output numbers steps `S1…` and trims whitespace.
  - `function stepDone(ledger: WorkLedger, step: PlanStep, currentHash: string): boolean`: `command:<id>` is done when the newest record with `checkId === id` and `contentHash === currentHash` has outcome `pass`; `browser_probe` likewise for `kind: "browser"`; `file:<path>` uses `filePresentUnder(ledger.workspace, path)`; `review` is never done.
  - `function currentStep(ledger: WorkLedger, currentHash: string): { step: PlanStep; index: number } | null`: the first step that is not `review` and not done; `null` when there are no steps or all observable steps are done.
  - `function renderPlanCard(ledger: WorkLedger, currentHash: string, maxChars?: number): string`, default 900; `""` when the ledger has no steps. Format: `Plan (tracked by the app): step <i> of <n> is current.` / `<id> · <intent> · files: <a, b>` / `  Expect: <prediction>` / `  Observe: <observation>` / `Done: S1, S2. Next: S3 <intent>; S4 <intent>` (intents cut to 80 characters) / `Judged at review: S5 <intent>` / `Extras, after the required criteria pass: <x>; <y>`. When no observable step is left it says `All observable steps are done; choose review when every criterion has a passing run.`. Never longer than `maxChars`.

- [ ] **Step 1: Write failing tests** in `plan.test.ts`:
  - `"parsePlan accepts a valid plan and rejects malformed ones"`.
  - `"a valid plan is numbered S1..Sn and keeps extras"`.
  - `"missing prediction, missing observation or a bad grammar is a problem naming the step"`: assert the problem text contains `S2`.
  - `"command:<id> must exist in the contract; browser_probe needs a browser criterion"`.
  - `"step 1 must be executable: a review observation on step 1 is a problem"`; `"a review observation on a later step is fine"`.
  - `"an absolute or .. file path is a problem"`.
  - `"more than eight steps cannot parse"` (schema bound mirrored in `parsePlan`).
  - `"stepDone follows records at the current hash only"`: a passing record at an older hash does not finish the step; a failing newer record does not; a passing record at the current hash does.
  - `"currentStep skips done and review steps and returns null when none are left"`.
  - `"renderPlanCard shows the current step with expect and observe, the done list, review-judged steps and extras, stays within maxChars, and is empty with no steps"`.
  - `"buildPlanPrompt includes the observation grammar, the criteria, and on a replan the statuses and reason; user text is at most 4000 characters"`.
- [ ] **Step 2: Run to see them fail.** `bun test src/harness/stages/plan.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `plan.ts`.
- [ ] **Step 4: Run tests and typecheck.** Expected: pass.
- [ ] **Step 5: Commit** `feat(stages): plan small steps with predictions and track them`.

### Task 6: The front orchestrator

**Files:**
- Create: `server-jarvis/src/harness/stages/front.ts`
- Test: `server-jarvis/src/harness/stages/front.test.ts`

**Interfaces:**
- Consumes: everything produced by Tasks 2, 4 and 5; `qualityFor` (`quality.ts`); `SessionGrant`, `StageName` (`types.ts`).
- Produces:
  - `interface FrontTurn { stage: "frame" | "plan"; system: string; user: string; schemaName: string; schema: object; maxTokens: number }` and `type FrontAsk = (turn: FrontTurn) => Promise<{ raw: string; promptTokens?: number; completionTokens?: number }>`. `maxTokens` is 700 for Frame and 900 for Plan.
  - `interface FrontTraceRow { stage: StageName; refs: string[]; output: unknown; usage?: { promptTokens?: number; completionTokens?: number; durationMs?: number } }`
  - `interface FrontInput { request: string; kind: TaskKind; root: string; files: string[]; floor: Criterion[]; detected: ContractCommand[]; packageJson: { scripts?: Record<string, string> } | null; browserAllowed: boolean; qualityCore: boolean; contentHash: string; probe: ToolProbe; ask: FrontAsk; grant: SessionGrant | null; askGrantAddendum: (commands: ContractCommand[]) => Promise<boolean>; now?: () => number }`
  - `interface FrontResult { criteria: Criterion[]; commands: ContractCommand[]; facts: FactSheet; steps: PlanStep[]; extras: string[]; grant: SessionGrant | null; gaps: string[]; traces: FrontTraceRow[] }`
  - `async function runFront(input: FrontInput): Promise<FrontResult>`.
  - `async function replanFront(input: { request: string; kind: TaskKind; criteria: Criterion[]; commands: ContractCommand[]; facts: FactSheet; factsText: string; statuses: string; reason: string; qualityCore: boolean; browserAllowed: boolean; ask: FrontAsk; now?: () => number }): Promise<{ steps: PlanStep[]; extras: string[]; traces: FrontTraceRow[] }>` (one Plan turn plus one repair; `steps` is `[]` when validation fails twice).
- Order of `runFront`: (1) `scanWorkspace`, (2) Frame turn, `parseFrame`, `validateFrame`, (3) `confirmCommands`; collect repair reasons: each unrunnable command (`<label>: <reason>`) and, if not `executable`, `no criterion has an executable observation`; (4) if any reason, one repair Frame turn (the same prompt with `repair`), re-validate and re-confirm, (5) `downgradeUnrunnable` for what is still unrunnable; if still not executable push the gap `G-no-executable-check` into `gaps`, (6) if `grant` is non-null and any accepted command was not in `detected`, call `askGrantAddendum(thoseCommands)`: approved → add their ids to a copy of the grant's `commandIds`; declined → drop them and downgrade their criteria with reason `the owner did not approve it`, (7) Plan turn with `qualityFor("planner", kind).text` only when `qualityCore`, `validatePlan`, one repair on failure, `steps: []` if it fails twice. Rows pushed to `traces`: `frame` (`output`: criteria, commands, `notes`, `executable`, `repaired`), `survey` (`output`: toolchain, files count, `commandChecks`), then `plan` (`output`: steps, extras, `accepted`, `problems`), each with token usage and `durationMs`. A parse failure or a thrown ask error in Frame is caught: floor contract, a trace note `frame failed: <message>`, continue. A thrown ask error in Plan gives `steps: []`. Abort errors are rethrown.

- [ ] **Step 1: Write failing tests** with a scripted `ask` (an array of raw replies consumed in order; it records every turn) and a fake `probe`:
  - `"happy path: frame adds a criterion and an allowlisted command, plan is accepted"`: assert result criteria include `F1`, commands include the drafted one, `steps.length > 0`, traces are `frame`, `survey`, `plan` in that order with durations ≥ 0, and the addendum was asked with exactly the drafted command.
  - `"an unrunnable command triggers exactly one frame repair"`: probe says cargo missing, floor has `cargo_test`; the second reply drops it → no `cargo_test` criterion left as a command; the repair turn's user text contains `cargo was not found`; the `ask` call count for frame is 2.
  - `"still unrunnable after repair: criterion is downgraded with the reason and the gap is recorded when nothing executable remains"`: result criterion method is `judged_at_review`, its text ends with `[cannot be run here: cargo was not found on this machine]`, `gaps` includes `G-no-executable-check`.
  - `"no executable criterion triggers one repair, then a gap"`.
  - `"a garbage frame reply falls back to the floor, and a thrown frame ask is caught"`. (Review Focus 2.)
  - `"declined addendum drops drafted commands and downgrades their criteria; the grant is unchanged"`; `"approved addendum adds the ids to a copy of the grant"`; `"no grant: no addendum prompt and drafted commands stay"`. (Review Focus 4.)
  - `"no addendum prompt when every command was detected"`.
  - `"plan invalid twice gives no steps and an accepted:false trace with the problems"`; `"plan repair succeeds on the second reply"`; `"a thrown plan ask gives no steps"`.
  - `"qualityCore on puts the plan page into the plan system text; off does not"`.
  - `"replanFront sends statuses and reason and returns new steps"`.
  - `"an abort error is rethrown"`: make `ask` throw an error whose `name` is `AbortError` (or a `StopCauseError`) and assert `runFront` rejects.
- [ ] **Step 2: Run to see them fail.** `bun test src/harness/stages/front.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `front.ts`. Compute `browserCriterion` for `validatePlan` as `criteria.some((c) => c.method.kind === "browser_probe")`.
- [ ] **Step 4: Run tests and typecheck.** Expected: pass.
- [ ] **Step 5: Commit** `feat(stages): run frame, survey and plan at session start`.

### Task 7: Wire the front stages into the engine (driver does this task)

**Files:**
- Modify: `server-jarvis/src/harness/chat-selector.ts` (the stage block, near lines 226–460)
- Modify: `server-jarvis/src/harness/stages/loop.ts`
- Test: `server-jarvis/src/harness/stages/loop.test.ts`, `server-jarvis/src/harness/stages/engine.integration.test.ts`

**Interfaces:**
- Consumes: `runFront`, `replanFront`, `FrontAsk` (Task 6); `requestStructured` (Task 3); `defaultToolProbe` (Task 2); `renderFacts`, `renderPlanCard`, `currentStep`, `stepDone`.
- Produces: new optional fields on `StageLoopInput`: `replan?: (reason: string) => Promise<void>`. No other loop signature changes.

**Behaviour:**
- **Selector wiring (`chat-selector.ts`).** In the stage block, after the task kind is set and before `runStageLoop`: when `flags.frontStages` is on and the session is new (capture `const resumed = Boolean(ledger.criteria?.length || ledger.facts)` **before** `toStageLedger` runs, and run only when `!resumed`, so a resumed ledger never re-runs), call `runFront` with `ask` implemented by `requestStructured` using the same `choiceUrl(input.baseUrl)`, `input.model`, `input.fetch`, `input.sessionId`, `run_id: <turnId>:stage-<frame|plan>`, `onSelectorUsage` and `deadlineAt` that the review call uses, `askGrantAddendum` implemented with `stageAsk({ call_id: "session-grant-addendum:<workId>", name: "session_grant_addendum", arguments: { workspace, commands: labels, edits_inside_workspace: false }, policy_source: "session_grant" })`, `probe: defaultToolProbe(input.signal)`, `files: files.files()`, `browserAllowed` as in Task 6, and `contentHash: await contentHash()`. Apply the result to the ledger: `criteria`, `commands`, `facts`, `steps`, `extras`, `grant`, and `gaps` appended to `ledger.gaps`. Write each returned trace row with `trace(...)`. When the flag is on, **skip** the existing thin `frame` and `survey` traces (the rows from `runFront` replace them); when off, behave exactly as today. Pass `gaps: [...plan.gaps, ...(ledger.gaps ?? [])]` to `runStageLoop` (so `G-no-executable-check` is a valid deliver-partial cause), and `replan` implemented with `replanFront` (statuses from `stepDone`, reason from the argument), writing `steps` and `extras` to the ledger via `onState`, and tracing its rows.
- **Loop (`loop.ts`).** In `attach` for the worker, after the contract block, append `renderFacts(ledger.facts, currentHash, 400)`-style output reduced to the toolchain and cannot-run lines when the hash no longer matches (the first brief gets the full render) and `renderPlanCard(ledger, currentHash)` when `ledger.steps?.length`. The loop needs `currentHash` per attachment: it already has `input.contentHash`. Order: `[firstLine, quality, guide, contract, facts, plan card, state card, request]`. When `ledger.facts` and `ledger.steps` are absent the brief is byte-identical to today. At each worker attachment, trace one `plan` row per step that became done since the last attachment: `trace("plan", [step.id], { stepId, prediction, observation, observed: "pass" })`, keeping the announced ids in a local set. In the `replan` case, when `input.replan` is set call it instead of `attach("planner")`; then `continue`. The old planner path stays for the flag-off case.
- **Honest gaps.** No change to `deliver.ts`: a downgraded criterion already appears in the report as `judged at review — <text> [cannot be run here: …]`.

- [ ] **Step 1: Write failing tests.**
  - `loop.test.ts`: `"the worker brief carries the plan card and fact line when the ledger has steps and facts, and is unchanged when it has neither"` (compare against the brief from a ledger without them); `"a step that becomes done is traced once with its prediction"`; `"the replan move calls input.replan and sends no planner attachment when it is provided; without it the planner attachment still runs"`.
  - `engine.integration.test.ts`:
    - `"frontStages on: frame, survey and plan run once before the first worker brief, which contains the facts, the current step and the drafted criterion"` using a scripted `fetch` that answers by `json_schema.name` (`stage_frame`, `stage_plan`, and the existing review schema), a scripted maker, and a temp workspace. Assert traces `frame`, `survey`, `plan` precede the first `build` trace and the ledger holds `facts`, `steps` and `criteria` with `F1`.
    - `"frontStages off: no frame or plan request is made, the ledger has no facts, steps or extras, and the first brief equals the brief with the flag absent"`.
    - `"resuming a ledger that has criteria and facts makes no frame, plan or addendum request"` (Review Focus 3).
    - `"the owner declining the addendum drops the drafted command and the session still runs"` and `"no grant: the addendum is never requested"` (Review Focus 4).
    - `"a model that returns empty content for frame and plan leaves the session on the floor contract and no steps, and the loop still reaches its first worker brief"` (Review Focus 2).
    - `"unrunnable cargo: the report line for the cargo criterion says judged at review with the reason, and G-no-executable-check is accepted as a deliver_partial cause"`.
- [ ] **Step 2: Run to see them fail.** `bun test src/harness/stages/loop.test.ts src/harness/stages/engine.integration.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the wiring as described.
- [ ] **Step 4: Run the stage suites, the probe suites and typecheck.** `bun test src/harness/stages scripts/stage-probes` and `bun run typecheck`. Expected: all pass, including every pre-existing test unchanged.
- [ ] **Step 5: Commit** `feat(stages): wire frame, survey and plan into the stage engine behind frontStages`.

### Task 8: Probe arms and the front-probe runner

**Files:**
- Modify: `server-jarvis/scripts/stage-probes/probe-spec.ts` (`ProbeArm`, `ProbeRun.flags`)
- Modify: `server-jarvis/scripts/stage-probes/run-probes.ts` (arm parsing and flags; pre-accept `session_grant_addendum` like `session_grant` in stage arms and record it; fake-model replies for `stage_frame` and `stage_plan`)
- Create: `server-jarvis/scripts/stage-probes/front-spec.ts`, `server-jarvis/scripts/stage-probes/score-front.ts`, `server-jarvis/scripts/stage-probes/run-front-probes.ts`
- Create: `server-jarvis/scripts/stage-probes/step2/README.md` (probe folder layout)
- Modify: `server-jarvis/scripts/stage-probes/README.md` (arm table and the new runner)
- Test: `server-jarvis/scripts/stage-probes/score-front.test.ts`, `server-jarvis/scripts/stage-probes/run-probes.test.ts`

**Interfaces:**
- Produces:
  - `ProbeArm` gains `"stage-front"`; `flags` gains `frontStages`; in `run-probes.ts` `stageEngine = arm is stage, stage-quality or stage-front` and `frontStages = arm === "stage-front"`.
  - `interface FrontProbeSpec { id: string; step: 2; source: "replay" | "sealed"; catalogue: string[]; request: string; workspace?: string; hideTools?: Array<"bun" | "node" | "python" | "cargo">; expect: { minCriteria?: number; methodsInclude?: Array<"command" | "browser_probe" | "file_present">; commandIncludes?: string[]; stepOneObservation?: "command" | "browser_probe" | "file"; maxSteps?: number } }` and `function loadFrontProbes(dir: string): Promise<Array<{ spec: FrontProbeSpec; dir: string }>>`.
  - `interface FrontRun { probeId: string; arm: "baseline" | "front"; repeat: number; taskKind: TaskKind; criteria: number; executable: number; methods: Record<string, number>; commands: string[]; commandsRunnable: boolean; stepCount: number; everyStepPredicted: boolean; stepOneRunnable: boolean; gaps: string[]; frameMs: number | null; planMs: number | null; promptTokens: number; completionTokens: number; wallMs: number; checks: Record<string, boolean>; passed: boolean }`
  - `function scoreFrontRun(spec: FrontProbeSpec, run: Omit<FrontRun, "checks" | "passed">): FrontRun`: fills `checks` for each `expect` key and `passed` when all of them hold and `executable ≥ 1` and every step has a prediction.
  - `function summarizeFront(runs: FrontRun[]): { byArm: Record<string, { runs: number; passRate: number; medianFrameMs: number | null; medianPlanMs: number | null; medianPromptTokens: number }>; spread: number }` (spread = max − min pass rate across a probe's repeats, averaged).
  - CLI: `bun scripts/stage-probes/run-front-probes.ts --dir scripts/stage-probes/step2 --arm baseline|front --repeats 3 --out <dir> [--fake-model] [--min-free-ram-gb 4]`. The `baseline` arm uses no model: classifier, `deriveContract` floor, `detectContractCommands`, no steps. The `front` arm calls `runFront` with the live llama.cpp backend from `loadConfig()`, a fixed rule for the addendum (approve when a grant exists), and `probe` returning unavailable for `hideTools`. No build or edit runs. It writes `<out>/<probe>-<arm>-<n>.json` and `<out>/contract-review.md`, which lists for each run the request, criteria with methods, commands, facts line and steps, for a frontier reviewer to read. `--fake-model` answers with fixed valid JSON so the runner can be smoke-tested without the GPU.

- [ ] **Step 1: Write failing tests.**
  - `score-front.test.ts`: `"passed requires an executable criterion, predicted steps and every expect check"`; `"commandIncludes matches a substring of a joined argv"`; `"stepOneObservation 'file' accepts file:<path>"`; `"summarizeFront reports pass rate, medians and spread per arm"`.
  - `run-probes.test.ts`: `"the stage-front arm turns on stageEngine and frontStages and leaves qualityCore off"`; `"session_grant_addendum is pre-accepted and recorded in stage arms only"` (extend the existing pattern the file uses for `session_grant`).
  - A smoke test for `run-front-probes.ts --fake-model` on a temp probe folder with one probe writes a run JSON and `contract-review.md`.
- [ ] **Step 2: Run to see them fail.** `bun test scripts/stage-probes`. Expected: FAIL.
- [ ] **Step 3: Implement** the arm changes, `front-spec.ts`, `score-front.ts` and `run-front-probes.ts`. Reuse `loadConfig`, the RAM floor check and the temp-workspace copy from `run-probes.ts` rather than duplicating them (export the helpers if needed).
- [ ] **Step 4: Run all probe tests, the stage suites and typecheck.** Expected: pass. Do not run any non-fake probe.
- [ ] **Step 5: Commit** `feat(probes): stage-front arm and the front-probe runner`.

### Task 9: Sealed front probes (separate agent; no implementer reads them)

**Files:**
- Create: `server-jarvis/scripts/stage-probes/step2/<probe-id>/probe.json` and optional `workspace/`, written by a separate sealed author. The driver stores them outside the branch (`D:\jarvis-lab` or the probes folder under `AppData\Local\jarvis-probes`) and copies them in only for Task 10.

**Contract for the author** (give this to the agent verbatim; the author has not seen the implementation):
- Write at least 8 probes in the `FrontProbeSpec` format (`front-spec.ts`, Task 8), at least as many sealed as there are replays. Cover: a browser game in an empty folder; a Python CLI with no browser and no tests folder (A1); a Python CLI where one requirement has no command that can observe it (A2); a TypeScript library in an empty folder; a multi-file build whose natural plan has more than five steps (E3); an existing Python package with a `tests/` folder and a bug request; an existing Bun project with a `test` script; a Rust crate request with `hideTools: ["cargo"]`.
- Replays from the 2026-12-08 round: held-out A (Python package layout, shadowing bug) and trial 5 (all green) as workspace-plus-request starts, `source: "replay"`.
- Each probe's `expect` states what an independent frontier engineer would require of a good contract and plan for that request, not what the implementation happens to produce. Keep the set free of wording copied from the stage prompts.
- [ ] **Step 1:** driver dispatches the author (Sonnet 5.5, fresh context, no repo access beyond `front-spec.ts` and the failure-modes catalogue) and confirms the output validates with `loadFrontProbes`.
- [ ] **Step 2:** commit nothing from this task to the branch until Task 10 starts.

### Task 10: Measure (GPU hold; the owner lifts it)

This task needs the llama-server, so it does not start until the owner says the GPU hold is lifted. It is the evidence for the whole step.

- [ ] **Step 1: Close the Step 1 gate that is still open.** With the hold lifted: rerun the Step 1 stage probes for the arms `candidate`, `stage` and `stage-quality`, 3 repeats each (the cores plan's Task 7 command lines), and run Task 20 of the Step 1 plan, the end-to-end build on both engines (brief at `...\jarvis-probes\sealed\e2e-step1\brief.md`). Record both in `docs/superpowers/plans/2026-12-12-stage-step2-probe-results.md`.
- [ ] **Step 2: Front probes.** `bun scripts/stage-probes/run-front-probes.ts --dir scripts/stage-probes/step2 --arm baseline --repeats 3 --out <dir>` and the same with `--arm front`. Check free RAM first (the runner exits with code 2 below 4 GB).
- [ ] **Step 3: Judge the contracts and plans.** Give `contract-review.md` to a frontier reviewer (Sonnet 5.5 or Grok 4.7) with the requests and ask, per probe, whether the contract captures the request, whether the plan's steps are the right size and order, and whether any prediction is empty. Their notes go in the results document. The local model never judges.
- [ ] **Step 4: Apply the pass rule** (§8.2): the absolute measures improve beyond the spread of the 3 repeats on the targeted probes and do not regress elsewhere; false completions and overclaims stay at 0; Frame and Plan wall time (`frameMs`, `planMs`) is reported against any gain, and a stage that adds wall time without a gain is reverted by turning the flag off or dropping that stage in `runFront`.
- [ ] **Step 5: Optional ablation, if the owner wants it:** run the `stage-front` arm on the Step 1 probes to check Frame and Plan do not regress them.
- [ ] **Step 6: Write the results document and give the owner the verdict and the decisions it needs** (merge behind the flag, rework, or revert). No push to `origin`.

---

## Self-review

**Spec coverage.** S1 (draft + floor + methods + gate): Task 4 and the gate and repair in Task 6. S2 (scan, toolchain probe, hash-tied facts, command confirmation, one repair, downgrade with real cause): Tasks 2 and 6. S3 (steps with intent, files, prediction, observation; step 1 runnable; extras; no approval pause; gate): Tasks 5 and 6, with the extras shown in the card and the plan page already placing extras after required work. §5.3 vetting: Task 4 plus the addendum in Tasks 6–7. §8.1 progress counted as criteria newly passing and "two replans" rule: unchanged in `decide.ts`; the plan adds `plan` trace rows for steps that resolve, which is the predictions' record. §8.2 probes: Tasks 8–10. A1, A2, E3: Frame drafts commands for layouts the detector misses and `judged_at_review` for unobservable requirements; Plan sizes steps to one segment.

**Types.** `FactSheet`, `PlanStep` and the `Criterion.source` union are defined in Task 1 and used unchanged in Tasks 2, 4, 5, 6 and 7. `FrontAsk`, `FrontTraceRow` and `ToolProbe` are defined where first produced (Tasks 6 and 2) and reused in Tasks 7 and 8. `requestStructured`'s `stage` names (`frame`, `plan`) match the `FrontTurn.stage` values.

**Proportion.** About 4× the Step 2 spec text, with no function bodies except where signatures and tests do not decide the behaviour.

**Known limits, to tell the owner.** (a) A baseline record taken before Frame is linked only to floor criteria, not drafted ones, until the next run. (b) The unrunnable-command downgrade can let a session reach `review` with no executable criterion left; the `G-no-executable-check` gap and the report's `judged at review … [cannot be run here: …]` line make this visible, but the app does not force a partial delivery. (c) Drafted commands need the one addendum prompt, so a session now shows the owner up to two prompts at start.
