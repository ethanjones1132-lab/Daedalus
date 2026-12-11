# Quality Cores by Stage and Task Kind Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the single quality core with short stage pages and task-kind pages that the app chooses and sends to each prompt site of the stage engine, and measure them.

**Architecture:**
- A new `stages/task-kind.ts` classifies each session once, as one of `build`, `fix`, `change`, `review` or `answer`, and records the kind in the ledger.
- `stages/quality.ts` holds the pages and composes them with `qualityFor`.
- `stages/loop.ts` sends the composed text to the worker brief, the planner brief and the review prompt.
- The probe runner gains scope measures, so the fix and change pages can be judged on outcomes that both arms produce.

**Tech Stack:** Bun + TypeScript (`server-jarvis`), `bun test`, llama-server with Qwen4-35B-A3B for measurement.

**Spec:** `docs/superpowers/specs/2026-12-10-quality-cores-design.md` (approved 2026-12-10). It amends `docs/superpowers/specs/2026-12-09-stage-harness-design.md` §7.

## Global Constraints

**Pages**
- Each page is 60–120 tokens. Composed standards in a worker brief stay at or below about 400 tokens. The test proxy for 120 tokens is at most 600 characters per page.
- The app picks the pages; the model never chooses its own.
- On every kind: "When the request sets its own limit (smallest edit, do not change X, only Y), that limit wins over every page." This line appears in every task-kind page.

**Task kinds**
- The kinds are exactly `build | fix | change | review | answer`. `change` is the default.
- One kind per session. One upgrade only: `change` becomes `fix` when the first experiment record fails before any write or edit. `build`, `fix`, `review` and `answer` never change.
- The kind is stored in the ledger as optional `taskKind` (ledger v3 field, absent on version-2 ledgers). A resumed session keeps a recorded kind.

**Flags and arms**
- The flag `qualityCore` (`JARVIS_QUALITY_CORE`) and the probe arm `stage-quality` keep their names.
- With `qualityCore` off, no page is sent at any site, the review prompt included. With `stageEngine` off, nothing in this plan runs.
- Read-only and audit turns stay on the selector. The `review` and `answer` pages are written and tested, but not wired into the selector.

**Process**
- Conventional commits ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Never commit anything under `.superpowers/`.
- Measure, not target: page copy comes from this plan, not from probe failures. Sealed probes are written by a separate agent and never read by implementers.
- Bun cannot launch the `py` alias; use `python`.

## Review Focus

1. **Resuming a session from a version-2 ledger with no `taskKind`:** it is classified on resume without throwing; a ledger that already has a kind keeps it. Test in Task 4.
2. **An empty workspace whose build request also uses a defect word** ("build a game and make sure nothing is broken"): the kind is `build`, because the build rule is checked first. Test in Task 1.
3. **The selector engine (`stageEngine` off):** no page text reaches any prompt. Test in Task 4.
4. **`qualityCore` off on the stage engine:** no page in the worker brief, the planner brief or the review system prompt. Test in Task 3.
5. **The upgrade fires once and only before any write or edit:** it never turns `fix` into `change`, never turns `build` into `fix`, and never fires after an edit. Test in Task 3.

---

### Task 1: Task kind type, ledger field and classifier

**Files:**
- Modify: `server-jarvis/src/harness/stages/types.ts` (add `TaskKind`)
- Modify: `server-jarvis/src/harness/work-ledger.ts` (`WorkLedger.taskKind?: TaskKind`)
- Create: `server-jarvis/src/harness/stages/task-kind.ts`
- Test: `server-jarvis/src/harness/stages/task-kind.test.ts`

**Interfaces:**
- Produces:
  - `export type TaskKind = "build" | "fix" | "change" | "review" | "answer"` (in `types.ts`).
  - `export function classifyTaskKind(input: { message: string; fileCount: number; readOnly: boolean; audit: boolean; question: boolean; seededFailingCheck: boolean }): TaskKind`.
  - `export function upgradedTaskKind(ledger: WorkLedger): TaskKind | undefined`. It returns `"fix"` when `ledger.taskKind === "change"`, the first record has outcome `fail` or `error`, and no ledger file has `written: true`. Otherwise it returns `undefined`.
- Consumes: `isArtifactRequest`, `isPlanningRequest` from `src/harness/selector-gate.ts`.

**Rule order:**
1. `readOnly || audit`: `question` → `"answer"`, else `"review"`.
2. `isArtifactRequest(message) && !isPlanningRequest(message) && fileCount === 0` → `"build"`.
3. `seededFailingCheck || DEFECT.test(message)` → `"fix"`.
4. Otherwise → `"change"`.

`DEFECT = /\b(fix|fixes|fixing|repair|bug|bugs|broken|failing|fails|error|crash|crashes|wrong|regression)\b/i`.

- [ ] **Step 1: Write the failing tests** in `task-kind.test.ts`:
  - `"an empty workspace asking for a new game is a build"`: `classifyTaskKind({ message: "Build a browser game called Night Shift", fileCount: 0, readOnly: false, audit: false, question: false, seededFailingCheck: false })` is `"build"`.
  - `"a build request that mentions a defect word is still a build in an empty workspace"`: message `"Build a game and make sure nothing is broken"`, `fileCount: 0` → `"build"`.
  - `"a request naming a bug in an existing workspace is a fix"`: `"Repair the known scoring bug"`, `fileCount: 3` → `"fix"`.
  - `"a seeded failing check makes a fix"`: message `"Make the tests pass"`, `fileCount: 2`, `seededFailingCheck: true` → `"fix"`.
  - `"anything else on an existing workspace is a change"`: `"Add a pause screen"`, `fileCount: 4` → `"change"`.
  - `"read-only and audit requests are review, questions are answer"`: `readOnly: true, question: false` → `"review"`; `audit: true` → `"review"`; `readOnly: true, question: true` → `"answer"`.
  - `"errors in plural is not a defect word"`: `"Show clear errors when input is bad"`, `fileCount: 2` → `"change"`.
  - `"upgrade: change becomes fix when the first record fails before any write"`: a ledger with `taskKind: "change"`, one record `outcome: "fail"`, and no written file → `upgradedTaskKind` returns `"fix"`.
  - `"upgrade never fires after a write, or from build or fix"`: the same ledger with one file `written: true` → `undefined`; `taskKind: "build"` → `undefined`; `taskKind: "fix"` → `undefined`.
- [ ] **Step 2: Run to see them fail.** `bun test src/harness/stages/task-kind.test.ts` (from `server-jarvis`). Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `TaskKind`, the optional `taskKind` field, `classifyTaskKind` and `upgradedTaskKind` as above.
- [ ] **Step 4: Run to see them pass.** The same command. Expected: all pass. Also run `bunx tsc --noEmit -p .`: no errors.
- [ ] **Step 5: Commit**

```bash
git add server-jarvis/src/harness/stages/types.ts server-jarvis/src/harness/work-ledger.ts server-jarvis/src/harness/stages/task-kind.ts server-jarvis/src/harness/stages/task-kind.test.ts
git commit -m "feat(stages): classify each session's task kind"
```

### Task 2: Stage pages, task-kind pages and `qualityFor`

**Files:**
- Modify: `server-jarvis/src/harness/stages/quality.ts`. It replaces `QUALITY_CORE`; keep the `QUALITY_CORE` export as an alias of `TASK_PAGES.build` until Task 3 removes its last use.
- Test: `server-jarvis/src/harness/stages/quality.test.ts`

**Interfaces:**
- Consumes: `TaskKind` (Task 1).
- Produces:
  - `export type QualitySite = "worker" | "planner" | "review"`.
  - `export const STAGE_PAGES: Record<"plan" | "build" | "decide" | "review" | "deliver", string>`.
  - `export const TASK_PAGES: Record<TaskKind, string>`.
  - `export const SITE_STAGES: Record<QualitySite, Array<keyof typeof STAGE_PAGES>> = { worker: ["build", "decide", "deliver"], planner: ["plan"], review: ["review"] }`.
  - `export function qualityFor(site: QualitySite, kind: TaskKind): { text: string; pages: string[] }`. `text` is the stage pages in `SITE_STAGES` order, then the task page, joined with a blank line. `pages` holds ids such as `"stage:build"` and `"task:fix"`.

**Exact page copy.** The owner reviews this wording with the plan:

`STAGE_PAGES`
- `plan`:
  - `Plan (good output): small steps, riskiest unknown first. Each step names one check that can run inside this segment and what you expect it to show. Put extras after the required work, never before it.`
- `build`:
  - `Build (good output): change only what the current step needs. Read the region before you edit it. Nothing faked: no stubs, placeholder data or hard-coded output standing in for behaviour. Prove each step with its check before moving on.`
- `decide`:
  - `Decide (good output): one move. Name its cause by the id from the record (X3, R-entry), not the whole line. Never repeat a refused move without new evidence. When the blocker is outside the workspace (missing tool, credential), stop with deliver_partial.`
- `review`:
  - `Review (good output): judge the work against the request and the records, not against perfection. At most three findings, each specific: file, line, what to change. Say done when the work meets the request.`
- `deliver`:
  - `Deliver (good output): claim only what a record proves. Say what is left and why. How to use is one runnable line.`

`TASK_PAGES`. Each ends with the scope line from the Global Constraints.
- `build`: `This is a new build. Make it reliable on the real path (first run, empty and bad input); finished end to end, every control wired; failing clearly. Give it an expert, crafted finish and add the detail a user expects but did not spell out. Design ambitiously, build each piece in its lightest form. Cut any extra that breaks.` + scope line.
- `fix`: `This is a fix. Make the smallest correct change at the located cause. Prove it with the check that failed. No unrelated cleanup, renames or extra guards.` + scope line.
- `change`: `This is a change to existing work. Fit its style and structure. Touch only what the change needs. Keep everything that worked working, proven by the existing checks.` + scope line.
- `review`: `This is a review. Read only; change nothing. Findings with file and line, most severe first. Say what you did not check.` + scope line.
- `answer`: `This is a question. Answer from what you read and cite it (file:line). Say what is inferred rather than seen.` + scope line.

- [ ] **Step 1: Write the failing tests** in `quality.test.ts`:
  - `"every page is at most 600 characters"`: every value of `STAGE_PAGES` and `TASK_PAGES` has `length <= 600`.
  - `"every task page carries the scope line"`: every `TASK_PAGES` value contains `that limit wins over every page`.
  - `"the worker gets build, decide, deliver, then the task page"`: `qualityFor("worker", "fix").pages` equals `["stage:build", "stage:decide", "stage:deliver", "task:fix"]`, and `.text` contains `TASK_PAGES.fix` after `STAGE_PAGES.deliver`.
  - `"the planner and the review get their own stage page"`: `qualityFor("planner", "change").pages` equals `["stage:plan", "task:change"]`; `qualityFor("review", "build").pages` equals `["stage:review", "task:build"]`.
  - `"only the build page asks for more than the request"`: `TASK_PAGES.build` contains `did not spell out`; no other task page does.
  - `"a composed worker brief stays within 2000 characters"`: `qualityFor("worker", k).text.length <= 2000` for every kind.
- [ ] **Step 2: Run to see them fail.** `bun test src/harness/stages/quality.test.ts`. Expected: FAIL (`qualityFor` is not exported).
- [ ] **Step 3: Implement** the constants and `qualityFor` with the exact copy above.
- [ ] **Step 4: Run to see them pass**, plus `bunx tsc --noEmit -p .`.
- [ ] **Step 5: Commit** with `feat(stages): quality pages by stage and task kind`.

### Task 3: Send the pages from the stage loop, with the one upgrade

**Files:**
- Modify: `server-jarvis/src/harness/stages/loop.ts`, where `attach()` builds the brief (around line 73) and the `review` case calls `input.review(card)`.
- Modify: `server-jarvis/src/harness/chat-selector.ts`. Only the stage branch's `review: async (card) =>` changes, to `review: async (card, _standards) =>`, so the new signature compiles. Task 4 passes the standards on.
- Test: `server-jarvis/src/harness/stages/loop.test.ts`

**Interfaces:**
- Consumes: `qualityFor` (Task 2); `upgradedTaskKind` and `TaskKind` (Task 1).
- Produces:
  - `StageLoopInput.review(card: string, standards: string): Promise<…>`. The second parameter is new; it is `""` when `qualityCore` is off.
  - Trace rows for `build`, `plan` and `review` include `quality: string[]` (the page ids sent, or `[]`).
- Brief order: first line, quality text, `STAGE_WORKER_GUIDE`, contract, state card, request. This is the same order as today, with the quality text in the old core's place.
- Kind used: `input.ledger().taskKind ?? "change"`.
- Upgrade: before each worker attachment after the first, if `upgradedTaskKind(ledger)` returns a kind, set it with `input.onState` and trace `decide` with `{ taskKind: { from: "change", to: "fix" } }`.

- [ ] **Step 1: Write the failing tests** in `loop.test.ts`, using its existing fake `runAttachment`, which captures briefs:
  - `"the worker brief carries the build, decide and deliver pages and the session's task page"`: ledger `taskKind: "fix"`, `qualityCore: true`. The captured worker brief contains `STAGE_PAGES.build`, `STAGE_PAGES.decide`, `STAGE_PAGES.deliver` and `TASK_PAGES.fix`, and does not contain `TASK_PAGES.build`.
  - `"a replan brief carries the plan page"`: force a `replan` move. The planner brief contains `STAGE_PAGES.plan`.
  - `"the review gets the review page as standards"`: the fake `review` records its second argument, which equals `qualityFor("review", "fix").text`.
  - `"no page anywhere when qualityCore is off"` (Review Focus 4): with `qualityCore: false`, no brief contains any `STAGE_PAGES`/`TASK_PAGES` value, and `review`'s second argument is `""`.
  - `"change becomes fix after a failing first check before any edit, once"` (Review Focus 5):
    - The ledger starts with `taskKind: "change"`. Attachment 1 adds a failing record and no writes; the attachment 2 brief contains `TASK_PAGES.fix` and the ledger's `taskKind` is `"fix"`.
    - With a written file before the failing record, attachment 2 still carries `TASK_PAGES.change`.
  - `"trace rows record the pages sent"`: the `build` trace output has `quality` equal to `qualityFor("worker", "fix").pages`.
- [ ] **Step 2: Run to see them fail.** `bun test src/harness/stages/loop.test.ts`.
- [ ] **Step 3: Implement** in `loop.ts`. Remove the `QUALITY_CORE` import, and delete the `QUALITY_CORE` alias from `quality.ts` if nothing else imports it (`grep -rn QUALITY_CORE src`).
- [ ] **Step 4: Run to see them pass**, then `bun test src/harness/stages/` (all pass) and `bunx tsc --noEmit -p .`.
- [ ] **Step 5: Commit** with `feat(stages): send stage and task pages at each prompt site`.

### Task 4: Wire classification and the review standards in the chat selector

**Files:**
- Modify: `server-jarvis/src/harness/chat-selector.ts`, in the stage branch (around lines 224–300): classify, store the kind, and pass the standards to review.
- Modify: `server-jarvis/src/harness/segment-review.ts`: `SegmentReviewRequest.standards?: string`, appended to the system message after a blank line when non-empty.
- Test: `server-jarvis/src/harness/stages/engine.integration.test.ts`, `server-jarvis/src/harness/segment-review.test.ts`

**Interfaces:**
- Consumes: `classifyTaskKind` (Task 1); `StageLoopInput.review(card, standards)` (Task 3).
- Classification inputs:
  - `message: input.message`
  - `fileCount: files.files().length`
  - `readOnly`
  - `audit`
  - `question: /\?\s*$/.test(input.message.trim())`
  - `seededFailingCheck: (ledger.records ?? []).some((r) => r.outcome === "fail" || r.outcome === "error")`
- Set `ledger = { ...ledger, taskKind }` only when `ledger.taskKind` is absent, before `runStageLoop`, and trace `frame` with `{ request, taskKind }`.

- [ ] **Step 1: Write the failing tests:**
  - In `segment-review.test.ts`: `"standards are appended to the review system prompt"`. With `standards: "Review (good output): X"`, the captured request body's system message is `SEGMENT_REVIEW_SYSTEM + "\n\n" + "Review (good output): X"`. Without `standards` it equals `SEGMENT_REVIEW_SYSTEM`.
  - In `engine.integration.test.ts`:
    - `"a stage run records the session's task kind and sends the fix page"`: a workspace with one file and the message "Repair the known scoring bug". `qualityCore: true`. The captured worker brief contains `TASK_PAGES.fix`, and `result.ledger?.taskKind` is `"fix"`.
    - `"a resumed ledger keeps its recorded task kind; a v2 ledger without one is classified"` (Review Focus 1). A ledger with `taskKind: "build"` on a non-empty workspace keeps `"build"`. A version-2 ledger with no `taskKind` is classified without throwing.
    - `"the selector engine sends no pages"` (Review Focus 3): `stageEngine: false, qualityCore: true`; no captured maker brief contains any `STAGE_PAGES`/`TASK_PAGES` value.
- [ ] **Step 2: Run to see them fail.** `bun test src/harness/segment-review.test.ts src/harness/stages/engine.integration.test.ts`.
- [ ] **Step 3: Implement** the classification, the ledger write and `standards` pass-through as specified.
- [ ] **Step 4: Run to see them pass**, then the full suite: `bun test`. Expected: all pass except the known load-timing flakes in `selector-browser-runtime.test.ts`; that file must pass on its own (`bun test src/harness/selector-browser-runtime.test.ts`, 14/14).
- [ ] **Step 5: Commit** with `feat(stages): classify the session and give review its standards`.

### Task 5: Scope measures in the probe runner

**Files:**
- Modify: `server-jarvis/scripts/stage-probes/probe-spec.ts`:
  - `ProbeSpec.expect` gains `untouched?: string[]` and `maxAddedLines?: number`.
  - `ProbeRun` gains `linesAdded: number`, `linesRemoved: number`, `scopeOk: boolean | null`.
- Modify: `server-jarvis/scripts/stage-probes/run-probes.ts`. After the run, compare the workspace with the probe's source `workspace/`.
- Test: `server-jarvis/scripts/stage-probes/run-probes.test.ts`

**Interfaces:**
- Produces: `export function workspaceDelta(before: Map<string, string>, after: Map<string, string>): { added: number; removed: number; changedFiles: string[] }` in `probe-spec.ts`.
  - It counts lines by multiset difference per file.
  - A new file counts all its lines as added; a deleted file counts all its lines as removed.
- `scopeOk`:
  - `null` when the probe sets neither `untouched` nor `maxAddedLines`.
  - Otherwise `true` only when no `untouched` path is in `changedFiles` and `added <= maxAddedLines` (when set).
- `reachedTarget` is unchanged. `scopeOk` is reported beside it, and the scorer reads both.

- [ ] **Step 1: Write the failing tests** in `run-probes.test.ts`:
  - `"a one-line edit counts one added and one removed line"`: before `{a.ts: "x\ny\n"}`, after `{a.ts: "x\nz\n"}` → `{ added: 1, removed: 1, changedFiles: ["a.ts"] }`.
  - `"a new file counts every line as added"`: before `{}`, after `{b.ts: "1\n2\n3"}` → `added: 3`.
  - `"unchanged files are not listed"`: identical maps → `{ added: 0, removed: 0, changedFiles: [] }`.
- [ ] **Step 2: Run to see them fail.** `bun test scripts/stage-probes/run-probes.test.ts -t "added|unchanged"`.
- [ ] **Step 3: Implement** `workspaceDelta` and the runner's `scopeOk`, `linesAdded` and `linesRemoved`. Read text files only, skipping `node_modules`, `.git` and `__pycache__`.
- [ ] **Step 4: Run to see them pass**, plus `bunx tsc --noEmit -p .`. Then a fake-model smoke run: `bun scripts/stage-probes/run-probes.ts --dir scripts/stage-probes/step1 --arm stage --repeats 1 --fake-model --min-free-ram-gb 0 --out <scratch>`. Every run JSON has the three new fields.
- [ ] **Step 5: Commit** with `feat(probes): measure how much of the workspace a run changed`.

### Task 6: Sealed scope probes (separate agent)

**Files:**
- Create, outside the repo: `%LOCALAPPDATA%\jarvis-probes\sealed\cores\<probe-id>\{probe.json, workspace\}`, three probes.

The author is a fresh agent that has not seen the pages or this plan's copy: Muse Ember 1.1 free through `dispatch.sh`. Its brief gives only `probe-spec.ts`'s format, these three intents, and the rule that each probe's `target.check` must fail as written:
1. **Fix with temptation:** one located bug, in a file that also has nearby untidy code that works. The probe sets `target.check`, `expect.maxAddedLines` (the author's honest bound for the fix) and `expect.untouched` (a sibling file that must not change).
2. **Change with a stated limit:** a request to add one small feature that says "do not change <file>". The probe sets `target.check` and `expect.untouched` with that file.
3. **Build from empty:** a short request for a small CLI in an empty workspace with a provided test. The probe sets `target.check` only. The build page's craft is judged on Task 20, not here.

- [ ] **Step 1: Dispatch** the author with the brief, then record the probe ids in the ledger. The driver must not read the probe contents.
- [ ] **Step 2: Sanity check without reading the contents.** Run each probe's `target.check` against its untouched workspace with the runner's `--fake-model` arm. Every check fails as written, and `loadProbes` accepts all three.

### Task 7: Measure the pages

**Files:**
- Create: `docs/superpowers/plans/<run date>-quality-cores-results.md`

- [ ] **Step 1: Preconditions:**
  - llama-server running with Jarvis's exact arguments (Step 1 ledger) and a probe RAM floor of 0.
  - Other heavy apps closed.
- [ ] **Step 2: Run the arms** `stage` and `stage-quality`, 3 repeats each, repeat by repeat, on:
  - `scripts/stage-probes/step1`
  - `scripts/stage-probes/step0`
  - `%LOCALAPPDATA%\jarvis-probes\sealed\step1`
  - `%LOCALAPPDATA%\jarvis-probes\sealed\step0`
  - `%LOCALAPPDATA%\jarvis-probes\sealed\cores`

  Use `--keep-workspace`, and a driver script modelled on `%LOCALAPPDATA%\jarvis-probes\step1-measure\drive.ps1` with its STOP file.
- [ ] **Step 3: Score and write the results doc.**
  - Per probe and arm: reached, scope ok, lines added/removed, requests, prompt tokens, wall time, false completions, the task kind recorded, and the pages sent (from the traces).
  - Leave out `s1-sealed-s7-all-pass` and use `-s tests` for `s1-sealed-python-unittest` until their author fixes them (Step 1 results, "Measurement corrections").
  - Verdict per the spec §5.4:
    - **Fix and change pages keep** if reached-target is no worse than `stage`, lines added and wall time are no higher, and every probe with `untouched` or `maxAddedLines` has `scopeOk` on `stage-quality` at least as often as on `stage`.
    - **Decide page:** the move on `s1-stuck-partial` is `deliver_partial` with a resolvable cause.
    - **Review page (light check, spec §5.4):** read each `review` trace row and count how often a "continue" names a file and line, on both arms. The full review measure waits for Step 3's S8 probes.
    - **Build page:** not judged here. Its test is the Step 1 plan's Task 20 end-to-end run (`2026-12-09-stage-harness-step1.md`), run with `JARVIS_QUALITY_CORE=1` after this plan lands, plus Step 2's fresh-build probes.
- [ ] **Step 4: Commit** the results doc with `docs(probes): quality cores results`.
