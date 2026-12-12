# Stage Harness Step 2b: Front Stages That Observe — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the five defects found in the Step 2 front stages. Frame must produce checks the app can run (also in empty folders). Commands must never be dropped for reasons the model cannot see. No criterion may pass vacuously. The reviewer must see and judge the contract. Optional extras must not reach the worker during required work.

**Architecture:**
- An app-side tier (XS/S/M/L) decides how many front turns run.
- Frame v2 returns separate, flat arrays: CLI examples, call examples, named existing tests, judged questions, constraints and extras. The app mints every id and builds every argv. Model text never becomes code.
- Examples run through two fixed, checked-in runner scripts, in an isolated offline copy of the workspace. Each example is one record linked to exactly one criterion.
- Plan v2 (tiers M/L only) has steps that close criterion ids. The app tracks red→green.
- The review gets a criteria-aware card. With decision 2, it also gets a verdict turn whose citations the app verifies.

**Tech Stack:** Bun + TypeScript (`server-jarvis`), `bun test`, Python 3 stdlib (`unittest`, `importlib`), llama-server with Qwen4-35B-A3B only in the measurement tasks.

**Spec:** `docs/superpowers/specs/2026-12-09-stage-harness-design.md` (§5.3, §6 S1–S3, S8, §8.1, §8.2). Diagnosis and redesign: `docs/superpowers/plans/2026-12-12-stage-step2-quality-analysis.md`, which is the source for every decision below. Builds on the Step 2 plan `2026-12-12-stage-harness-step2.md` (the existing `survey.ts`, `structured.ts`, `front.ts`, `frame.ts`, `plan.ts`).

## The five defects, and the tasks that close them

| # | Defect (as told to the owner) | Closed by |
|---|---|---|
| 1 | Rejected plans: inline `command:node -e …` checks; only contract commands are accepted; empty folders have none | 5, 6, 7, 10, 11 (empty folders get entry/CLI and call examples plus an app-built suite; Plan v2 closes criterion ids, never free-text commands) |
| 2 | Dropped commands: naming rule never told; the retry doesn't say why | 3, 7, 10 (no model ids or argv at all; the repair lists every drop and truncation) |
| 3 | Checks that prove nothing: "file exists" for "don't modify"; one green run marks every criterion | 4, 5, 7, 8, 10, 11 (`unchanged` by hash, named tests, per-example records, suite records link only to suite criteria, start-of-run red/green, no `file:` steps) |
| 4 | Reviewer never sees the criteria; unexecutable ones reported as verified | 13 (card plus honest states), 14 (verdicts, decision 2) |
| 5 | Scope creep from plan extras | 2, 7, 11, 12 (extras only from Frame, build kind tier M/L, hidden until required items pass; implied caps per kind; the `minimal` constraint) |

## Owner decisions this plan depends on (unanswered; planned on the "yes" path)

- **Decision 1 (binding examples):** Frame examples become app-run checks the worker cannot edit, plus one `contest`. *No-path:* flag `frontExamples` stays off. Task 7 turns every example into a judged question. Tasks 6 and 9's example parts stay dormant. Empty folders then still get the app-built suite (Task 7) but no example checks.
- **Decision 2 (criteria-aware review in Step 2):** Task 14. *No-path:* flag `reviewVerdicts` stays off. Task 13 still fixes the card and the honest states.
- **Decision 3 (XS gets no Frame turn):** Task 2's constant `TIER_XS_ENABLED`. *No-path:* set it to `false`, so XS becomes S.
- **Decision 4 (sampler changes):** not used here (left for later).
- **Decision 5 (cherry-pick to master):** not planned (no master changes in this plan).
- **Decision 6 (GPU windows and a sealed author):** Tasks 16–18.

## Global Constraints

- Flags (all default `false`, all in `SelectorTrialFlags`):
  - `frontStages` (`JARVIS_FRONT_STAGES`, exists);
  - `frontExamples` (`JARVIS_FRONT_EXAMPLES`, new);
  - `reviewVerdicts` (`JARVIS_REVIEW_VERDICTS`, new).
  - `frontExamples` and `reviewVerdicts` have effect only when `frontStages` is on.
  - With `frontStages` off, no prompt, ledger field, trace or approval changes. The existing `stage`-arm brief must stay byte-identical; the Step 2 tests already pin this.
- A resumed session (ledger already has `criteria` or `facts`) never re-runs Tier, Frame, Survey, Plan or the start-of-run checks.
- **Security (the model never controls code, executables, network or paths outside the workspace):**
  - S1. Model text is never interpolated into source code or into an executable position. Examples are written as JSON data files and read by two fixed runner scripts checked into the repo (`accept-runner.ts`, `accept_runner.py`). Executables (`bun`, `node`, `PY` from `commands.ts`) are chosen by the app from an enum.
  - S2. No inline code: no `-e`, `-c`, `--eval`, `-p`, `--print` anywhere in app-built argv. Every model-supplied CLI argument must pass `unsafeArgvArgument` (`commands.ts`) and must not match `/:\/\//`, `/^[-]{1,2}(e|c|p|eval|print|import|require|loader)\b/`.
  - S3. No installs or network: example runs use `noNetworkEnv(process.env)` plus `NODE_OPTIONS=""`, `PYTHONNOUSERSITE=1`, `PYTHONDONTWRITEBYTECODE=1`. Bun always runs as `bun --no-install …`, so auto-install of a missing import is disabled. Python always runs as `PY -I -B …`. No package manager is ever invoked by an example. Intents mentioning installs are removed from plans (Task 11).
  - S4. No writes to the real workspace or outside it from examples: examples run with `cwd` set to a temporary copy of the workspace (`os.tmpdir()/jarvis-accept-<8 hex>`), and the copy is deleted afterwards.
    - `node_modules` is linked into the copy, never copied. On Windows it is a `junction`; elsewhere a `dir` symlink.
    - Cleanup removes the link with `fs.unlinkSync` after `fs.lstatSync(...).isSymbolicLink()` is true, asserts the original `node_modules` still exists, and only then removes the copy with `fs.rmSync(copy, { recursive: true, force: true })`.
    - Residual risk, recorded and not hidden: the program under test is worker-written code running as the user, exactly as `bun test` already is (spec §5.3, §9 item 2).
  - S5. Paths from the model:
    - shape `^[A-Za-z0-9_][A-Za-z0-9_./-]{0,118}$`, no `..` segment, no `node_modules` segment, not absolute;
    - resolved with `realpathSync` inside the copy root at run time.
  - S6. Export names `^[A-Za-z_$][A-Za-z0-9_$]{0,63}$` and not in `{"__proto__","constructor","prototype","default"}` (use `default` via a separate `exportName: "default"` rule: allowed only as the literal string `default`). JSON fields: `argsJson` parses to an array of at most 6 items; `valueJson` parses; each field is at most 400 characters.
  - S7. Bounds: 15,000 ms per example (tree kill via `spawnBounded`); 120,000 ms per accept run; 64 KB captured output per example; stdin at most 200 characters; at most 4 CLI arguments of at most 40 characters each; a copy is refused above 2,000 files or 50 MB (excluding `IGNORED_DIRS`). A refusal gives an `error` record "workspace too large for an isolated acceptance run".
- App-built commands (suite, named tests) use only the allowlisted forms of `classifyCommand` and join the grant only through the existing `session_grant_addendum` prompt. Declined → their criteria become judged with " [cannot be run here: the owner did not approve it]".
- The local model never judges quality. Quality and taste verdicts in measurement come from Sonnet 5.5, Grok 4.7 or Sol 6.2 only.
- Sealed probes are written by a separate agent and never read by implementers. The 11 probes measured on 2026-12-12 are a development set. No prompt wording may be fitted to them.
- Run `bun test` and `bun run typecheck` from PowerShell in `server-jarvis`. First set `$env:npm_config_cache` to a writable folder (the Step 2 plan's path, or `%TEMP%\jarvis-npm-cache`). Bun cannot launch `py`; use `PY`.
- No GPU, llama-server or model run before Tasks 16–18, and those only after the owner lifts the hold (decision 6). No push, no merge to master.
- Conventional commits on `feat/stage-harness-step2`, ending with the attribution line the session's instructions give. Never commit anything under `.superpowers/`.

## Review Focus

1. **Deleting the acceptance copy follows the `node_modules` link and wipes the real `node_modules`** (this happened in this repo on 2026-11-10). Expected: the real folder survives. Test in Task 6.
2. **A workspace module imports a package that is not installed:** Bun must fail offline with a not-found error, never fetch. Test in Task 6.
3. **Hostile model strings:**
   - args `-e`, `--eval=x`, `http://x`, `..\\x`, `C:\\x`, `$(x)`;
   - entry `-c` or `node_modules/x.js`;
   - export `__proto__`;
   - module `../x.ts`.

   Each is rejected with a note, never run. Tests in Tasks 5 and 7.
4. **A program under test that hangs on stdin, forks children or prints 10 MB:** killed at 15 s, output capped, the run continues with the next example. Test in Task 6.
5. **An example program writes files** (for example a JSON store): the real workspace content hash is unchanged after the accept run, and records are attributed to the pre-run hash. Test in Task 6.

---

### Task 1: Types, ledger fields and flags

**Files:**
- Modify: `server-jarvis/src/harness/stages/types.ts`
- Modify: `server-jarvis/src/harness/work-ledger.ts` (the `WorkLedger` interface near lines 79–89 and the clone near lines 140–170)
- Modify: `server-jarvis/src/harness/selector-checkpoints.ts` (the ledger serializer)
- Modify: `server-jarvis/src/harness/selector-flags.ts`
- Modify: `server-jarvis/src/index.ts` (read `JARVIS_FRONT_EXAMPLES` and `JARVIS_REVIEW_VERDICTS` beside `JARVIS_FRONT_STAGES`; pass them wherever `frontStages` is passed)
- Test: `server-jarvis/src/harness/stages/ledger.test.ts`, `server-jarvis/src/harness/selector-flags.test.ts`

**Interfaces:**
- Produces (in `types.ts`):
  - `type Tier = "XS" | "S" | "M" | "L"`
  - `type ImpliedWhy = "first_run" | "empty_input" | "bad_input" | "error_message" | "help" | "persistence" | "install_and_import" | "phone_width" | "restart" | "existing_behaviour"`
  - `ObservationMethod` gains `{ kind: "example"; exampleId: string }`, `{ kind: "named_test"; commandId: string }` and `{ kind: "unchanged"; path: string; sha256: string | null }` (`null` = the file was absent at start). Existing members stay.
  - `Criterion` gains optional `origin?: { quote: string } | { implied: ImpliedWhy } | { clause: string }` and `contested?: string`.
  - `interface CliExample { id: string; kind: "cli"; runtime: "python" | "node" | "bun"; entry: string; args: string[]; stdin: string; exit: "zero" | "nonzero"; stdoutHas: string[]; stderrHas: string[] }`
  - `interface CallExample { id: string; kind: "call"; runtime: "bun" | "python"; module: string; exportName: string; argsJson: string; outcome: "returns" | "throws"; valueJson: string; messageHas: string }`
  - `type AcceptExample = CliExample | CallExample`
  - `interface JudgedVerdict { criterionId: string; verdict: "yes" | "no" | "unclear"; file: string; line: number; quote: string; verified: boolean; contentHash: string }`
  - `PlanStep` becomes `{ id: string; intent: string; files: string[]; closes: string[]; redAtStart: string[] }` (the fields `prediction` and `observation` are removed; the branch is unmerged, so no persisted ledgers carry them).
  - `ExperimentRecord.kind` becomes `"command" | "browser" | "example"`.
- Produces on `WorkLedger` (all optional): `tier?: Tier`, `examples?: AcceptExample[]`, `verdicts?: JudgedVerdict[]`, `plannedFiles?: Array<{ path: string; role: "entry" | "module" | "test" | "doc" | "config" }>`, `greenAtStart?: string[]`, `sizeHint?: "minimal"`, `entry?: { runtime: "python" | "node" | "bun"; path: string }`.
- Produces: `SelectorTrialFlags.frontExamples: boolean`, `SelectorTrialFlags.reviewVerdicts: boolean`, both default `false`.

- [ ] **Step 1: Write failing tests.**
  - `"tier, examples, verdicts, plannedFiles, greenAtStart, sizeHint and entry survive clone and checkpoint round trip"`: deep equality after clone and after save/load (use the round-trip helper the existing checkpoint test uses). Mutating `clone.examples[0].args` leaves the original unchanged.
  - `"a ledger without the new fields loads with them undefined"`.
  - `"frontExamples and reviewVerdicts default to false and resolve from a partial"`.
- [ ] **Step 2: Run** `bun test src/harness/stages/ledger.test.ts src/harness/selector-flags.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Copy the conditional-spread and deep-copy pattern the file already uses for `facts` and `steps`. Fix every compile error from the `PlanStep` change by deleting the `prediction`/`observation` uses; Task 11 rewrites `plan.ts`. Until then, mark `plan.test.ts` cases that use the old fields with `test.skip` and the comment `// rewritten in Task 11`.
- [ ] **Step 4: Run** the tests above and `bun run typecheck`. Expected: PASS, no type errors.
- [ ] **Step 5: Commit** `feat(stages): ledger fields and flags for observing front stages`.

### Task 2: Task kind fix and tier (S0)

**Files:**
- Modify: `server-jarvis/src/harness/stages/task-kind.ts`
- Create: `server-jarvis/src/harness/stages/tier.ts`
- Test: `server-jarvis/src/harness/stages/task-kind.test.ts`, `server-jarvis/src/harness/stages/tier.test.ts`

**Interfaces:**
- Produces:
  - `const TIER_XS_ENABLED = true` (depends on decision 3; set to `false` on "no").
  - `function countBehaviours(request: string): number`: split into sentences on `/[.!?;]\s+/`, then each sentence on `/,\s*(?:and\s+|or\s+)?|\s+and\s+/`; count pieces with at least 3 words.
  - `function classifyTier(input: { kind: TaskKind; fileCount: number; request: string; baselineFailedLocated: boolean }): { tier: Tier; reasons: string[] }`. Rules, in order:
    1. `kind === "fix" && baselineFailedLocated && TIER_XS_ENABLED` → XS.
    2. `fileCount === 0`: `/\b(readme|separate (?:files|modules))\b/i` matches, or behaviours > 8 → L; behaviours ≤ 2 → S; otherwise M.
    3. `kind === "fix"` → S.
    4. `kind === "change"`: behaviours ≤ 4 → S, otherwise M.
    5. otherwise M.

    `reasons` names each rule that fired.
  - `const TIER_BUDGET: Record<Tier, { frameMaxTokens: number; planMaxTokens: number; examples: number; namedTests: number; judged: number; constraints: number; impliedBuild: number; extras: number; planSteps: number }>` with exactly:
    - XS: 0, 0, 0, 0, 0, 0, 0, 0, 0
    - S: 1600, 0, 4, 3, 3, 3, 2, 0, 0
    - M: 2400, 1300, 6, 4, 4, 3, 4, 3, 6
    - L: 3000, 1700, 8, 4, 5, 3, 6, 4, 8

    `extras` applies to build kind only; other kinds use 0.
  - `function impliedCap(kind: TaskKind, tier: Tier): number`: build → `TIER_BUDGET[tier].impliedBuild`; change → `min(1, impliedBuild)`; fix → 0; review/answer → 0.
  - `function impliedMenu(kind: TaskKind): ImpliedWhy[]`:
    - build → `first_run, empty_input, bad_input, error_message, help, persistence, install_and_import, phone_width, restart`;
    - change → `existing_behaviour, empty_input, bad_input`;
    - fix → `existing_behaviour`;
    - others → `[]`.
- Kind fix in `classifyTaskKind`:
  - when `fileCount === 0`, not read-only/audit and not a question → `"build"` before the feature-verb rule;
  - `BROKEN_ERROR` matches no longer make a feature request `fix` (the feature-verb branch runs before the defect test; it already does, so only the empty-folder rule is new);
  - add `/\bshould\s+(?:throw|raise|return)\b[^.\n]{0,40}\berror\b/i` to an exclusion that is checked before `BROKEN_ERROR`.

- [ ] **Step 1: Write failing tests** with synthetic requests only (do not copy probe text):
  - `"an empty folder request is build"`: "Make a command-line tool that counts words in a file", `fileCount: 0` → `build`.
  - `"should throw an error is not a defect"`: "Start a small library that parses colours; bad input should throw an error naming the problem", `fileCount: 0` → `build`; with `fileCount: 3` → `change`.
  - `"a fix with a located failing baseline is XS"`, and `"…is S when TIER_XS_ENABLED is false"`. Inject via a parameter `xsEnabled?: boolean` on `classifyTier`, default `TIER_XS_ENABLED`.
  - `"countBehaviours"`: "Add a, b and c. Also d." → 4 (each piece ≥ 3 words, so use multi-word pieces in the fixture).
  - `"README or separate modules in an empty folder is L"`; `"two behaviours in an empty folder is S"`; `"a change with five behaviours is M"`.
  - `"impliedCap is 0 for fix, at most 1 for change"`.
- [ ] **Step 2: Run** `bun test src/harness/stages/task-kind.test.ts src/harness/stages/tier.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** as specified.
- [ ] **Step 4: Run** the tests, the whole `src/harness/stages` suite and typecheck. Expected: PASS. If an existing `task-kind` test expects `change` for an empty-folder request, update it and say so in the commit body.
- [ ] **Step 5: Commit** `feat(stages): tier work by size and classify empty-folder builds`.

### Task 3: Structured turns report truncation; schema size guard

**Files:**
- Modify: `server-jarvis/src/harness/stages/structured.ts`
- Create: `server-jarvis/src/harness/stages/schema-size.ts`
- Test: `server-jarvis/src/harness/stages/structured.test.ts`, `server-jarvis/src/harness/stages/schema-size.test.ts`

**Interfaces:**
- Produces:
  - `requestStructured(input): Promise<{ content: string; truncated: boolean }>`. `truncated` is `true` exactly when `finish_reason === "length"`, and then `content` is `""`. Update its one caller (the `frontAsk` in `chat-selector.ts`) and `FrontAsk` in `front.ts` to return `{ raw: string; truncated: boolean; promptTokens?; completionTokens? }`.
  - `function worstCaseChars(schema: object): number`: walks a JSON schema. An object counts `2 + Σ(key length + 4 + child)`. An array counts `2 + maxItems × (child + 1)`; a missing maxItems throws. A string counts `maxLength + 2`; a missing maxLength throws. An enum string counts its longest value + 2. An integer counts 7, a boolean 5. `oneOf`/`anyOf` take the max.
  - `function worstCaseTokens(schema: object): number` = `Math.ceil(worstCaseChars(schema) / 2.5)`.

- [ ] **Step 1: Write failing tests:** `"a length finish returns truncated true and empty content"`; `"a stop finish returns truncated false"`; `"worstCaseChars of a known small schema equals the hand count"` (an object with one string of maxLength 10 and an array of 2 enum strings `["ab","abc"]` → compute in the test); `"a string without maxLength throws"`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the `stages` suite and typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(stages): report truncated structured turns and bound schema size`.

### Task 4: Survey digest, test index and module probes

**Files:**
- Modify: `server-jarvis/src/harness/stages/survey.ts`
- Modify: `server-jarvis/src/harness/stages/types.ts` (add fields to `FactSheet`)
- Test: `server-jarvis/src/harness/stages/survey.test.ts`

**Interfaces:**
- Produces:
  - `FactSheet` gains `tests: Array<{ file: string; name: string; runner: "bun" | "python" }>` (at most 80) and `modules: { pytest: boolean; localTsc: boolean }`.
  - Test index, from the same walk:
    - for `*.test.(ts|tsx|js|mjs|mts)`: every `test("…"` / `it("…"` / `test('…'` / `it('…'` title (the first string literal, ≤ 120 characters);
    - for `test_*.py`: `Class.method` for each `def test_…` inside a `class …(…TestCase…)`, and bare `test_…` names for module-level functions.
  - `defaultToolProbe` stays. Add `async function probeModules(signal: AbortSignal, root: string): Promise<{ pytest: boolean; localTsc: boolean }>`: `pytest` = `PY -m pytest --version` exits 0 within 5,000 ms (app-fixed argv, `noNetworkEnv`); `localTsc` = `node_modules/.bin/tsc` or `.cmd` exists under `root`.
  - `scanWorkspace` gains an optional `probeModules` input (default: none, giving `{ pytest: false, localTsc: false }`) so tests stay offline.
  - `function renderFrameDigest(facts: FactSheet, root: string, maxChars = 4000): string`. Lines, in order:
    - toolchain line (as `renderFacts`);
    - `Modules: pytest yes|no; local tsc yes|no`;
    - `Tests:` one line per test `file :: name` (at most 30);
    - `Files:` with outline (as `renderFacts`);
    - then `--- <path> ---` plus full text for text files under 2,048 bytes, test files first, until `maxChars`.

    Never exceeds `maxChars`.

- [ ] **Step 1: Write failing tests** with temp dirs:
  - `"test index lists bun titles and python Class.method names"`;
  - `"renderFrameDigest puts small test files first and stays within maxChars"`;
  - `"an empty workspace renders a digest with Tests: none and Files: none"`;
  - `"modules default to false without a probe"`.
- [ ] **Step 2: Run** `bun test src/harness/stages/survey.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(stages): survey a frame digest with a test index and module probes`.

### Task 5: App-built commands and example vetting (security core)

**Files:**
- Create: `server-jarvis/src/harness/stages/vetting.ts`
- Modify: `server-jarvis/src/harness/stages/experiment.ts` (`SpawnBoundedInput.stdin?: string`; when set, use `stdio: ["pipe","pipe","pipe"]`, write it and end stdin; otherwise unchanged)
- Test: `server-jarvis/src/harness/stages/vetting.test.ts`, `server-jarvis/src/harness/stages/experiment.test.ts` (one stdin test)

**Interfaces:**
- Consumes: `unsafeArgvArgument`, `classifyCommand`, `PY` (`commands.ts`); `FactSheet`.
- Produces:
  - `type SuiteRunner = "bun_test" | "node_test" | "python_unittest" | "python_pytest" | "cargo_test" | "none"`
  - `function suiteCommand(runner: SuiteRunner, facts: FactSheet, root: string): { command: ContractCommand } | { problem: string }`. The argv is fixed:
    - `bun_test` → `["bun","--no-install","test"]`
    - `node_test` → `["node","--test"]`
    - `python_unittest` → `[PY,"-m","unittest","discover","-s","tests"]` when `tests/` exists, else `[PY,"-m","unittest","discover"]`
    - `python_pytest` → `[PY,"-m","pytest","-q"]`, only when `facts.modules.pytest`, else problem `"pytest is not installed on this machine"`
    - `cargo_test` → `["cargo","test","--offline"]`

    The id is always `"suite"`. The runtime must be available in `facts.toolchain`, else problem `"<tool> was not found on this machine"`. `none` → problem `"no suite requested"`.
  - `function namedTestCommand(test: { file: string; name: string }, facts: FactSheet, index: number): { command: ContractCommand } | { problem: string }`. The test must be in `facts.tests`. The id is `` `t_${index}` ``. The argv:
    - bun → `["bun","--no-install","test", file, "-t", escapeRegExp(name)]`;
    - python unittest → `[PY,"-m","unittest", dotted]`, where `dotted` = the path without `.py`, separators replaced by `.`, plus `.` + name.
  - `function vetPath(path: string): string | null` (returns the problem or `null`). Rule S5.
  - `function vetCliExample(raw: { runtime: string; entry: string; args: string[]; stdin: string }): string | null`. Rules:
    - runtime ∈ `python|node|bun`;
    - entry passes `vetPath` and has the extension `.py` (python), `.js|.mjs|.cjs` (node) or `.ts|.tsx|.js|.mjs` (bun);
    - at most 4 args of at most 40 characters;
    - each arg passes rule S2;
    - stdin at most 200 characters.
  - `function vetCallExample(raw: { runtime: string; module: string; exportName: string; argsJson: string; valueJson: string; outcome: string }): string | null`. Rules: runtime ∈ `bun|python`; module passes `vetPath` with the extension `.ts|.tsx|.js|.mjs` (bun) or `.py` (python); rule S6.
  - All app-built argv must satisfy `classifyCommand(argv, null, root) === "allowlisted"` or carry a known reason. Note: `bun --no-install test` needs `classifyCommand` to accept a leading `--no-install` for bun. Add exactly that: strip one leading `--no-install` before the bun rules.

- [ ] **Step 1: Write failing tests:**
  - `"suiteCommand builds fixed argv and refuses pytest when not installed"`;
  - `"suiteCommand refuses cargo when cargo is missing, with the reason"`;
  - `"namedTestCommand refuses a test not in the index"`;
  - `"namedTestCommand builds a dotted unittest id"` (`tests/test_x.py` + `Paging.test_last` → `tests.test_x.Paging.test_last`);
  - `"vetCliExample rejects hostile args"`, table: `-e`, `--eval=1`, `-c`, `http://x`, `..\\x`, `C:\\x`, `/etc/x`, `$(x)`, `%PATH%`, a 41-char arg, 5 args → each returns a non-null problem; `--ignore-case`, `report.csv`, `3` → `null`;
  - `"vetCliExample rejects entries -c, node_modules/x.js, ../x.py, a.py for node"`;
  - `"vetCallExample rejects __proto__, constructor, a non-array argsJson, 7 args, invalid JSON"`;
  - `"classifyCommand allows bun --no-install test and still asks for bun --no-install x"`;
  - in `experiment.test.ts`: `"spawnBounded passes stdin to the child"` (spawn `PY -I -c` is not allowed in product code, but the test may use a fixture script file that echoes stdin).
- [ ] **Step 2: Run** `bun test src/harness/stages/vetting.test.ts src/harness/stages/experiment.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the `stages` suite and typecheck. Expected: PASS, including the existing `commands.test.ts`.
- [ ] **Step 5: Commit** `feat(stages): app-built suite and named-test commands and example vetting`.

### Task 6: The acceptance runner (isolated, offline, fixed scripts)

**Files:**
- Create: `server-jarvis/src/harness/stages/accept.ts`
- Create: `server-jarvis/src/harness/stages/accept-runner/accept-runner.ts` (fixed Bun script)
- Create: `server-jarvis/src/harness/stages/accept-runner/accept_runner.py` (fixed Python script)
- Test: `server-jarvis/src/harness/stages/accept.test.ts`

**Interfaces:**
- Consumes: `AcceptExample`, `RecordDraft`, `spawnBounded` (with `stdin`), `noNetworkEnv`, `workspaceContentHash`, `vetCliExample`, `vetCallExample`, `IGNORED_DIRS`, `PY`.
- Produces:
  - `async function runAcceptance(input: { root: string; examples: AcceptExample[]; signal: AbortSignal; contentHash: () => Promise<string>; now?: () => number }): Promise<RecordDraft[]>`. Behaviour:
    1. Record `hash = await contentHash()` first.
    2. Re-vet every example (Task 5). A failing example gives `{ kind: "example", checkId: example.id, outcome: "error", tail: "refused: <problem>" }` and is not run.
    3. Make the copy (rule S4 and S7 caps). A copy refusal returns an `error` record for every example.
    4. CLI examples, in array order, in the same copy:
       - if `entry` does not exist in the copy → `outcome: "fail"`, tail `entry file <entry> does not exist yet`, no spawn;
       - else spawn `[exe, entry, ...args]` (exe: `PY -I -B` for python, `node` for node, `bun --no-install` for bun) with `cwd` = copy, `stdin`, env per rule S3, 15,000 ms;
       - pass when exit matches (`zero` = 0, `nonzero` ≠ 0 and not null) and every `stdoutHas`/`stderrHas` item is a case-insensitive substring of that stream. Capture stdout and stderr separately: extend `spawnBounded` with `separate?: true`, returning `stdout`/`stderr`; when not set, unchanged.
    5. Call examples: write `examples.json` into a temp dir *outside* the copy (`jarvis-accept-data-<8 hex>`) with only `{ id, module, exportName, argsJson, outcome, valueJson, messageHas }` per example, then run once per runtime:
       - Bun: `["bun","--no-install", <abs accept-runner.ts>, <copyRoot>, <abs examples.json>]`
       - Python: `[PY,"-I","-B", <abs accept_runner.py>, <copyRoot>, <abs examples.json>]`

       Each runner prints exactly one JSON line per example to stdout: `{"id":"F3","pass":true|false,"detail":"<≤300 chars>"}`. Missing lines → `error` with tail `runner gave no result`.
    6. Each record: `kind: "example"`, `checkId: id`, `label` = a one-line rendering (`cli: python app.py --x → exit zero, stdout has "Total"` / `call: parse("1h") returns 3600`), `contentHash: hash`, `exitCode`, `durationMs`, `errors: []`, `errorsOmitted: 0`, and `tail` = detail or an output tail of ≤ 800 characters.
    7. Cleanup per rule S4, in `finally`, including the data dir.
  - Runner contract (both scripts, fixed code, no `eval`):
    - read the JSON file;
    - for each example resolve `realpath(join(copyRoot, module))` and refuse when outside `copyRoot`;
    - import it (Bun: `await import(pathToFileURL(p).href)`; Python: `importlib.util.spec_from_file_location` after `sys.path.insert(0, copyRoot)`);
    - take `mod[exportName]` only as an own property; it must be a function;
    - call it with `...JSON.parse(argsJson)`;
    - `returns`: deep equality with `JSON.parse(valueJson)` (Bun: `Bun.deepEquals`; Python: `==` after `json.loads`);
    - `throws`: it must throw, and `messageHas` (if non-empty) is a case-insensitive substring of the message;
    - each example runs inside try/except, so one failure never stops the rest.

- [ ] **Step 1: Write failing tests** (temp workspaces; no model):
  - `"a CLI example is red before the entry exists and green after it is written"` (Python fixture `app.py` printing `Total: 3` for `--sum 1 2`).
  - `"a call example returns and a throws example checks the message"` (a Bun fixture `src/lib.ts` exporting `double` and `fail`).
  - `"a Python call example imports a sibling module"` (`pkg/__init__.py`, `pkg/core.py`).
  - `"an example that writes a file leaves the real workspace hash unchanged"` (Review Focus 5).
  - `"cleanup removes the node_modules link and the real node_modules still exists"`: create `node_modules/x/index.js` in the workspace, run, then assert `existsSync(root/node_modules/x/index.js)` (Review Focus 1).
  - `"a module importing a missing package fails offline with not found"`: fixture imports `left-pad-not-installed-xyz`; assert `pass: false` and the detail contains `not found` or `Cannot find`, case-insensitive (Review Focus 2).
  - `"a hanging stdin reader is killed at 15 s and the next example still runs"`: inject a smaller timeout via an internal option `exampleTimeoutMs` (default 15,000) so the test runs at 500 ms (Review Focus 4).
  - `"a refused example is an error record and is not spawned"`.
  - `"a workspace over the file cap gives error records"`: inject `maxFiles` as an option (default 2,000).
- [ ] **Step 2: Run** `bun test src/harness/stages/accept.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Use `fs.cpSync(root, copy, { recursive: true, filter })` with a filter that skips `IGNORED_DIRS` and symlinks, then link `node_modules` per rule S4.
- [ ] **Step 4: Run** the test alone, then the `stages` suite. Expected: PASS. Rerun load-sensitive tests alone if they time out.
- [ ] **Step 5: Commit** `feat(stages): run acceptance examples in an isolated offline copy`.

### Task 7: Frame v2: flat arrays, app-minted ids, honest repair (depends on decision 1 for example binding)

**Files:**
- Modify: `server-jarvis/src/harness/stages/frame.ts` (replace `FrameDraft`, `FRAME_SCHEMA`, `parseFrame`, `buildFramePrompt`, `validateFrame`; keep `downgradeUnrunnable`)
- Test: `server-jarvis/src/harness/stages/frame.test.ts` (rewrite)

**Interfaces:**
- Consumes: `TIER_BUDGET`, `impliedCap`, `impliedMenu` (Task 2); `worstCaseTokens` (Task 3); `renderFrameDigest`, `FactSheet` (Task 4); `suiteCommand`, `namedTestCommand`, `vetPath`, `vetCliExample`, `vetCallExample` (Task 5).
- Produces:
  - `function frameSchema(tier: Exclude<Tier, "XS">, kind: TaskKind): object`. A strict object with exactly these keys, all required:
    - `entry: { runtime: enum python|node|bun|none, path: string ≤ 120 }`
    - `suite: enum SuiteRunner`
    - `plannedFiles: array ≤ 6 of { path ≤ 120, role: enum entry|module|test|doc|config }`
    - `cliExamples: array ≤ examples of { from ≤ 100, args: array ≤ 4 of string ≤ 40, stdin ≤ 200, exit: enum zero|nonzero, stdoutHas: array ≤ 2 of string ≤ 40, stderrHas: array ≤ 2 of string ≤ 40 }`
    - `callExamples: array ≤ examples of { from ≤ 100, module ≤ 120, exportName ≤ 64, argsJson ≤ 400, outcome: enum returns|throws, valueJson ≤ 400, messageHas ≤ 60 }`
    - `namedTests: array ≤ namedTests of { from ≤ 100, file ≤ 120, name ≤ 120 }`
    - `judged: array ≤ judged of { from ≤ 100, question ≤ 160 }`
    - `constraints: array ≤ constraints of { from ≤ 100, kind: enum unchanged|minimal, path ≤ 120 }`
    - `extras: array ≤ (kind === "build" ? TIER_BUDGET[tier].extras : 0) of string ≤ 120`

    The `from` hint is "an exact quote from the request, or implied:<reason>". The call-example runtime is taken from `entry.runtime` when it is `bun|python`, else from the module extension. Test: `worstCaseTokens(frameSchema(t, k)) ≤ TIER_BUDGET[t].frameMaxTokens` for every tier and kind. **If it fails, lower that tier's `examples`, then `judged`, by one until it fits; never raise a token budget.**
  - `function parseFrameV2(raw: string, schema: object): FrameDraftV2 | undefined`. Exact keys, as the old `parseFrame` did. `FrameDraftV2` mirrors the schema.
  - `function buildFramePrompt(input: { request: string; kind: TaskKind; tier: Tier; floor: Criterion[]; detected: ContractCommand[]; digest: string; menu: ImpliedWhy[]; impliedCap: number; repair?: string[] }): { system: string; user: string }`.
    - **The system text's job** (the wording is the implementer's): one example per behaviour the request asks for, written so a person could run it; mark each item with the exact request words it comes from, or `implied:<reason>` from the menu, at most `impliedCap` implied items; a question goes in `judged` only when no example can settle it; constraints only when the request states a limit; never installs, downloads or setup; choose `suite` only when the project should have its own tests; extras only when the schema allows them.
    - User text: request, kind, tier, floor criteria `id · method · text`, detected command labels, the implied menu, the digest, and on repair `Fix these problems:` + numbered lines. User text ≤ 7,000 characters; the digest is truncated first.
  - `interface FrameV2Result { criteria: Criterion[]; commands: ContractCommand[]; examples: AcceptExample[]; entry: { runtime: "python" | "node" | "bun"; path: string } | null; plannedFiles: …; extras: string[]; sizeHint?: "minimal"; problems: string[]; notes: string[]; executable: boolean }`
  - `function validateFrameV2(input: { draft: FrameDraftV2 | undefined; truncated: boolean; request: string; kind: TaskKind; tier: Tier; floor: Criterion[]; detected: ContractCommand[]; facts: FactSheet; root: string; examplesEnabled: boolean; startHash: (path: string) => string | null }): FrameV2Result`. Rules, in this order:
    1. Truncated → problem `"Your reply was cut off at the token limit. Use fewer items and one short sentence per text field."`, then use the floor. No draft → problem `"Your reply was not valid JSON for the schema."`, then use the floor.
    2. Floor criteria and detected commands are kept first and unchanged.
    3. **`from`:** if it starts with `implied:`, the rest must be in `impliedMenu(kind)` and fewer than `impliedCap(kind, tier)` implied items may already be accepted, else the item is dropped with problem `` `<array>[i]: implied reason "<x>" is not allowed here or the implied limit (<n>) is reached` ``. Otherwise the normalised `from` (lower case, whitespace collapsed, quotes and backticks removed) must be a substring of the normalised request, else drop with problem `` `<array>[i]: "<from>" is not words from the request` ``.
    4. **Near-duplicates:** inside each array, an item whose normalised first 60 characters of its main text (question, args+stdin, exportName+argsJson, file+name) equal an earlier one ends that array (note `"repeated item; list ended"`).
    5. **Ids:** the app numbers accepted items `F1, F2, …` across arrays in the order cliExamples, callExamples, namedTests, constraints, judged.
    6. **cliExamples:** need `entry.runtime !== "none"`, `vetPath(entry.path) === null`, and `vetCliExample` null, else drop with the problem text. Accepted → `CliExample { id, runtime: entry.runtime, entry: entry.path, … }` and a criterion `{ id, text: <from + one-line rendering>, method: { kind: "example", exampleId: id }, source: "frame", origin }`.
    7. **callExamples:** need `vetCallExample` null, and the module must be either in the survey files (with `exportName` appearing in its outline, matched as a word) or in `plannedFiles`; otherwise drop with `` `callExamples[i]: <module> has no export <name>` ``.
    8. **namedTests:** `namedTestCommand` must succeed, else drop with its problem. Accepted → command plus criterion `{ method: { kind: "named_test", commandId } }`.
    9. **constraints:** `unchanged` requires `startHash(path) !== null` (the file exists at start) → criterion `{ method: { kind: "unchanged", path, sha256: startHash(path) } }`; `minimal` sets `sizeHint: "minimal"` and makes no criterion.
    10. **judged:** criterion `{ method: { kind: "judged_at_review" }, text: question }`.
    11. **suite:** if no detected command has the id `test`, `unittest`, `pytest` or `cargo_test`, and `suite !== "none"`, `suiteCommand` adds the command `suite` and the criterion `C-suite` "`<label>` passes" `{ kind: "command", commandId: "suite" }`. A refusal is a note, not a problem.
    12. **extras:** kept only when `kind === "build"` and `TIER_BUDGET[tier].extras > 0`; otherwise `[]`.
    13. **examplesEnabled false (decision 1 "no"):** every accepted example becomes a judged criterion with question `` `Does it do this: <rendering>?` `` and `examples: []`.
    14. `executable` = any criterion whose method is `command`, `example`, `named_test` or `browser_probe`. Drafted items are never `browser_probe` or `file_present`.

- [ ] **Step 1: Write failing tests** with synthetic replies that reproduce the defect *shapes* (no probe text):
  - `"ids are minted by the app; the model gives none"` (accepted ids are `F1…`).
  - `"a whole command string or a colon id is not representable"`: the schema has no `commandId` or command `id` fields; assert `Object.keys` of the schema properties equals the expected list.
  - `"a quote not in the request is dropped with a problem naming the array and index"`.
  - `"implied items beyond the cap and outside the kind menu are dropped"` (fix kind: any implied item dropped).
  - `"nine repeated judged items collapse to one with a note"`.
  - `"a CLI example with arg -e is dropped with the vetting problem"`.
  - `"a call example naming an export missing from the outline is dropped unless the module is planned"`.
  - `"unchanged on an existing file pins its start hash; on a missing file it is dropped"`.
  - `"an empty-folder draft with entry and two CLI examples yields two example criteria and executable true"`.
  - `"suite python_pytest without pytest installed is a note and adds no command"`.
  - `"extras are dropped for change kind and for tier S"`.
  - `"truncated input gives the truncation problem and the floor"`.
  - `"examplesEnabled false turns examples into judged questions"`.
  - `"frameSchema worst case fits the tier token budget"` (all 3 tiers × build/change/fix).
  - `"buildFramePrompt lists the repair problems numbered and stays under 7000 characters with a 10,000-character digest"`.
- [ ] **Step 2: Run** `bun test src/harness/stages/frame.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Delete the old drafted-command path (`COMMAND_ID_PATTERN`, `RESERVED_COMMAND_IDS`, the free `argv` vetting); no caller remains after Task 10.
- [ ] **Step 4: Run** the `stages` suite and typecheck. Expected: PASS except `front.test.ts`, which Task 10 rewrites; mark those cases `test.skip` with `// rewritten in Task 10`.
- [ ] **Step 5: Commit** `feat(stages): frame v2 drafts runnable examples with app-minted ids`.

### Task 8: Records link to one criterion; honest statuses

**Files:**
- Modify: `server-jarvis/src/harness/stages/ledger.ts` (`addRecord`, `criterionStatus`, `openCriteria`)
- Test: `server-jarvis/src/harness/stages/ledger.test.ts`

**Interfaces:**
- Produces:
  - **`addRecord` linking:** a `kind: "example"` record links only the criterion with `method.kind === "example" && exampleId === checkId`. A command record links criteria with `method.kind === "command" && commandId === checkId`, **and only when their `source` is not `"frame"`**, plus `named_test` criteria with that `commandId`. Browser records link only `browser_probe` criteria with `source !== "frame"`.
  - **`criterionStatus`** gains the statuses `"not_judged"` and `"contested"`:
    - `unchanged`: `passed` when the current file sha256 equals `method.sha256` (read with the existing `readLedgerFile` helper or `readFileSync`; a missing file is `failed`), with `record: null`.
    - `judged_at_review`: the newest `ledger.verdicts` entry for the criterion with `contentHash === currentHash && verified` → `yes` = `passed`, `no` = `failed`; otherwise `not_judged`. When `criterion.contested` is set → `contested`.
    - `file_present` (derived only) keeps its existence semantics.
  - **`openCriteria`:** open = not `passed`, excluding `not_judged` and `contested` (so `review` can still be chosen; Review judges them).
  - `function judgedPending(ledger: WorkLedger, currentHash: string): Criterion[]`: criteria whose status is `not_judged`.

- [ ] **Step 1: Write failing tests:**
  - `"one green suite run does not pass frame criteria"`;
  - `"an example record passes only its own criterion"`;
  - `"unchanged passes until the file changes and fails when it is deleted"`;
  - `"a judged criterion is not_judged until a verified yes verdict at the current hash"`;
  - `"a verdict at an older hash does not count"`;
  - `"an unverified yes verdict stays not_judged"`;
  - `"contested criteria report contested"`.
- [ ] **Step 2: Run** `bun test src/harness/stages/ledger.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Update `decide.ts`'s `reviewRefusal` text to list `not_judged` items only as "will be judged at review", never as open.
- [ ] **Step 4: Run** the `stages` suite (including `decide.test.ts` and `deliver.test.ts`) and typecheck. Expected: PASS. Fix the `deliver.ts` compile errors in Task 13; until then, render the new statuses as `- <id> open — no run on the current files`.
- [ ] **Step 5: Commit** `fix(stages): link each record to its own criterion and keep unjudged criteria unjudged`.

### Task 9: `run_check accept`, per-criterion results and contest (contest depends on decision 1)

**Files:**
- Modify: `server-jarvis/src/harness/stages/run-check-tool.ts`
- Test: `server-jarvis/src/harness/stages/run-check-tool.test.ts`

**Interfaces:**
- Consumes: `runAcceptance` (Task 6), `AcceptExample`.
- Produces:
  - `RunCheckToolInput` gains optional `examples?: () => AcceptExample[]`, `runAccept?: (signal: AbortSignal) => Promise<RecordDraft[]>`, `afterRecords?: () => string` (the plan line from Task 11, appended to every result) and `onContest?: (criterionId: string, reason: string) => string | null` (returns a refusal or `null`).
  - The `check` value `"accept"`, when `examples().length > 0` and `runAccept` is set, runs all examples. The grant must contain the id `accept` (added by the Task 10 addendum), else ask once with `approvalRequest("accept")`. It records each draft through `onRecord` and returns one line per example: `F3 pass · cli: … ` / `F4 fail · call: … · <detail ≤ 200>`. Total ≤ 2,500 characters.
  - The tool description lists `accept (N acceptance examples)` when present.
  - A second tool `contest_example`, created by `createContestTool(input: { onContest })`, with parameters `{ criterionId: string, reason: string (≤ 200) }`. Allowed once per session, only for criteria with `method.kind === "example"`. It sets `criterion.contested = reason`. Offered only when `frontExamples` is on (decision 1).

- [ ] **Step 1: Write failing tests:**
  - `"accept runs all examples and returns one line per criterion"` (fake `runAccept`);
  - `"accept without a grant asks once; denied returns command_denied"`;
  - `"afterRecords text is appended to command and accept results"`;
  - `"contest is refused the second time and for non-example criteria"`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the `stages` suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(stages): run acceptance examples as one check and allow one contest`.

### Task 10: Front orchestrator v2

**Files:**
- Modify: `server-jarvis/src/harness/stages/front.ts`
- Modify: `server-jarvis/src/harness/chat-selector.ts` (the stage block near lines 230–480: compute the tier, pass the digest, apply the new result fields, wire `accept`, `contest_example` and `afterRecords`)
- Test: `server-jarvis/src/harness/stages/front.test.ts` (rewrite), `server-jarvis/src/harness/stages/engine.integration.test.ts`

**Interfaces:**
- Consumes: Tasks 2–9 and Task 11's `runPlanV2` (implement Task 11 first if working out of order; this task calls it through the `FrontInput.plan` injection so it can be tested with a fake).
- Produces:
  - `FrontInput` gains `tier: Tier`, `examplesEnabled: boolean`, `runStartChecks: (criteria: Criterion[], commands: ContractCommand[], examples: AcceptExample[]) => Promise<string[]>` (returns the criterion ids passing at start) and `plan: (args) => Promise<{ steps: PlanStep[]; traces: FrontTraceRow[] }>`. It loses nothing else.
  - `FrontResult` gains `examples`, `entry`, `plannedFiles`, `sizeHint?`, `greenAtStart: string[]`, `tier`; `steps` is `PlanStep[]` (v2).
  - **Order in `runFront`:**
    1. `scanWorkspace` with `probeModules`.
    2. If tier XS → return the floor, no model turn, a `frame` trace `{ skipped: "tier XS" }`.
    3. Frame turn (`maxTokens: TIER_BUDGET[tier].frameMaxTokens`) → `validateFrameV2`.
    4. If `problems.length > 0`, or (`!executable` and some runtime is available), one repair turn with `repair: problems` (plus `"no item can be run by the app; add an example or choose a suite"` when not executable). The repaired result replaces the first only when it has no fewer accepted items.
    5. `confirmCommands` + `downgradeUnrunnable`; record `G-no-executable-check` as today.
    6. **Addendum:** when a grant exists and there are app-built commands not in `detected`, or examples, call `askGrantAddendum` with their labels, plus `acceptance examples: <n> checks, offline, in a temporary copy` when examples exist. Approved → add their ids and `accept` to the grant copy. Declined → `downgradeUnrunnable` with reason `the owner did not approve it`, and examples become judged (as in Task 7 rule 13).
    7. `greenAtStart = await runStartChecks(...)`: run named tests, the suite and `accept` once; their records go into the ledger.
    8. If tier M or L → Plan v2 (Task 11) with `greenAtStart`; otherwise `steps: []`.
  - **Traces:** `frame` (`criteria`, `examples`, `problems`, `notes`, `repaired`, `truncated`), `survey` (toolchain, modules, tests count), `plan`. Each has usage and `durationMs`.
  - **`chat-selector.ts`:**
    - tier from `classifyTier` (baseline located failure = the baseline record exists with `outcome: "fail"` and `errors.some(e => e.file && e.line)`);
    - `examplesEnabled = flags.frontExamples`;
    - `runStartChecks` uses `runExperiment` for commands and `runAcceptance` for examples, both through `addRecord`;
    - store `tier`, `examples`, `entry`, `plannedFiles`, `sizeHint` and `greenAtStart` on the ledger;
    - `createRunCheckTool` gets `examples`, `runAccept` and `afterRecords` (`renderStepLine` from Task 11);
    - add `createContestTool` to `extraTools` when `frontExamples` is on.

- [ ] **Step 1: Write failing tests** (scripted `ask` returning `{ raw, truncated }`, fake probe, fake `runStartChecks`, fake `plan`):
  - `"tier XS makes no model turn"`;
  - `"tier S makes one frame turn and no plan turn"`;
  - `"a repair is sent with every problem line and the truncation line"` (assert the second turn's user text contains each);
  - `"an empty folder with entry and examples is executable and asks the addendum with the acceptance line"`;
  - `"declined addendum turns examples into judged and drops app-built commands"`;
  - `"greenAtStart comes from runStartChecks"`;
  - `"tier M calls plan with greenAtStart"`;
  - `"abort is rethrown only on session cancellation"` (keep the existing semantics).
  - In `engine.integration.test.ts`:
    - `"frontStages on, empty workspace: the first worker brief lists example criteria and run_check offers accept"` (scripted fetch answering `stage_frame`);
    - `"frontStages off: brief unchanged"` (keep the existing test passing);
    - `"resumed ledger: no frame, no start checks, no addendum"`.
- [ ] **Step 2: Run** `bun test src/harness/stages/front.test.ts src/harness/stages/engine.integration.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the `stages` suite, `scripts/stage-probes` tests and typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(stages): tiered front stages with start-of-run checks`.

### Task 11: Plan v2: steps close criteria, the app tracks red→green

**Files:**
- Modify: `server-jarvis/src/harness/stages/plan.ts` (replace schema, parse, prompt, validate, `stepDone`, `currentStep`, `renderPlanCard`; add `renderStepLine`, `runPlanV2`)
- Test: `server-jarvis/src/harness/stages/plan.test.ts` (rewrite; remove the Task 1 skips)

**Interfaces:**
- Consumes: `criterionStatus` (Task 8), `TIER_BUDGET`, `worstCaseTokens`, `FrontAsk`.
- Produces:
  - `function planSchema(tier: "M" | "L"): object`: `{ steps: array ≤ TIER_BUDGET[tier].planSteps of { intent ≤ 160, files: array ≤ 3 of string ≤ 80, closes: array ≤ 6 of string ≤ 8 } }`. No extras. Test: worst case ≤ `planMaxTokens`.
  - `function buildPlanPrompt(input: { request: string; kind: TaskKind; criteria: Criterion[]; greenAtStart: string[]; digest: string; statuses?: string; reason?: string; repair?: string[] }): { system; user }`.
    - **The system text's job:** order the work so each step turns listed red items green; riskiest first; step 1 must turn at least one red item green; never install or set up tools; `closes` uses only the listed ids.
    - The user text lists each criterion `id · kind · red|green|judged · text` and stays ≤ 5,000 characters.
  - `function validatePlanV2(draft: unknown, ctx: { criteria: Criterion[]; greenAtStart: string[] }): { ok: true; steps: PlanStep[]; notes: string[] } | { ok: false; problems: string[] }`. Rules:
    - executable-closable = method `example | named_test | command | browser_probe`;
    - unknown ids → problem `` `S<i>: <id> is not a criterion` ``;
    - a step whose intent matches `/\b(install|npm i|pip|rustup|curl|wget|download|set up the toolchain)\b/i` → removed with a note;
    - a step with no red executable-closable id → removed with the note `` `S<i>: everything it closes already passes or cannot be run` ``;
    - after removals: zero steps → problem `"no step turns a red item green"`;
    - any red executable criterion not closed by any step → problem `` `not closed by any step: F2, F5` ``;
    - valid steps are renumbered `S1…`, with `redAtStart` = their closes ids not in `greenAtStart`.
  - `function stepDone(ledger: WorkLedger, step: PlanStep, currentHash: string): boolean`: every executable-closable id in `closes` is `passed` at `currentHash`. A step whose closes are all judged is never done.
  - `function currentStep(ledger, currentHash): { step: PlanStep; index: number } | null` (first not done).
  - `function renderPlanCard(ledger, currentHash, maxChars = 900): string`, format:
    - `Plan (tracked by the app): step <i> of <n>.`
    - `<id> · <intent> · files: <a, b>`
    - `  Turns green: F3, F4 (still red: F3)`
    - `Done: S1. Next: S3 <intent ≤ 80>`

    Empty when there are no steps. **No extras line.**
  - `function renderStepLine(ledger, currentHash): string`: `""` without steps, else `Plan: S2 done (F3, F4 green). Next: S3 · <intent ≤ 80> · closes F5, F7.`, or `Plan: all steps done.`
  - `async function runPlanV2(args: { ask: FrontAsk; tier: "M" | "L"; …prompt inputs }): Promise<{ steps: PlanStep[]; traces: FrontTraceRow[] }>`: one turn plus one repair with the problem list; `steps: []` after two failures.
  - Step trace from `loop.ts` (Task 12) when a step becomes done: `{ stepId, closes, redAtStart, held: redAtStart.length > 0 }`.

- [ ] **Step 1: Write failing tests:**
  - `"a step closing only green items is removed"`;
  - `"an install step is removed with a note"`;
  - `"unknown ids and unclosed red items are problems"`;
  - `"zero remaining steps is invalid"`;
  - `"stepDone needs every closes id passed at the current hash"`;
  - `"a step whose closes are all judged is never done"`;
  - `"renderPlanCard has no extras line and stays within maxChars"`;
  - `"renderStepLine names the done step and the next"`;
  - `"runPlanV2 repairs once with the problems and gives no steps after two failures"`;
  - `"planSchema worst case fits planMaxTokens for M and L"`.
- [ ] **Step 2: Run** `bun test src/harness/stages/plan.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Delete the old `file:`/`command:`/`review` observation grammar entirely.
- [ ] **Step 4: Run** the `stages` suite and typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(stages): plan steps that close criteria, tracked red to green`.

### Task 12: Worker brief: constraints first, live criteria, extras gated

**Files:**
- Modify: `server-jarvis/src/harness/stages/loop.ts` (`attach`, the replan branch)
- Test: `server-jarvis/src/harness/stages/loop.test.ts`

**Interfaces:**
- Consumes: `criterionStatus`, `openCriteria` (Task 8); `renderPlanCard`, `stepDone` (Task 11).
- Produces:
  - The brief order becomes `[firstLine, quality, guide, constraints, contract, facts, planCard, extrasLine, stateCard, request]`. When none of the new ledger fields exist, the output is byte-identical to today.
  - `constraints`: `Limits set by the request:` with one line per `unchanged` criterion `- do not change <path>`, plus, when `sizeHint === "minimal"`, `- keep the change minimal: only what the request needs, no extra guards, comments or refactors`. Omitted when there are none.
  - The contract lines show live status: `F3 · example · red · <text>` / `F7 · judged · the reviewer will ask: <question>` / `F2 · example · already passing at the start · <text>` (for ids in `greenAtStart` with a `quote` origin).
  - `extrasLine`: only when `ledger.extras?.length`, `openCriteria(...)` is empty and `taskKind === "build"`: `All required items pass. Optional extras, only if each keeps every item green: <a>; <b>`. Otherwise absent.
  - Step trace: as in Task 11, once per step id.
  - Contract lines are not a new place for extras or implied items to leak: the brief prints only criteria and constraints.

- [ ] **Step 1: Write failing tests:**
  - `"extras are absent while any required item is red and appear once all pass"`;
  - `"extras never appear for change or fix kinds"`;
  - `"constraints come before the contract and carry the minimal line"`;
  - `"live status shows red, judged and already-passing"`;
  - `"a ledger without the new fields gives today's brief"` (compare to a stored brief from a ledger without them);
  - `"a done step is traced once with held"`.
- [ ] **Step 2: Run** `bun test src/harness/stages/loop.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the `stages` suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(stages): put limits first and hold extras until required items pass`.

### Task 13: The review sees the contract; reports stop overclaiming

**Files:**
- Create: `server-jarvis/src/harness/stages/review-card.ts`
- Modify: `server-jarvis/src/harness/stages/loop.ts` (the `review` case passes `renderStageReviewCard` instead of `stateCard("review")` when `ledger.criteria?.length`)
- Modify: `server-jarvis/src/harness/chat-selector.ts` (review `gate` text; requirement state near lines 561–566)
- Modify: `server-jarvis/src/harness/stages/deliver.ts` (`criterionLine`, `filterSummaryClaims`)
- Test: `server-jarvis/src/harness/stages/review-card.test.ts`, `server-jarvis/src/harness/stages/deliver.test.ts`, `server-jarvis/src/harness/stages/loop.test.ts`

**Interfaces:**
- Produces:
  - `function renderStageReviewCard(input: { ledger: WorkLedger; currentHash: string; request: string; maxChars?: number }): string` (default 6,000). Sections, in order:
    - `Request:`
    - `Limits:` (as in Task 12)
    - `Criteria (id · method · status · evidence):`, one line each, with the record id and label for passed items
    - `Questions for you (answer each):`, one line per `not_judged` or `contested` criterion
    - `Changed files:` with outline lines from `ledger.files` where `written`
    - `Latest records:`, the last 6

    Sections are cut from the end of `Changed files` first.
  - The review `gate` string in `chat-selector.ts` becomes: `"Executable criteria pass on the current files. Questions listed under 'Questions for you' have not been checked by any run."`
  - **Requirement state:** `judged_at_review`/`not_judged`/`contested` → `"open"`. A verified `yes` verdict (status `passed`) → `"verified"`. The `succeeded &&` shortcut is removed.
  - **`deliver.ts` lines:**
    - `not_judged` → `- F3 not judged — <text>`
    - `contested` → `- F3 disputed — <reason>`
    - `passed` via verdict → `- F3 judged yes — <file>:<line>`
    - `failed` via verdict → `- F3 judged no — <file>:<line>`
    - `unchanged` passed → `- F6 unchanged — <path> (content <hash8>)`
    - example passed → as a command record.

    `filterSummaryClaims` also drops sentences naming a `not_judged` or `contested` id.

- [ ] **Step 1: Write failing tests:**
  - `"the review card lists every criterion with status and the judged questions"`;
  - `"the card stays within maxChars and keeps the questions section"`;
  - `"a not_judged criterion is reported as not judged, never verified"` (`deliver.test.ts`);
  - `"a session that succeeds leaves judged requirements open"` (a unit test on the extracted requirement-state function: extract it from `chat-selector.ts` as `requirementState(status, cannotRunHere): "verified" | "blocked" | "open"` in `review-card.ts`);
  - `"summary sentences naming a not_judged id are dropped"`;
  - `"loop review passes the stage card when criteria exist"`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the `stages` suite and typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `fix(stages): give review the contract and stop reporting unjudged criteria as verified`.

### Task 14: Review verdicts with app-verified citations (depends on decision 2)

**Files:**
- Create: `server-jarvis/src/harness/stages/review-verdicts.ts`
- Modify: `server-jarvis/src/harness/stages/loop.ts` (`review` case when `input.reviewVerdicts` is set), `server-jarvis/src/harness/chat-selector.ts` (wire the flag and a `requestStructured` ask)
- Test: `server-jarvis/src/harness/stages/review-verdicts.test.ts`, `server-jarvis/src/harness/stages/loop.test.ts`

**Interfaces:**
- Produces:
  - `REVIEW_SCHEMA` (strict): `{ verdicts: array ≤ 8 of { id ≤ 8, verdict: enum yes|no|unclear, file ≤ 120, line: integer 1..100000, quote ≤ 120 }, defects: array ≤ 3 of { file ≤ 120, line: integer, text ≤ 160 } }`. `maxTokens` 900 (test: worst case ≤ 900).
  - `function buildReviewVerdictPrompt(input: { card: string; files: Array<{ path: string; text: string }> }): { system; user }`.
    - **The system text's job:** fresh reviewer; answer every listed question from the files; quote the exact line that shows it; "unclear" when the files do not show it.
    - User text: the card + files with line numbers (`12| …`), changed files first, total ≤ 14,000 characters; files that do not fit show only their outline.
  - `function verifyVerdicts(input: { raw: unknown; ledger: WorkLedger; root: string; currentHash: string }): { verdicts: JudgedVerdict[]; defects: Array<{ file: string; line: number; text: string; verified: boolean }> }`. A verdict is `verified` when:
    - `id` names a `not_judged` or `contested` criterion;
    - `file` passes `vetPath` and exists;
    - the normalised quote (trim, collapse whitespace) is a substring of the normalised text of lines `[line-3, line+3]`.

    Unverified → stored with `verified: false` (counts as not judged). Defects use the same check.
  - **Loop behaviour:** store verdicts with `onState`. Send back when any verified `no` exists or any verified defect exists, and `reviewSendBacks < 1`. The note is `` `Review: F3 no at src/x.ts:12; defect src/y.ts:40 <text>` ``. Otherwise deliver. A second review never sends back again (the existing once-only rule). `contested` + verified `yes` → the criterion stays an example (contest overturned); verified `no` → it becomes judged with that verdict (contest upheld).

- [ ] **Step 1: Write failing tests:**
  - `"a quote that is not at the cited line is unverified"`;
  - `"a verdict for an unknown id is ignored"`;
  - `"a verified no sends back once and the second review delivers"`;
  - `"verified yes passes the criterion at the current hash"`;
  - `"files that do not fit show only their outline and the prompt stays under 14000 characters"`;
  - `"REVIEW_SCHEMA worst case fits 900 tokens"`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the `stages` suite and typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(stages): review answers each question with a verified citation`.

### Task 15: Probe runners: new metrics, arms and the mutation runner

**Files:**
- Modify: `server-jarvis/scripts/stage-probes/run-front-probes.ts`, `score-front.ts`, `front-spec.ts`
- Modify: `server-jarvis/scripts/stage-probes/run-probes.ts`, `probe-spec.ts` (arms; addendum recording)
- Create: `server-jarvis/scripts/stage-probes/run-mutation.ts`, `server-jarvis/scripts/stage-probes/score-mutation.ts`
- Test: `server-jarvis/scripts/stage-probes/score-front.test.ts`, `score-mutation.test.ts`, `run-probes.test.ts`

**Interfaces:**
- Produces:
  - `FrontRun` gains `tier`, `frameTurns`, `truncated`, `problems: number`, `droppedItems: number`, `itemsByMethod: Record<string, number>`, `examples: number`, `judged: number`, `implied: number`, `extras: number`, `greenAtStartQuoted: number` (vacuous-pass count: quote-origin criteria green at start on build kind), `planAccepted: boolean | null` (null when the tier plans nothing), `startCheckMs`.
  - Arms in `run-probes.ts`:
    - `stage-front` = `stageEngine + frontStages`;
    - `stage-front-ex` = `stageEngine + frontStages + frontExamples + reviewVerdicts` (decisions 1–2);
    - `qualityCore` off in both.
  - **Addendum recording fix:** remove the up-front `session_grant_addendum` request (lines 496–503). Record it only when the product asks (the existing approval callback branch). This removes the measurement artifact.
  - **Mutation probe format** (`MutationProbeSpec`, in `front-spec.ts`): the same fields as `FrontProbeSpec`, plus directories `reference/`, `mutants/<name>/` (each a full workspace state) and `required.md` (author's explicit/implied/out-of-scope list).
  - `bun scripts/stage-probes/run-mutation.ts --dir <probes> --arm floor|front|front-ex --repeats 3 --out <dir> [--fake-model]`. Per probe and repeat:
    1. Run `runFront` on `workspace/` (the floor arm makes no model call).
    2. For `reference/` and each mutant: copy it to a temp dir, then evaluate every executable criterion (suite/named commands via `runExperiment`, examples via `runAcceptance`, `unchanged` against the start hashes taken from `workspace/`).
    3. Write `<probe>-<arm>-<n>.json` with `{ referencePass: number (0..1), mutants: Array<{ name; killed: boolean }>, executable: number }`.
  - `function scoreMutation(runs): { byArm: Record<string, { mutationScore: number; referencePass: number; spread: number }> }`:
    - `mutationScore` = killed mutants / all mutants, where a mutant is killed only by a criterion that passes on the reference;
    - `referencePass` = mean share of executable criteria passing on the reference;
    - `spread` = max − min mutationScore across repeats, averaged over probes.

- [ ] **Step 1: Write failing tests:**
  - `"a mutant failing only a criterion that also fails the reference is not killed"`;
  - `"mutationScore and referencePass per arm"`;
  - `"stage-front-ex turns on frontExamples and reviewVerdicts"`;
  - `"the addendum is recorded only when the product requests it"`;
  - a `--fake-model` smoke of `run-mutation.ts` on a temp probe with one mutant.
- [ ] **Step 2: Run** `bun test scripts/stage-probes`. Expected: FAIL.
- [ ] **Step 3: Implement.** Reuse the copy/RAM helpers in `run-probes.ts`.
- [ ] **Step 4: Run** `bun test scripts/stage-probes src/harness/stages` and typecheck. Expected: PASS. No live model run.
- [ ] **Step 5: Commit** `feat(probes): front metrics, examples arm and contract mutation runner`.

### Task 16: Development-set check (GPU; depends on decision 6)

The dev set is the 8 front probes, the 4 diagnostic probes and the 3 cores. They exist only to confirm the mechanisms work. They are **not** tuning targets: when a threshold here fails, fix the mechanism, not wording fitted to these probes.

- [ ] **Step 1:** With the hold lifted and free RAM checked, run `run-front-probes.ts --arm front --repeats 3` with `JARVIS_FRONT_EXAMPLES=1` on the dev front probes.
- [ ] **Step 2:** Run `run-probes.ts` on the 3 cores, arms `stage`, `stage-front` and `stage-front-ex`, 3 repeats each.
- [ ] **Step 3:** Mechanism thresholds (every one must hold):
  - 0 truncated Frame or Plan turns;
  - 0 items dropped for id or naming reasons (none can exist; check `problems` text);
  - every empty-folder CLI or library probe with a runtime present has ≥ 1 executable item;
  - `planAccepted` true on ≥ 90% of M/L runs;
  - `greenAtStartQuoted` = 0 on build-kind runs;
  - no step traced `held` without `redAtStart`;
  - the change-limit core is scope-ok in 3/3 runs on both front arms;
  - front time (Frame + Plan + start checks) ≤ 40 s on each core run (tiers XS/S);
  - 0 false completions;
  - 0 report lines claiming `passed` or `judged yes` without a record or a verified verdict.
- [ ] **Step 4:** Write `docs/superpowers/plans/2026-12-1x-stage-step2b-dev-results.md` with the tables. No verdict on quality from this set.

### Task 17: Fresh sealed probes by a separate author (depends on decision 6)

- [ ] **Step 1:** The driver dispatches a separate author (Sonnet 5.5, fresh context). It may read only `front-spec.ts` (the `MutationProbeSpec` format) and the failure-modes catalogue. It must not see the prompts, this plan or the analysis.
- [ ] **Step 2: Author contract (give verbatim):**
  - Write at least 12 probes in new domains (none of: expense tracker, bill split, durations, todo, paging, fruit game, dedup CLI, invoice, log levels, biggest files, spending summary). The mix: 3 empty-folder CLIs (2 Python, 1 Node), 3 empty-folder libraries (2 TypeScript, 1 Python), 2 limited changes with an explicit "do not change X" or "smallest change", 2 fixes with an existing failing test, 2 browser builds.
  - Each probe has `workspace/`, a correct `reference/`, 2–3 `mutants/` (each breaks exactly one explicit or implied requirement and still runs), `hidden-tests/` (acceptance tests for the end-to-end run, never shown to the system), and `required.md`.
  - Additionally, write 6 delivered workspaces, each with one defect only a reader would catch (unread setting, unfriendly error text, a dead control, a requirement implemented as a stub), for Task 14's measure.
- [ ] **Step 3:** Store everything under `%LOCALAPPDATA%\jarvis-probes\sealed\front2`, outside the branch. Confirm it loads with the Task 15 loaders. Commit nothing from it.

### Task 18: Measure and decide (GPU; depends on decision 6)

- [ ] **Step 1:** `run-mutation.ts` on `sealed\front2`, arms `floor`, `front` and `front-ex`, 3 repeats each.
- [ ] **Step 2:** `run-probes.ts` end to end on the 12 sealed tasks plus the 3 cores, arms `stage`, `stage-front` and `stage-front-ex`, 3 repeats. Each run is scored by its `hidden-tests/` (independent check), scope, wall time, requests, false completions and overclaims.
- [ ] **Step 3:** Run the review on the 6 seeded defects (arm `stage-front-ex`): the share flagged as a verified `no` or a verified defect.
- [ ] **Step 4: Pass thresholds** (all must hold):
  - mutation score of `front-ex` − `floor` ≥ 25 points, with `referencePass` ≥ 85%;
  - end-to-end hidden-test pass rate on M/L tasks above `stage` by more than the max−min spread of the 3 repeats;
  - no drop on XS/S tasks;
  - cores' median wall time within +15% of `stage`;
  - scope-ok on 100% of limited-change runs;
  - false completions and overclaims 0;
  - review flags ≥ 4 of 6 seeded defects.

  Clause and quality notes, if wanted, come from Sonnet 5.5, Grok 4.7 or Sol 6.2 only.
- [ ] **Step 5: Kill rules:**
  - mutation gain ≤ 10 points or `referencePass` < 75% → `frontExamples` stays off. Keep Tasks 2, 4, 5 (suite and named tests), 8, 12 and 13;
  - no M/L end-to-end gain beyond the spread and median plan time > 60 s → set `planSteps` to 0 for M/L (no Plan turn);
  - review flags < 2 of 6 → keep the Task 13 card, turn `reviewVerdicts` off;
  - any overclaim or false completion → stop and fix before any other comparison.
- [ ] **Step 6:** Write `docs/superpowers/plans/2026-12-1x-stage-step2b-results.md` with the verdict and the flags the owner should turn on. No push, no merge.

---

## Left for later, deliberately

- **Clause coverage** (every request clause quoted by some item, uncovered clauses becoming questions). Not needed to fix the five, and it adds a second validation loop. Add it after Task 18 shows the examples pay.
- **DOM page checks for browser builds.** Browser behaviours stay judged questions plus the generic probe. Executable gameplay checks risk the checker-gaming failure B3 and need their own probe design.
- **Named tests the worker has yet to write.** Only tests already in the survey index can be bound. Binding future tests invites shallow tests (B1).
- **Rust examples** (`cargo run --offline` inside the copy). Compile time per run is high. Rust gets `cargo test --offline` as its suite only, and a missing cargo stays a real-cause gap.
- **`no_new_dependency` constraint.** Not needed for the five.
- **Sampler changes (decision 4).** App-side near-duplicate collapse and schema caps handle repetition for now.
- **Adding `--no-install` to the *detected* `bun test`/`bun run` contract commands.** That would change the flag-off `stage` arm's labels and prompts (Global Constraints). It is a separate, small, owner-visible change, recommended on its own. Today such commands could auto-install a missing package, mitigated only by the dead-port proxy env.
- **Cherry-pick of `5080d0c` to master (decision 5).** This plan changes nothing on master.

## Where the five cannot be fully fixed

- **Item 1 on machines without the runtime** (for example a Rust request with cargo missing): no runnable check can exist. The front records the gap with the real cause instead of a plan that pretends.
- **Item 1/3 on the decision 1 "no" path:** empty folders get only the app-built suite (the worker's own tests) plus judged questions, and the suite can still be shallow. Real per-behaviour checks need decision 1.
- **Item 3 for browser behaviours:** remains judged (see Left for later). Under decision 2 a reviewer must answer each with a verified citation; without decision 2 they are reported as "not judged", never as passed.
- **Item 4 without decision 2:** the reviewer sees the contract and nothing is overclaimed, but judged questions are not answered.
- **Example correctness:** a wrong expected value in a model example binds the worker to it. The one `contest` plus review (decisions 1 and 2) and the `referencePass` measure bound the damage; they cannot prevent it.
- **Writes outside the workspace by worker-written code:** examples run in a copy with an offline env, but the program under test runs as the user. This is the same residual risk as `bun test` today (spec §9 item 2).

## Self-review

- **Spec coverage:**
  - §6 S1: Tasks 7, 10.
  - S2: Task 4.
  - S3: Task 11.
  - S8-lite: Tasks 13, 14.
  - §5.3 vetting and allowlist: Tasks 5, 6, 10.
  - §8.2 probes: Tasks 15–18.
  - Spec lines changed by this plan (from the analysis §3.8): items 1–5 and 7. Item 6 (quality pages in Frame) only through the implied menu.
- **Types:**
  - `PlanStep` (v2), `AcceptExample`, `JudgedVerdict`, `Tier` and the new `ObservationMethod` members are defined in Task 1 and used unchanged after.
  - `FrontAsk` returns `{ raw, truncated }` from Task 3 on.
  - `runAcceptance` (Task 6) is consumed by Tasks 9, 10 and 15.
  - `renderStepLine` (Task 11) is consumed by Task 10.
  - `requirementState` is extracted in Task 13.
- **Review Focus:** all five pinned (Tasks 5, 6).
- **Proportion:** signatures, rules and test names only; no bodies except the runner contract, where the safety rules are the decision.
