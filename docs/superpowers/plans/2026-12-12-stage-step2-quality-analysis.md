# Step 2 front stages: what is wrong, what to do with the branch, and a quality-first redesign

**Date:** 2026-12-12. **Branch:** `feat/stage-harness-step2` at `21cc710`. **Status:** analysis, not committed.
**Evidence read:** spec `2026-12-09-stage-harness-design.md`, Step 2 plan, today's probe results, failure modes, quality-cores results. Code in `server-jarvis/src/harness/stages/`, `chat-selector.ts`, `segment-review.ts`, `work-ledger.ts`. Measurements in `%LOCALAPPDATA%\jarvis-probes\front-measure`: `front-out\r1` (8 front probes), `e2e-out\r2` (3 cores × 2 arms, stage traces in each `journal.db`), and `diag\replies.jsonl` plus `diag\out` (13 raw Frame and Plan replies from re-running the 4 probes that got no plan; the diagnostic finished).

**Sealed-set caution.** I read these probes' outputs. Below they are used only to find mechanisms (schema shapes, validator rules, data flow). Nothing here proposes wording or rules fitted to one probe. From now on, treat these 11 probes as a **development set**. Every claim of gain has to be shown on a fresh sealed set (section 5).

---

## 1. Diagnosis

Short version: the front stages produce many criteria, but almost none of them *observe* anything. Most of what the model drafts is then thrown away by validator rules it cannot see. And the one consumer that should judge the rest (review) never receives it. Most of the defects are plumbing and design defects, not model limits. The model limits that do exist (repetition loops, copying one item's choice into every item) can be handled by shaping the output.

Labels: **[P]** plumbing bug (code does not do what the design says), **[D]** design limit (the design itself cannot deliver quality), **[M]** model limit (Qwen4 IQ3 at temperature 0 under strict grammar).

### 1.1 Why plans were rejected or empty

The diagnostic replies settle this. Every Plan reply ended `finish=stop` with valid JSON. The rejections came from the app.

- **[D] Plan has nothing executable to point at.** The observation grammar allows only `command:<id>` naming an existing contract command (`plan.ts:364-367`). When Frame left no commands (every empty-folder probe), the model still wants to verify with real runs, so it writes commands inline. Raw examples: `"observation":"command:node -e \"require('./src/storage'); ...\""`, `command:run_tool`, `command:test_edge_cases`, `command:install_rust`, `command:run_cli`. All are rejected as "not in the contract". The repair turn gets the same empty vocabulary, so the second attempt fails the same way (node-expense, rust: both attempts; py-spending: first attempt). A planner whose only allowed checks are commands that do not exist cannot pass the gate "step 1 is runnable".
- **[P] Frame's commands are dropped by a rule the schema does not express.** `FRAME_SCHEMA` lets `id` be any 2–24 character string (`frame.ts:59`). `validateFrame` then requires `^[a-z][a-z0-9_]{1,23}$` (`frame.ts:140, 323`). The model writes ids such as `test-suite`, `:storage-roundtrip`, `cargo test` and `python -m pytest tests/`, so every one is dropped. In the criteria it also puts whole command lines or `:none` into `commandId` (`"commandId":"python -m pytest tests/test_csv_parsing.py::test_reads_valid_csv"`). Cross-referencing by id is the wrong shape for this model.
- **[P] The repair turn is not told why things were dropped.** `repairReasons` (`front.ts:267-279`) passes on only unrunnable commands and "no criterion has an executable observation". The validator's `notes` ("dropped command …: id does not match …") never reach the model. In node-expense, the repair reply repeats the same id mistakes.
- **[P] A truncated reply cannot be told apart from an empty one.** `requestStructured` returns `""` on `finish_reason: length` (`structured.ts:108`). The repair then says "no plan draft was provided" instead of "too long, use fewer items". The rust Frame repair hit its cap of 700 tokens: the 10-item array is full of copies of one item.
- **[D/P] The schema can hold more than the token cap.** The Plan schema allows 8 steps × (160 + 200 + 120 characters + 4 paths of 120) ≈ 7,700 characters, about 2,000 tokens, against `maxTokens: 900` (`front.ts:195`). Frame's worst case of 10 × 200 characters plus ids is also near or over its 700. The model fills fields up to their maxLength, so caps are hit in practice.
- **[M] Repetition loops and "copy the first item".** Raw replies show 9 identical criteria (rust: "`cargo test` runs unit tests that verify the core splitting logic…" ×9; ts: "Source file `src/index.ts` exists and exports a `parseDuration`…" ×8), and a method copied onto every item (node-expense: all 10 criteria `"method":"browser_probe"` for a terminal app, so all became `judged_at_review`). This is temperature 0 at IQ3 under a grammar: once an array item's shape is fixed, the next item copies it.
- **[M, made worse by P] CJK fragments.** "before writing a单", "the exact contract to码", "退出": every one appears exactly where a string hits its schema `maxLength`. The grammar blocks the model's preferred multi-character token, so it emits an odd single code point. The cause is tight prose caps, not language drift.
- **Run-to-run variance is large.** On the rerun, ts-duration got a 4-step plan (r1: none) and py-spending got 5 steps (r1: none). With one repeat, "4/8 got a plan" is noise around roughly half.

### 1.2 Why empty workspaces get no runnable check

- **[P] Entry-file commands are vetted against files that do not exist yet.** `classifyCommand` allows `python <file>` / `node <file>` only when `isWorkspaceFile` is true (`commands.ts:298-307`). In an empty folder, a CLI's real check (run the entry with arguments) can never be a contract command before the worker writes the file.
- **[P] Frame is not even offered those forms.** The Frame system text lists only test runners: "bun test; bun run <script>; node --test; python -m unittest …; python -m pytest …; cargo test" (`frame.ts:169`). The plan's own interface lists `python <file>`, `node <file>`, `python -m <package>` and `tsc --noEmit`. Implementation drifted from plan.
- **[D] Test-runner commands in an empty folder mean "the worker writes the tests".** That is the shallowness the spec warns about (B1). The only empty-folder probe that got an executable command (ts, diag) got `bun test`, which passes on whatever tests the worker writes.
- **[D] Survey does not probe modules.** Frame proposes `python -m pytest`, but Survey checks only that `python` exists (`survey.ts:206-231`). If pytest is not installed, the check fails at run time with a confusing cause.
- **[P] Kind is misclassified.** Empty-folder builds are classed `change` ("Build me…" matches `FEATURE_VERB` before the empty-workspace rule, `task-kind.ts:60-61`), and a library request saying "should throw an error" is classed `fix` (`BROKEN_ERROR`, `task-kind.ts:8`). Kind feeds the Frame prompt, the quality pages and the baseline check.

### 1.3 Why observations do not observe

This is the central defect, because it makes every later stage vacuous.

- **[D] `file_present` stands in for content and negation claims.** Real criteria include "index.html contains a <canvas>…" → `file_present:index.html`, "The binary exits with a non-zero status…" → `file_present:src/main.rs`, and, in change-limit, "`src/parser.ts` is not modified" → `file_present:src/parser.ts`. That last one passes *because the file still exists*. `criterionStatus` treats existence as passed (`ledger.ts:88-92`).
- **[D] Criteria bound to a suite command pass together.** `addRecord` links a record to every criterion whose `commandId` matches (`ledger.ts:64-68`). In change-limit, one green `bun test` (X3) marked F1–F5 passed. The worker's own narrative says: "F4 and the null-hole guard are satisfied by construction rather than by a dedicated test — report.test.ts has no empty-entries case". In the todo probe, F1–F7 are all `command:test` while the existing suite already passes before any change, so they would read "passed" at the start.
- **[D] Every `browser_probe` criterion passes off one generic probe.** F5–F10 of the fruit game (start screen, catch adds a point, miss count…) have no probe spec. The single generic entry/interaction/layout probe certifies all of them (B1 again).
- **[P/D] Plan steps observed by `file:` on existing files are "done" before any work.** `stepDone` for `file:` is existence (`plan.ts:444-449`). In change-limit, traces 4–6 record S2, S3 and S4 (including S4 "Add the filterByLevel function", observed `file:src/report.ts`) as `"observed":"pass"` at the first attachment, before any edit. fix-temptation is the same (S1, S2). The plan card then tells the worker the edit step is done.
- **[D] "Prediction held" is not checked.** change-limit S1 predicted "Tests will fail…". It was traced `observed: pass` when the suite later went green. The tracker records "observation passed", not "prediction held".
- **[P] Frame drafts the contract almost blind.** Survey runs first (`front.ts:340`), but Frame receives only file *paths* (`front.ts:296-303`). Frame prompts are about 360–390 prompt tokens. That explains the invented function in the bug-fix probe (`paginate`, where the real functions are `page_count` / `get_page`, which are in the survey outline that Plan, not Frame, received).

### 1.4 Why stage-front cost about 2x and broke scope on the limited-change task

- **Front model time** in the e2e runs: Frame + Plan = 50 s (build-cli), 66 s (change-limit) and 35 s (fix-temptation), so 151 s of the 463 s difference. In the diag, the front alone took 64–186 s per empty-folder probe (node-expense Frame 134 s for two turns, and still nothing executable).
- **The rest is worker time plus noise.** On 2026-12-11 the `stage` arm took 438 s / +117 lines on cores-build-cli. Today the same arm took 174 s / +83. So one-run 2x differences on build-cli are inside the noise. Prompt tokens rose 65.5k → 126.0k: a bigger brief (criteria + facts + plan card) on every request, plus 13 more requests.
- **The scope break on change-limit has a clear mechanism: extras and enumerated edge cases were shown to the worker during required work.** The Plan reply's `extras`: "Add JSDoc comment…", "Consider using a Set for levels lookup…", "Add a convenience overload…". The worker shipped "with JSDoc. Implementation: `new Set(levels.filter((level) => level != null))`". That is +13 lines against +5 on the `stage` arm, over `maxAddedLines`. `renderPlanCard` always prints extras (`plan.ts:546-555`), although the prompt says they come "after the required criteria pass". Frame also turned a two-line ask into 6 criteria (empty levels, empty entries, order…), each a cue to add guards. build-cli shows the same: extras "Add --help flag…" were implemented, and the first draft was about 190 lines with a bug, costing a fix loop. The quality core's rule "When the request sets its own limit … that limit wins over every page" (`quality.ts:6`) was off in this arm, and nothing in Frame or Plan enforces it.
- **The "extra approval prompt" is a probe-runner artifact.** `run-probes.ts:496-503` records a `session_grant_addendum` up front for front arms. In change-limit, the only drafted command was dropped ("id is already taken"), so the product would not have asked.

### 1.5 Do contract criteria and plan cards reach and steer the worker and the reviewer?

- **Worker: yes. It reads them and is steered, mostly toward more code.** Narratives cite F-ids one by one and implement extras. Step order is partly followed (change-limit ran the test first, as S1 said). The plan card is noisy because of the vacuous "done" steps.
- **Decide gate: steered, but vacuously.** `review` is allowed when `openCriteria` is empty (`decide.ts:113`), and `judged_at_review` counts as not open (`ledger.ts:100-105`). So a session with 10 judged criteria and one green file check may go to review at once.
- **Reviewer: no. The contract never reaches it.** The stage review calls `requestSegmentReview` with `stateCard("review")` (`chat-selector.ts:536-545`). `renderStateCard` prints `ledger.requirements` and `ledger.checks` (`work-ledger.ts:444-463, 512-536`): old-engine fields. It does not print `criteria`, `records`, judged questions or steps. The reviewer is also told the gate claim "Every stage criterion has a passing runtime record…". In all 6 e2e runs and in all 24 cores runs on 12-11, review returned `deliver` (review traces 0.0 s and `{"action":"deliver"}`). **No `judged_at_review` criterion has ever been judged by anyone.**
- **Report: overclaims.** Deliver prints "judged at review — <text>" with no verdict (`deliver.ts:66`), and "F6 passed — (content …)" for the existence check. `chat-selector.ts:564` marks a requirement `verified` when the session succeeded and its criterion is `judged_at_review`. This is the "zero overclaims" line the spec cares about, and it currently fails in spirit.

### 1.6 Summary table

| Defect | Class | Main evidence |
|---|---|---|
| Plan has no executable vocabulary on empty folders | D | diag plan replies with `command:node -e …`, `install_rust` |
| Command ids: schema and validator disagree | P | `frame.ts:59` vs `:140`; ids `test-suite`, `:storage-roundtrip` |
| Repair blind to validation notes | P | `front.ts:267-279` |
| Truncation looks like an empty reply | P | `structured.ts:108`; rust Frame cut at 700 |
| Schema capacity above token cap; prose caps cause garbage | P | `plan.ts:20-53`, CJK at cap |
| Repetition and copied enum choice | M | rust ×9, ts ×8, node all `browser_probe` |
| Entry-file commands impossible before the file exists | P | `commands.ts:298-307`, `frame.ts:169` |
| Existence and shared-suite checks certify behaviour | D | `ledger.ts:64-68, 88-92`; change-limit F4, F6 |
| `file:` plan steps done at start; predictions unchecked | P/D | change-limit traces 4–6, 16 |
| Frame sees paths only | P | `front.ts:296-303`; ~380 prompt tokens; invented `paginate` |
| Extras shown during required work; no size discipline | D | `plan.ts:546-555`; JSDoc + Set → scope fail |
| Review never sees the contract; judged items never judged | P (8.1 interim) | `chat-selector.ts:536-545`, `work-ledger.ts:444` |
| Report says "judged at review" without a judgment | P | `deliver.ts:66`, `chat-selector.ts:564` |
| Kind misclassification on empty folders | P | `task-kind.ts:8, 60-61` |

---

## 2. What to do with the Step 2 branch now

**Recommendation: keep iterating on the branch. Do not merge Frame or Plan, not even behind the flag. Cherry-pick two independent fixes to master now.**

1. **Cherry-pick `5080d0c` to master** (non-streamed turns get a full response window). Segment review has had the 30 s cap since Step 1. That cap is a live defect in today's stage engine whatever happens to Step 2.
2. **Cherry-pick or redo the task-kind fixes** (an empty workspace is `build`; "throw an error" in a feature request is not a defect) after they are written. They affect the Step 1 engine's pages and baseline check.
3. **Keep Survey, the structured-turn helper, traces, the addendum and the probe runner on the branch.** They are sound infrastructure. Merging them alone has no measured value and would show nothing to the user.
4. **Do not merge Frame or Plan in their current shape.** The spec (§2, §8.2) says a group lands only after its probes show a gain. More important: the current contract shape (one method per criterion, existence checks, suite fan-out, ungated extras) would become the base Step 3 builds on, and it is the wrong base. Merging it behind a flag invites building on vacuous criteria.
5. **Cut Plan for small tasks now** (section 3 tiering). The e2e evidence is that every core probe finished in one worker attachment. A plan only helps when work spans segments (E3). On small tasks it costs 25–60 s and adds vacuous steps.
6. **Pull a criteria-aware review forward into Step 2** (a spec change, see 3.8). Without it, everything Frame drafts as `judged_at_review` goes nowhere, and Step 2 cannot show a quality gain by construction.

---

## 3. Redesign: front stages that seize quality and comprehensiveness

### 3.0 Principles (within "the app owns facts and verdicts")

1. **A criterion is either a claim the app can execute, or a question a fresh reviewer must answer with a citation the app verifies.** Nothing passes because a file exists or because some suite went green.
2. **The model drafts content, the app binds it.** Ids, argv, paths, harness code, statuses and step completion are app-made. The model never cross-references ids.
3. **Effort is set by the app from facts** (kind, workspace size, request structure), with one bounded bump the model can ask for.
4. **Shape output for this model.** Separate arrays with distinct shapes (no shared enum to copy), short prose (25 words or fewer, schema cap about 2x that so it never cuts mid-word), a worst-case schema size of at most 0.85 × max_tokens (a unit test enforces it), app-side near-duplicate collapse that treats the first repeat as end of list, and truncation reported as truncation.
5. **Gate information, not only moves.** Extras are hidden from the worker until required items pass. Implied items are capped by tier. Constraints are shown first.
6. **Comprehensiveness is checked by the app.** Every clause of the request must be covered by an item that quotes it. Anything left uncovered becomes a review question automatically, so even a failed Frame turn cannot silently drop part of the ask.

### 3.1 S0 Intake and tier (app only, 0 model time)

- **Inputs:** request, workspace file count, baseline record (Step 1's `runBaselineCheck`), kind.
- **Kind fix:** `fileCount === 0` and not a question → `build`. Error words inside a feature sentence ("should throw an error that…") do not make it `fix`.
- **Tier** (app rules, unit-tested on synthetic requests):
  - **XS:** fix or change with a failing baseline record that has a location, or one named function/file with one behaviour. No Frame, no Plan.
  - **S:** change or fix in existing code, or a single-file build with up to 3 behaviours. One Frame turn, no Plan.
  - **M:** new CLI or library from an empty folder, or a build with 4–8 behaviours. Frame + Plan.
  - **L:** multi-module build, README or packaging asked, more than 8 behaviours. Frame + Plan, and steps span segments.
- **Output:** `ledger.tier`, a trace row with the features that set it.
- **Failure:** none (pure).
- **Why it buys quality:** a one-line fix is not framed like an app. Frame's attention and the worker's brief are spent where the work is.

### 3.2 S2 Survey (app; extend what exists)

- **Keep:** the file scan, toolchain probe and `confirmCommands`.
- **Add a Frame digest**, at most about 2,000 tokens for S and M, at most about 3,000 for L:
  - outlines with exported names and signatures;
  - **test names** (`test(`/`it(`/`def test_`) per file;
  - `package.json` scripts, bin and main;
  - entry candidates;
  - for files under 2 KB, tests first, then sources: their full text until the budget is spent.
- **Add module probes** for Frame-proposed runners: `python -m pytest --version`, and `tsc` in `node_modules/.bin`. These are app-run fixed commands.
- **Add example-runtime availability:** bun available → JS/TS call examples; python available → Python call examples; any runtime → CLI examples for that runtime.
- **Cost:** prefill of the digest, about 10–25 s at 90 tok/s.
- **Buys:** Frame names real functions and tests, and the vacuous suite binding disappears because Frame can bind to *named* tests.

### 3.3 S1 Frame: the contract (model draft, app binding)

**Prompt's job.** Read the request clause by clause. For each clause, write the smallest set of concrete, checkable examples that would convince a demanding user it works, and say which part of the request each one comes from. Add implied items only from the menu, within the cap. Write constraints the request sets. Questions that no example can settle go into `judged` as yes/no questions. Never propose installs. State the entry point and module paths you intend.

**Output schema** (strict, separate arrays; ids minted by the app as `F1…` in array order):

```
{
  "entry":       { "runtime": "python|node|bun|none", "path": string },     // CLI entry, may not exist yet
  "deliverables":[ { "path": string, "role": "entry|module|test|doc|config" } ]   // ≤ 6
  "cli_examples":[ { "from": string, "args": [string], "stdin": string,
                     "exit": "zero|nonzero", "stdout_has": [string], "stderr_has": [string] } ],
  "call_examples":[ { "from": string, "module": string, "export": string, "args_json": string,
                      "outcome": "returns|throws", "value_json": string, "message_has": string } ],
  "named_tests": [ { "from": string, "file": string, "name": string } ],    // existing or to-be-written tests the request points at
  "judged":      [ { "from": string, "question": string } ],                 // yes/no, ≤ 25 words
  "constraints": [ { "kind": "unchanged|keep_existing_tests|no_new_dependency|minimal", "path": string } ],
  "implied":     [ { "why": "<menu value>", "ref": int } ],                  // marks the item at index `ref` of the preceding arrays as implied
  "extras":      [ string ]                                                  // only present in the schema for build kind, tier M/L
}
```

`from` is either an exact quote from the request (≤ 80 characters) or `implied:<menu value>`. The implied menu is fixed by kind:
- build: `first_run`, `empty_input`, `bad_input`, `error_message`, `help`, `persistence`, `install_and_import`, `phone_width`, `restart`;
- change: `existing_behaviour`, plus the input classes the touched function already handles;
- fix: `existing_behaviour` only.

Browser tasks keep the generic probe plus `judged` questions. A DOM text check (`page_checks`: action + expected visible text) is a later addition, because of the B3 checker-gaming risk.

**Token budget:** output cap 450 (S), 700 (M), 900 (L). Schema `maxItems` per array per tier so the worst case fits (for example S: cli/call examples ≤ 4 in total, judged ≤ 3, implied ≤ 2). Prompt about 1.5k–3.5k tokens including the digest.

**App-side validation (all facts):**
- **Quotes:** `from` quotes must be substrings of the request (normalised whitespace and case). A failed quote becomes `implied:unspecified`, which is then over the cap and dropped with a note.
- **Clause coverage:** the app splits the request into clauses (sentences, then `;`, ", and", ", but"). Each clause must be quoted by at least one item. Uncovered clauses go into the repair. If still uncovered, the app adds a `judged` item "Does the delivered work satisfy: '<clause>'?" (source `clause`).
- **Implied caps:** S 2, M 4, L 6. For change and fix kinds, only the kind's menu is allowed.
- **Paths:** workspace-relative, no `..`, no leading `-`. `module`/`export` must exist in the survey outline **or** the module must be a declared deliverable. Otherwise the example becomes `judged` with the note "unknown export".
- **Entry:** `runtime` must be available (Survey). The app builds argv `[runtime, path, ...args]`. **It is allowlisted as a Frame-declared entry even before the file exists**. A missing file gives an honest red record "entry file does not exist yet". Args go through `unsafeArgvArgument`.
- **Repeats:** near-duplicates (normalised first 60 characters equal) are collapsed, and the first repeat ends the array.
- **Named tests:** a named test resolves to an app-built filtered command (`bun test <file> -t <name>`, `python -m unittest <module>.<Class>.<test>`). No-match or a missing test is a fail, never a pass.
- **Constraints:**
  - `unchanged:<path>` → the app stores sha256 at start; status = equal at the current hash.
  - `keep_existing_tests` → auto-added for change and fix when a suite exists and passed at baseline (no model needed).
  - `minimal` → the app shows a size hint and reports the diff size (non-blocking).
- **Gate:** for S and above, at least one executable item when a runtime exists; otherwise the gap `G-no-runtime:<tool>` with the real cause.

**Repair:** one turn, with the *exact* problems: dropped items and why, uncovered clauses quoted, "the reply was cut at N tokens: use at most K items, at most 25 words each", unavailable runtime.

**Failure:** the floor contract + `keep_existing_tests` + one `judged` question per request clause + the generic checks. Frame can only add.

**Execution (app-owned harness).**
- CLI examples: the app runs argv with stdin and a timeout, and judges exit and substrings. Each example is its own record linked to exactly one criterion.
- Call examples: the app generates a test file **outside the workspace** (session state dir), importing the module by absolute path. JS/TS uses a bun test with `toEqual`/`toThrow`. Python uses unittest via importlib. The model contributes only JSON literals, a validated module path and an export name.
- The worker cannot edit these files: they are outside the grant.
- One `run_check accept` call runs all examples and returns one line per criterion (`F3 red: expected 5400, got NaN`). That gives the worker a per-requirement red/green loop inside its conversation.

**Contest:** the worker may mark one example `contested` with a reason, through the decide move's `causeRef`. Contested items go to review as judged questions ("Does the request support this example's expected output?"). Upheld → the item stays. Overturned → the item becomes judged, and Deliver lists it as a dispute. This handles wrong examples without letting the worker delete requirements.

**What it buys:** each requirement gets its own observation, defined before code exists. This is the Q1/Q3/Q4 floor ("works on first run, empty and bad input; fails clearly") applied as checks instead of prompt advice, and comprehensiveness checked clause by clause.

### 3.4 S3 Plan: tiers M and L only

**Prompt's job:** order the work so that each step turns specific contract items from red to green, riskiest first. The first step must close at least one executable item.

**Schema:** `steps` ≤ 6: `{ intent (≤ 20 words), files: [path] (≤ 3), closes: [criterion id] }`. No observation strings and no commands. Extras are not here (Frame owns them).

**Budget:** output cap 450 (M), 650 (L). Worst case is checked against the cap.

**Validation (app):**
- ids exist;
- every executable item is closed by some step;
- step 1 closes at least one executable item;
- steps whose items are all green at plan time are dropped as already green;
- install, download and toolchain-setup steps (`install`, `npm i`, `pip`, `rustup`, `curl`, …) are removed with a note, and the cause goes to `ask` or a gap if the item needs a missing tool;
- caps by tier.

**Done and predictions (app):** a step is done when all its `closes` items pass at the current hash. "Prediction held" = the items were red at the step's start and are green at its end. That count becomes the spec §6 S7 progress measure, replacing "criteria newly passing".

**Failure:** no steps. The worker is ordered by contract item order. Plan can only add.

**Binding to the worker:** after each `run_check`, the tool result ends with an app line such as `Step S2 done (F3, F4 green). Next: S3 · <intent> · closes F5, F7`. This stays in the conversation and keeps the prompt cache. At an attachment boundary, the brief starts with the current step and its red items. Replan uses the same schema with statuses.

**Buys:** multi-segment builds (E3) start each segment knowing exactly which requirements are still red.

### 3.5 How each stage binds worker, decide and review

| | Worker brief | Decide gate | Review | Deliver |
|---|---|---|---|---|
| Executable items | listed with live red/green, one `run_check accept` | `review` only when all are green at the current hash | sees each with record id; flags shallowness | `passed — X7` per item |
| Named tests | listed; filtered command | same | sees test name and record | same |
| Constraints | shown **first** ("Do not change src/parser.ts") | an `unchanged` violation blocks `review` | listed | status line |
| Judged questions | listed as "the reviewer will ask" | do not block `review` | **must answer each** yes/no/unclear with file:line + quote; the app verifies the quote exists at that line ±3 | `yes (src/x.ts:12)` / `no` / `not judged` |
| Implied items | tagged `implied: empty_input` | like executable items | same | tagged |
| Extras | **hidden until every required item is green**, then shown once | an extra must not turn a green item red (app re-runs `accept`) | not judged | listed as extras done/skipped |
| Plan step | current step + red items | progress = predictions held | not shown | not shown |

### 3.6 Effort and cost by tier (what the front time buys)

| Tier | Model turns | Estimated front time | Buys |
|---|---|---|---|
| XS | 0 | 0 s | nothing added; the baseline red record is the contract (today's behaviour) |
| S | Frame | ~35–50 s (≈ 20 s prefill, ≈ 20–25 s decode) | per-requirement checks on change/fix; constraints; clause coverage |
| M | Frame + Plan | ~80–110 s | executable acceptance for empty-folder CLIs and libraries (today: none); a step order |
| L | Frame + Plan (+1 repair) | ~120–170 s | the same, plus segment-spanning steps |

Repairs add at most about 50%. Against a 60-minute session, M/L front time is about 3–5%. The bar it must clear is in section 5.

### 3.7 Model-limit countermeasures (try, measure, keep only if they help)

- Separate arrays per item shape (prevents copying the first item's method).
- Near-duplicate collapse in the app.
- Per-request sampler options on the structured turns only: a small DRY penalty (`dry_multiplier` about 0.8, with JSON punctuation as sequence breakers), or temperature 0.2 with a fixed seed. Measure repetition rate and validity on fake asks first, then on live turns.
- Prose fields: soft target of 25 words, schema cap of 300 characters, display cut in the app.

### 3.8 Spec lines that should change

1. **§6 S1 "observation method from a menu: `command`, `browser_probe`, `file_present`, `judged_at_review`".** Replace with: `example` (cli/call, app harness), `named_test`, `command` (whole suite: regression only), `unchanged`, `consumer`, `browser_probe` (generic, for load/layout only), `judged`. `file_present` becomes a deliverable fact and never certifies behaviour. *Why:* existence and suite fan-out certify behaviour vacuously (1.3).
2. **§6 S1 Gate "at least one executable observation".** Add clause coverage, and "executable when a runtime is available, per tier". *Why:* comprehensiveness is checkable by the app.
3. **§6 S3 "Steps each have … a prediction … and the observation that tests it", "The plan carries an extras list".** Steps close criterion ids. The app computes prediction-held. Extras move to Frame, hidden by the app until required items pass. Plan only for tiers M and L. *Why:* free-text observations were the main rejection cause, and visible extras broke scope.
4. **§8.1 "`review` goes to today's segment review … until group 4".** Bring a criteria-aware review (3.5) into Step 2. Judged items count as **not judged** until a verdict with a verified citation exists. Fix `chat-selector.ts:564` and `deliver.ts:66` to match. *Why:* otherwise Frame's judged items are never consumed and the report overclaims.
5. **§5.3 allowlist.** Add "a Frame-declared entry file run with its runtime, before it exists" and "the app's own acceptance harness". *Why:* empty folders need runnable checks before the code exists. The risk class is unchanged: it runs workspace code the grant already lets the model write.
6. **§7.3 "S1 Frame: applicable standards become criteria".** The implied menu (Q1/Q3/Q4) lands in Step 2, not with the packs in Step 3.
7. **§8.2 Step 2 measures.** Add the contract mutation score (section 5) as the primary front-stage measure.

---

## 4. Ordered build list (smallest, highest value first)

Every task is tested with **fake asks**: a scripted `FrontAsk` returning synthetic replies that reproduce the defect *shapes* (colon or space ids, a command string in `commandId`, 9 repeated items, a reply cut at the cap, inline `command:node -e` observations). Do not copy probe text into fixtures.

1. **Plumbing fixes** (`frame.ts`, `plan.ts`, `front.ts`, `structured.ts`, `loop.ts`, `deliver.ts`, `chat-selector.ts`, `task-kind.ts`).
   - App mints command ids (slug or ignore the model's id).
   - The repair includes validation notes.
   - `requestStructured` returns `{ content, truncated }`.
   - A schema worst-case-size test against `maxTokens`; wider prose caps.
   - Near-duplicate collapse.
   - Pass the Survey outline to Frame.
   - Reject `file:` steps on paths that exist at plan time.
   - Extras never rendered for fix/change, and for build only after `openCriteria` is empty.
   - Kind fixes.
   - `judged_at_review` is not `verified`; Deliver says "not judged".
   - *Test:* one fake-ask unit test per defect shape. *Measure (dev set, front runner, 3 repeats):* share with a non-empty valid plan (r1 4/8 → target ≥ 7/8), share with an executable item, median front ms, Frame repair rate. Change-limit-type scope via e2e (3 repeats).
2. **Tier gate S0** (`task-kind.ts`, new `tier.ts`, `chat-selector.ts`). XS skips Frame and Plan; S skips Plan. *Test:* a synthetic request table → tier. *Measure:* front time on the 3 cores drops to ≤ 40 s total, with no loss on the independent check.
3. **Criteria-aware review-lite** (`segment-review.ts` or a new `stages/review.ts`, `loop.ts`, `deliver.ts`): request + criteria table + judged questions; per-question verdict with citation; app citation check; send back once. *Test:* fake review replies with valid, wrong-line and invented citations. *Measure:* on seeded-defect workspaces (a fresh sealed author writes 6, each with one judged defect), the share of defects flagged; today it is 0 of all reviews.
4. **Named-test binding** (`frame.ts`, `commands.ts`, `ledger.ts`, `run-check-tool.ts`): filtered commands; a record links only its criterion. *Test:* temp workspaces with bun and unittest suites; a missing test name gives fail. *Measure:* **vacuous-pass rate** = criteria passing on the starting content, for new behaviour (target 0).
5. **CLI examples + entry before it exists** (`frame.ts`, `commands.ts`, new `stages/accept.ts`). *Test:* temp empty workspace: the example is red before the entry exists, green after a scripted write; unsafe args are rejected. *Measure:* the empty-folder CLI share with an executable item (dev: 0/3 → 3/3), then the mutation score (section 5).
6. **Call examples harness** (JS/TS via bun, Python via unittest) in `stages/accept.ts`. *Test:* the generated harness imports by absolute path; returns/throws/message cases; the harness is outside the workspace hash. *Measure:* mutation score on library probes.
7. **Clause coverage, quote check, implied menu and caps** (`frame.ts`, new `stages/clauses.ts`). *Test:* synthetic requests with 1–8 clauses; an uncovered clause becomes a judged question. *Measure:* clause recall judged by a frontier reviewer (Sonnet 5.5 / Grok 4.7 / Sol 6.2, per owner rule), spurious-item rate, criteria count per tier.
8. **Constraints** (`unchanged`, `keep_existing_tests`, `minimal`) in `ledger.ts`, `decide.ts`, `deliver.ts`. *Test:* editing an `unchanged` path blocks `review`. *Measure:* scope-ok rate on limited-change probes (3 repeats).
9. **Plan v2** for M/L (`plan.ts`, `loop.ts`, run_check tool-result step line). *Test:* fake plans with closes; already-green steps dropped; install steps removed. *Measure:* on multi-file builds, the hidden acceptance pass rate and segments to the first all-green.
10. **Sampler experiment** on structured turns (DRY or temperature 0.2). *Measure:* repetition rate and validity over 20 live Frame turns per setting.

---

## 5. What would prove the whole thing, and what should kill it

**Fresh sealed set** (separate author, has not seen this report or the prompts): at least 12 front probes in new domains, spread over tiers S/M/L and kinds build/change/fix, with 3 empty-folder CLIs, 3 libraries, 2 limited changes, 2 fixes and 2 browser builds. Each comes with:
- (a) a reference solution;
- (b) 2–3 **mutants**, each violating one explicit or implied requirement;
- (c) the author's list of required behaviours and out-of-scope items;
- (d) hidden acceptance tests for the e2e run.

**Front-only measures** (no worker; minutes per probe; 3 repeats):
- **Contract mutation score:** the share of mutants failed by at least one executable item, with the reference passing all of them. Compare against the floor + generic checks (today's `stage` arm).
- **Reference pass rate:** the share of examples that the correct solution passes. This measures example correctness.
- **Clause recall and spurious rate** (frontier reviewer).
- **Vacuous-pass rate** at t0.
- **Front wall per tier.**

**E2E** (3 repeats per arm; `stage` vs `stage-front`): the 12 fresh tasks + the 3 cores as a regression check. Measures:
- hidden acceptance pass rate (independent);
- false completions and overclaims (must stay 0, now including "judged without verdict");
- scope-ok;
- wall time and requests.

**It is proven when:**
- the mutation score exceeds the floor by at least 25 points, with reference pass ≥ 85%;
- the e2e hidden acceptance pass rate improves beyond the spread on M/L tasks with no regression on XS/S;
- the cores' wall time is within +15% (achievable because XS/S skip Plan);
- overclaims are 0.

**Kill rules:**
- Mutation-score gain ≤ 10 points, or reference pass < 75% after repairs (the examples are too often wrong, so the worker would chase a wrong checker, B3 again): **cut model-drafted examples.** Keep S0 tiering, Survey, named-test binding, constraints, clause-to-judged-question coverage and review-lite, which are all app-side.
- No e2e gain beyond the spread on M/L tasks, with front wall > 120 s median: **cut Plan entirely.**
- Review-lite catches < 2 of 6 seeded judged defects: keep its citation check, but stop sending work back on its verdicts. Report them only, until Step 3.

---

## 6. Decisions only the owner can make

1. **Binding examples.** Should Frame-drafted examples become app-run acceptance checks the worker cannot edit (with a one-shot `contest` that review settles)? This is the main quality lever. It also creates a new failure mode: wrong expected outputs.
2. **Spec change §8.1.** Bring a criteria-aware review into Step 2 instead of waiting for Step 3.
3. **XS tier gets no model contract.** A one-line fix with a failing located test would get zero front time.
4. **Per-request sampler changes** (DRY or temperature) on structured turns only.
5. **Cherry-pick `5080d0c` to master now.** It also fixes Step 1's segment-review cap.
6. **GPU windows** for a fresh sealed set at 3 repeats (front-only: about 1–2 h; e2e: about 4–6 h), and commissioning the sealed author with reference solutions and mutants.
