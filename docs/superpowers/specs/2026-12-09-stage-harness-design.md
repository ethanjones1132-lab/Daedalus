# Stage harness: a frontier work process for local work sessions

**Date:** 2026-12-09
**Status:** design, awaiting owner approval
**Evidence base:** [acceptance results](../plans/2026-12-08-qwen4-acceptance-results.md), [failure modes](../plans/2026-12-08-qwen4-failure-modes.md) (IDs such as A4 or B6 below refer to that catalogue)
**Builds on:** [local harness selector design](2026-12-05-local-harness-selector-design.md), the work-session engine (`server-jarvis/src/harness/work-session.ts`), the work ledger (`work-ledger.ts`)

## 1. Intent

The local model (Qwen4-35B-A3B UD-IQ3_XXS on llama.cpp) wrote working first drafts in the 2026-12-08 round, but the work process around it held it back. It could not run anything itself (B6), it read its own files cold again and again (C1–C3), it was certified by shallow and flaky checks and then built for the checker (B1–B3), and its completion was blocked by a mis-parsed report (A4/A5) or by a build type with no checks at all (A1–A3).

The owner's direction: distill how a frontier engineer works, a scientific method for building, into **named stages, each with its own specialised harness**. A quality gate tuned to one task type overfits; a process works on any task. The stages are codified as harnesses first, and each stage records its inputs and outputs as **traces**, so the process can later be distilled into training (the owner's "option C"). Nothing is trained in this project.

Alongside the process, a **frontier-quality definition** raises what the model aims for: a short core it always sees, and domain packs (library, frontend, design) it loads on demand.

## 2. Goals, non-goals, anti-goals

**Goals**
- Nine explicit stages (S1–S9), each a harness with its own prompt, tools and light gate, run by a stage machine that becomes the work-session engine.
- The model runs checks itself, mid-work, and gets located results.
- Completion that is possible for every build type, decided from app records rather than parsed prose.
- A quality definition that lifts output toward Corvus/Wall Slayer craft and libraries that impress, without adding passes or time.
- A trace per stage, stored with the ledger, ready for later distillation.
- Each stage group lands only after its stage probes show it gains (8.2); the old path stays as a fallback until then.

**Non-goals**
- Training, fine-tuning or distillation (later, from the traces).
- Web research in S2 Survey (later).
- A cloud or stronger reviewer model (possible later as a measured experiment).
- The UI readiness bug G1 and the historical poller G2.

**Anti-goals** (failure even if it technically works)
- Heavy grading. "Keep it light, prove the gain first, then add as necessary." No gate is added that the probes do not justify; review flags are reported, not enforced, until traces show enforcement pays.
- Constrictive quality. The quality pages raise the ceiling; they must not shrink builds toward minimal.
- Slower sessions. A stage that adds wall time without a measured quality gain is reverted.
- Tuning to the instruments. Probes and acceptance tasks measure; they are never tuning targets (owner rule "measure, not target"). Gains are confirmed on sealed probes.

## 3. Constraints

- Hardware: 16 GB RAM, 0.3–1.0 GB available with the model mapped in; prefill ~90 tok/s, decode ~18 tok/s. Prompt tokens and whole-file writes dominate cost (failure modes, "Time and throughput").
- Default session: `max_wall_ms` 3,600,000, `segment_ms` 900,000, `max_segments` 8, `no_progress_segments` 2.
- Windows 11 host; Bun server (`server-jarvis`), `bun test`.
- One local model plays every stage. Stages differ by prompt, tools and gate, not by model.
- Existing strengths must survive (H): complete first writes, accurate diagnosis from a located error, zero false completions.
- Secrets rules from the workspace `CLAUDE.md` apply to anything the experiment tool can run or read.

## 4. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | Grow the current selector: map stages onto planner/worker/verify and add the missing pieces | Smallest change; stage boundaries stay blurry, one worker turn mixes building, running and deciding, and traces come out muddy |
| B | New stage machine beside the selector, switched over when complete | Clean from day one; big-bang rewrite, long stretch with nothing measurable, risks regressing what works, contradicts "prove the gain first" |
| **C (chosen)** | **The stage machine becomes the engine; stages land one group at a time behind a switch, each measured with stage probes against the 2026-12-08 baseline** | Clean stage boundaries and traces from the first group, every gain proven before the next, a fallback if a stage hurts; costs a period with two paths and a probe set per group |

The owner chose C: "we take them one at a time with full force". Full force means each group is built completely, all of its settled decisions, not a minimal slice; light gating still applies.

## 5. Architecture

### 5.1 Stage machine

- A new module (builder names it, e.g. `harness/stages/`) defines the stage enum `frame | survey | plan | build | experiment | analyze | decide | review | deliver` and a per-stage harness: system prompt, allowed tools, input assembly from the ledger, output schema, gate.
- **Transitions are deterministic and app-owned**, except at S7 Decide, where the model picks the move. S7 replaces today's selector choice call.
- Normal flow: Frame → Survey → Plan → (Build → Experiment → Analyze → Decide)* → Review → Deliver. Decide can route to Build (fix), Plan (replan), Experiment (next step's check), Review, Ask or Deliver-partial.
- Segments, the session clock and the ledger stay. A segment boundary can fall inside any stage; the next attachment resumes the same stage from the ledger and state card.
- A new flag `stageEngine` in `SelectorTrialFlags` (`selector-flags.ts`) selects the engine; off by default until group 1 passes its probes.
- **The engine is fixed at session start** and recorded in the ledger. A session started on the old engine resumes on the old engine, and the reverse. There is no per-stage switching between engines inside one session.
- **Groups not yet landed are filled inside the new engine** by calling today's code for that part of the work (e.g. before group 3, Frame/Survey/Plan are `deriveContract` plus today's planner, their outputs written into the new ledger fields). The new engine always writes its own ledger fields and traces, so mixed mode never makes the ledger inconsistent. Section 8.1 defines each group's interim behaviour.
- **Context across stages:** Build, Experiment, Analyze and Decide share one conversation within an attachment, so the prompt cache is reused (prefill is ~90 tok/s). Experiment is a **tool** the model calls from that conversation; Analyze and Decide are **structured turns** the app requests after each experiment record. Stage boundaries are marked by these calls, and each writes its own trace row, so traces keep the Build → Experiment → Analyze → Decide boundary without separate conversations. Frame/Survey/Plan run at session start in their own turns. S8 Review always gets a fresh context. Attachment boundaries stay as today and resume from the ledger and state card.
- **Structured output uses the existing strict decoding.** Jarvis already calls llama.cpp with `response_format: { type: "json_schema", strict: true }` for maker actions (`inkling-maker.ts:261`), the selector (`selector-model.ts:132`) and segment review (`segment-review.ts:100`); tool calls are emulated through that schema. Every stage output (contract, finding, decision, summary) uses the same mechanism, so there is no prose parsing and no free-text repair loop.
- **Ledger version 3:** the new fields are optional and absent on version-2 ledgers; version-2 ledgers are read as before by the old engine.

### 5.2 Ledger and traces

- The `WorkLedger` stays the single store. It gains: `contract` (criteria with observation methods), `facts` (Survey fact sheet), `steps` (plan steps with predictions), `records` (experiment records), `findings`, `decisions`, `stage`.
- **Traces:** a new SQLite table next to the ledger, one row per stage execution: session id, work id, workspace, stage, sequence, start/end, input references (ledger fields and record ids read), output (the stage's structured output), model, prompt/output tokens. Stored per session and per workspace.
- **F1 fix (folded into group 1):** file ownership is keyed by workspace plus relative path, so another workspace's `index.html` no longer produces `writeConflicts`.

### 5.3 Permissions

- **One-time workspace grant**, shown once at session start: the model may create and edit files inside the workspace. Deletions, paths outside the workspace and unlisted commands still ask.
- **Contract commands**: the commands named in the contract at Frame (for example `python -m unittest discover`, `bun test`) are shown in the same session-start prompt and then run freely in the workspace sandbox. Any other command asks each time.
- **Which commands may be contract commands (vetting):** only commands that match a known-runner allowlist run freely: `bun test`, `bun run <script>` / `npm test` / `npm run <script>` for scripts in the workspace's `package.json`, `tsc --noEmit`, `node --test`, `python -m unittest …`, `python -m pytest …`, `python -m <workspace package> …` and running a workspace entry file with its runtime. Running a test or script executes the model's own workspace code, which the edit grant already allows it to write, so this adds no new class of risk. A model-proposed command outside the allowlist asks each time, whoever named it. Package installs and network fetches are never on the allowlist.
- **Before group 3 (no S1 yet)** the contract commands come from the app: a minimal toolchain detection in group 1 that also recognises package layouts (a `tests/` folder with `test_*.py` → `python -m unittest discover`; a `package.json` `test` script → `bun test` or `npm test`), fixing A1 early. Group 3's Survey replaces it.
- **Unattended runs (acceptance harness):** `scripts/qwen4-acceptance/run.ps1` pre-accepts the session-start grant with an explicit operator flag, recorded in `preconditions.json`. Approval counts and approval-wait time are recorded for both engines; they are reported, not hidden.
- Approval waits do not spend the session clock (E1): time with an approval pending is added back to the session deadline as well as the segment deadline.
- An approval dialog that is dismissed without an explicit reject (obscured, closed by focus loss) re-prompts instead of counting as a rejection (D3).

## 6. The stages

Each stage lists purpose, inputs, output, light gate and the failure modes it addresses.

### S1 Frame: what done means
- The model drafts the contract from the request; the app validates it. Today's derived requirements (`deriveContract`, `deriveBrowserContract` in `selector-contract.ts`) stay as a floor the draft cannot drop.
- Every criterion carries an observation method from a menu: `command` (a contract command id), `browser_probe` (a probe spec), `file_present` (a path), `judged_at_review`. Anything that cannot be executed is marked `judged_at_review`, never left without a method (A2).
- Where a quality-core or pack standard applies, it becomes a criterion with an observation (e.g. Q1 "empty input shows a message" → run the CLI with no arguments).
- **Gate:** at least one executable observation; every criterion has a method.

### S2 Survey: what is here
- The app scans the workspace (file list, sizes, outlines) and runs a toolchain probe (runtimes and versions, package managers, test runners present).
- Output: a fact sheet in the ledger, each fact tied to file hashes so it goes stale when files change.
- Survey confirms each contract command can run with the toolchain present. A command that cannot is returned to Frame once for repair; if still unrunnable, its criterion becomes `judged_at_review` and a gap is recorded with the real cause.
- Check planning uses the contract and fact sheet, not root markers alone (fixes A1's `markersAt` blind spot for package layouts).
- **Gate:** none beyond the command confirmation.

### S3 Plan: small steps with predictions
- Steps each have an intent, the files they touch, a **prediction** ("after this step, `bun test` passes the escaping tests") and the observation that tests it.
- Step 1 must be runnable on its own. Steps are sized to fit inside a segment.
- The plan carries an **extras list** (quality core Q6): craft is planned into the steps from the start; feature extras (e.g. a table of contents, `--watch`) are scheduled after the required criteria pass.
- No approval pause for the plan.
- **Gate:** every step has a prediction and an observation; step 1 is runnable.

### S4 Build: precise edits
- **Region reads:** `read_file` with a line range records a seen range with its hash (the ledger's `SeenRange` already holds this).
- **Edit permission comes from the ledger:** an edit is allowed when the ledger shows the target region seen at the file's current hash. The whole-file-read unlock (`coversWholeFile` → `markResolutionRead`, C2) and the process-wide read set are retired for this engine.
- **Anchored edits:** an edit names a line range plus the hash of those lines, and replaces them. No exact-text matching (D1).
- **No read-back:** a write or edit returns the new hash and outline; the model does not re-read what it just wrote (C4).
- **Preconditions before approval:** where an approval is still needed, the edit's preconditions are checked first, so a person never approves an edit that cannot apply (D2).
- Prefer edit over rewrite once a file exists (whole-file writes cost 32 of 80 decode minutes).
- The output cap (`MAKER_TOOL_OUTPUT_MAX_CHARS`) no longer forces paging because reads are by region (C1).
- **Gate:** none beyond the precondition checks.

### S5 Experiment: run it and see
- A tool, available mid-work, runs one observation and returns the result as a tool result. The app executes; the model only names what to run: a contract command id, a `browser_probe` spec, or an ad hoc command (which asks).
- Runs execute in the workspace with a timeout and no network (see section 9, open item 2).
- **Located results:** each failure has file:line where the tool reports one, and **all** errors the run produced, not only the first (B5). Parsers for at least: `tsc`, `bun test`, Node stack traces, Python tracebacks and `unittest`/`pytest` summaries. Unparsed output still returns a bounded raw tail.
- Every run is an app **record** with an id, the workspace content hash it ran against, outcome, duration and located errors.
- **Browser probe fixes:**
  - a budget that fits a starved machine (today 12–15 s, B2), with each phase timed separately;
  - the result says whether input was attempted and changed nothing, or was never attempted;
  - idle animation is sampled first and changes that happen at idle are excluded from the input diff (B2);
  - phone widths use mobile emulation, and the receipt names the width actually measured (B4);
  - screenshots at each probed width are saved for the owner.
- **Library experiments:** a consumer check (pack, install into a fresh temp folder, import, call) and a README check (extract each example and run it). Both run **offline**: the consumer check installs the packed tarball with the package manager's offline mode, so a zero-dependency library needs no network. If the library has dependencies that are not already in the workspace's install cache, the consumer check reports "not runnable offline" and its criterion becomes `judged_at_review`; it never fetches.
- Shallowness (B1) is not fixed here; S8 Review handles it.
- **Gate:** an observation counts only if it is an app record.

### S6 Analyze: what the run showed
- Inputs: the step's prediction, the record, the file regions the record locates.
- Output, one short finding: prediction held (citing the record); if not, location (file:line from the record) plus one sentence of likely cause; and a fault class: `my_code | check | environment | contract`.
- **Flakiness is decided by the app:** when the same content hash gives different outcomes, the app reruns once and marks the observation `unstable` if they disagree. The model cannot dismiss a failure as flaky.
- A `check` fault never routes to Build. It goes to S8 Review and the final report (B3).
- **Loop breaker:** two consecutive findings with the same cause and location send the work to S7 for a change of approach.
- The worker writes the finding; there is no separate analysis model.
- **Gate:** every finding cites a record; "held" requires a passing record.

### S7 Decide: one next move
- Inputs: the latest finding, remaining steps, open criteria (computed by the app from the ledger), remaining budget.
- The model picks one move: `next_step`, `fix` (only after a `my_code` finding), `replan` (remaining steps only), `ask` (a specific question), `review`, `deliver_partial`.
- **The report is structured fields, not parsed prose.** `applyReport`'s text parsing (`selector-gate.ts`) is not used by this engine (A4/A5).
- **Gates:**
  - `review` only when every criterion has a passing record or is `judged_at_review`;
  - `ask` and `deliver_partial` must name their cause from a record or gap, and the app checks that it exists (A3).
- **Progress** is counted in predictions that held. Two replans without a newly held prediction force `ask` or `deliver_partial`.
- **Default when stuck: deliver partial.** `ask` only when the blocker is something only the owner can give (a permission, a credential, a missing fact).

### S8 Review: is it actually good
- The same local model in a fresh context: the contract, the final files, the records; none of the work history.
- The app re-runs every contract command on the final content; earlier passes on older content do not count.
- The reviewer checks: each executable criterion's observation actually exercises it (flags shallowness, B1); each `judged_at_review` criterion gets a short verdict with file:line; the selected quality packs lightly (a handful of specific flags at most); all `check`-fault and `unstable` items are listed.
- Output: pass → Deliver, or a short defect list → S7 as fix steps.
- **Gates:** Review sends work back **once**; a second failure delivers partial with the defects listed. Shallowness and quality flags do not block; they go in the report until traces show enforcing them pays.
- Craft review needs images. Until the local build is confirmed to accept images, the reviewer judges craft from probe measurements (widths, overflow, contrast, motion present, reduced-motion behaviour, number of states) (open item 1).

### S9 Deliver: hand it over with receipts
- **The app writes the report from the ledger.** The model writes two parts only: a one-line summary and "how to use it" (the command, or the URL).
- The report shows: outcome (done, partial, stopped, with cause); each criterion with status (passed / judged at review / open) linked to its record; disputed and unstable checks; review and quality flags; files changed; what is left if partial.
- **Gate:** a summary claim about a criterion the ledger does not show as passed is dropped from the summary. The status table is the source of truth.
- No "suggested next steps" section.
- Traces for the session are finalised here.

## 7. Frontier quality

### 7.1 Core (always loaded, about 300 tokens)

| # | Standard |
|---|---|
| Q1 | **Reliable.** Works the first time and every time after, on the real path: first run, empty input, bad input. |
| Q2 | **Nothing faked.** No stubs, TODOs, placeholder data or hard-coded output standing in for behaviour. |
| Q3 | **Finished end to end.** Every piece in scope is wired; no dead controls or unread settings. |
| Q4 | **Fails clearly.** Errors say what went wrong and what to do. |
| Q5 | **Crafted.** An expert finish: deliberate sizing, spacing, hierarchy and type, a coherent theme, purposeful motion. |
| Q6 | **Exceeds the ask.** Adds the detail a user expects but did not spell out; this is what makes a one-shot impressive. |
| Q7 | **Ambitious design, light build.** The design may be as large as it needs; each piece is built in its lightest form (platform before library, system fonts before web fonts, CSS before JS). |

Guardrails that the harness already enforces (respecting the owner's files, honesty about what is proven) are not on the quality page; the grant and the app-written report enforce them.

Extras are held to Q1: a broken extra is fixed or cut before delivery and never blocks delivery.

### 7.2 Packs (loaded on demand, about 600 tokens each)

Each pack is a short page of standards with the question Review asks, plus two small annotated excerpts. The model loads a pack with a tool call; the app requires frontend and design for browser builds. The two site references are shown as **contrasting identities, never as a template**: the lesson is "find this product's own motif".

**Library and tool pack**

| # | Standard |
|---|---|
| L1 | An API that is a pleasure to use: one obvious entry, precise types (tagged unions, not bags of optionals), options that never yield invalid output |
| L2 | Correct at the edges, security included: every escaping context (text, attribute, URL), CRLF, Unicode, empty and huge input; every documented safety claim has a test that attacks it |
| L3 | Ships for real: installs, imports and type-checks from a fresh folder; one command builds and tests; no dependency that does not earn its place |
| L4 | Documented by example: README with a 30-second start, each feature as input → output, supported/unsupported list, runnable examples |
| L5 | Open to extension: exposes its intermediate form (tokens or tree) and natural hooks |
| L6 | Exceeds the ask: e.g. for a Markdown library, heading anchors and a TOC, opt-in tables and task lists, errors with line numbers, a CLI with `-o`, `--watch`, `--version`, help that exits 0, coloured errors |

Reference bar, the held-out B library as delivered: a `"` in a link URL breaks out of `href`; `main`/`types` point at a `dist/` that cannot be built (no `tsconfig.json`); `lists: false` emits `<li>` without `<ul>`; `--help` exits 2; no README; a one-line stub test file; three unused regexes.

**Design pack**

| # | Standard | Reference trait |
|---|---|---|
| D1 | Identity from the product: named palette (ink, surface, line, text, muted + 3–5 accents) and one signature motif only this product could have | Corvus: nebula gradient + starfield mirroring the plugin; Wall Slayer: slash gradient + real wallpapers |
| D2 | Type with intent: system fonts chosen for the audience, fluid display scale, tight display tracking, balanced wrapping, a mono label style | `clamp(76px, 12vw, 188px)`, Segoe Variable / Bahnschrift |
| D3 | Layout and rhythm: one max-width container, asymmetric grids, a spacing scale, a first-screen hero | `min(1240px, 100% - 40px)`, 1.05fr / 0.95fr |
| D4 | Motion with one voice: one easing curve, staggered entrances, scroll reveals, ambient life; all off under reduced motion | `--ease`, `rise` with staggered delays |
| D5 | The product is the hero: the real thing working on the first screen | Corvus demo player with Dry/Corvus switch |
| D6 | Detail at the edges: hover/focus states, fine-pointer-only tilt, animated FAQ, small honest touches | self-expiring launch price |

**Frontend pack**

| # | Standard |
|---|---|
| F1 | Every control is real and connected; shared state keeps views in sync |
| F2 | Works without extras: readable without JS, reduced motion respected, pointer effects only on fine pointers |
| F3 | Light at runtime: one animation loop, media plays only while visible, no web fonts, sized assets |
| F4 | Right at every width, measured: no horizontal overflow at 375, 768, 1440 px |
| F5 | Usable by everyone: contrast, visible focus, semantic controls, keyboard reachable |
| F6 | Games: steady loop, title/pause/game-over flow, animated screen transitions, feedback (particles, shake, sound), a saved best score, one mechanic of its own |

### 7.3 Where quality is used
- S1 Frame: applicable standards become criteria with observations.
- S3 Plan: steps and the extras list are shaped by the loaded standards.
- S8 Review: the standards' questions, a few specific flags at most, non-blocking.

## 8. Rollout and measurement

**Revised 2026-12-09 (owner-approved), after a whole-plan review.** Most of the first group's direct value is cheap to get in today's engine, while the stage machine is infrastructure whose payoff comes later. So the cheap fixes land first and are measured. Then the stage machine lands together with the build mechanics, because cold rereading and whole-file rewrites are the largest time sink.

| Step | Contents | Main failure modes addressed |
|---|---|---|
| 0 | **Quick fixes in today's engine**, behind the flags `quickFixes` and `midWorkChecks` (default off until measured): checks for Python package layouts; requirements no check can observe are reported instead of blocking; refusals name the real blocker; `Open … none` is parsed correctly; a refused completion dispatches the fix; check errors are located and complete; mid-work checks through the existing sensor tool; paged reads that cover the whole file unlock edits; approval waits off the session clock; timeout re-prompt; F1 | A1–A5, B5, B6 (partly), C2, E1, D3, F1 |
| 1 | **Stage machine** with S5 Experiment, S7 Decide, S9 Deliver **and** S4 Build mechanics, plus traces, ledger v3 and permissions (5.3). The quality core (7.1) is tried alongside as a measured prompt experiment and kept only if it shows a gain. Ends with one full end-to-end run (8.2). | B5, B6, A3–A5, C1–C5, D1, D2, D3, E1–E3 |
| 2 | S1 Frame, S2 Survey, S3 Plan | A1, A2, E3 |
| 3 | S6 Analyze, S8 Review, the three packs | B1, B2, B3, B4 |

**Naming:** where sections 5–7 and 8.1 say "group 1" or "group 2", read Step 1; "group 3" is Step 2; "group 4" is Step 3. Step 0's fixes to today's engine are carried into the stage engine where they apply (located errors, command detection, the approval clock, F1).

### 8.1 Interim behaviour while later groups are missing

Group 1 ships S7 and S9 before Frame, Plan and Analyze exist. Until then:
- **Criteria** are today's `deriveContract` requirements. Each gets an observation method: the detected contract command or browser probe whose record proves it, or `judged_at_review` when none applies. "Open criteria" means requirements without a passing record on the current content. A requirement that today has `evidence: null` and no sensor (A2's `R-cli`) becomes `judged_at_review` instead of blocking completion forever.
- **Progress** is counted as criteria newly passing on a record, until group 3 adds predictions; the "two replans without progress" rule uses that count.
- **`fix`** is ungated until group 4 adds Analyze's fault class; Decide may choose `fix` after any failing record.
- **`review`** goes to today's segment review (`segment-review.ts`) until group 4's S8 lands, with the same once-only send-back rule.
- Group 2 adds S4 to this; group 3 replaces the derived criteria with S1's contract and adds predictions; group 4 adds Analyze's fault classes, the gated `fix` and the new Review.

The stage gates are therefore real in group 1's probes wherever their inputs exist (records, structured decisions, the app-written report), and their later inputs are filled by today's code, not stubs.

### 8.2 Measurement: stage probes, not full tasks

Owner decision (2026-12-09): **no full-task runs.** Each group is measured only at the stages it changes, with short targeted probes. This replaces hour-long sessions with runs of minutes.

**What a probe is**
- A seeded starting state: a workspace snapshot plus a ledger, positioned just before the moment the stage handles. The harness runs **only the targeted stage(s)** from that state, with a small budget (a request count and a few minutes of wall time), then stops and scores.
- Two sources of probes per group:
  - **Replays** cut from real moments of the 2026-12-08 round, where the failure actually happened (e.g. trial 5 at its first refused completion; held-out B at its `bun_test` "Unterminated string literal" with the error in `tests/render.test.mts`; held-out A at segment 1 with no checks).
  - **Sealed probes** written by a separate agent before the group's build starts, kept from the builder until measurement (measure, not target). At least as many sealed probes as replays.
- **Baseline** is today's behaviour on the same probe: flags off for Step 0, and the old engine for Step 1 onwards.
- **Measures are absolute outcomes that both arms can produce,** so nothing favours the new code by construction:
  - whether the probe reached its target state within budget, checked independently by the runner re-running the check after the run;
  - requests, prompt tokens and wall time to get there;
  - whether the first edit after a failing check targeted the right file;
  - refused-completion loops;
  - false completions.
  Stage-specific measures (below) are reported alongside, but the verdict rests on the absolute ones.
- **Repeats:** each probe runs 3 times per arm. Runs are minutes long, so this estimates run-to-run noise cheaply.
- Probes run headless with their own runner, which drives the same server code as the app. Approvals are decided by a fixed rule, identical for both arms and recorded per run. Once the session grant exists (Step 1), the runner pre-accepts it with a recorded flag (5.3).

**What each group measures**

| Step | Probe examples | Measures |
|---|---|---|
| 0 | Replays of held-out A (package layout, shadowing bug), held-out B (unterminated string in the test file; unobservable `R-cli`), trial 5 (all green with `Open D6: none`) | Absolute measures only; plus refusal text names the real blocker |
| 1 (as group 1) | A located test error in the wrong file; a Python package layout; a ledger where every criterion passes; a ledger with a "none" open item; a stuck state that should deliver partial | S5: requests and prompt tokens to the first passing record, errors located correctly. S7: the chosen move matches the move the sealed author labelled correct for that state; no repeated identical move. S9: every report status matches the ledger; zero overclaims |
| 1 (as group 2) | Edit a region of a 15 KB file; edit after a paged read; a second edit after a write | S4: requests and prompt tokens per successful edit, reread rate, edit failure rate, read-backs after writes (target 0) |
| 2 | Fresh requests of each kind (game, CLI, library) | S1–S3, checked by the app: every criterion has a method and at least one is executable; commands detected for the layout; step 1 runnable; every step has a prediction; plus a few specific notes from a reviewer on whether the contract captures the request |
| 3 | A deliberately flaky check; a "check is wrong" case; delivered workspaces with seeded defects (a shallow click test, held-out B's `href` quote injection, a plain untreated page) | S6: fault class matches the label; `unstable` detected. S8: share of seeded defects caught; flags are specific |

**Pass rule (light):** the absolute measures improve beyond the spread of the 3 repeats on the probes a step targets, and do not regress on the others. False completions and overclaims stay at 0. Wall time per probe does not grow without a quality gain. A step that fails is reworked or reverted before the next starts.

**One full end-to-end run after Step 1:** a fresh build task, not a probe, on both engines, to check that the pieces add up. Further full runs are the owner's call.

## 9. Open items to check first

1. **Image input.** Whether the local Qwen4 build accepts images decides whether S8 sees screenshots or judges craft from measurements.
2. **"No network" for experiments on Windows.** True per-process network isolation needs admin rights. Builder's call, recorded here: best effort, with proxy environment variables pointed at a dead port and package-install and fetch commands treated as unlisted (they ask). Revisit if a stronger sandbox becomes available.
3. **Probe budget.** The right browser-probe budget on this machine is measured in group 1, not guessed.

## 10. Left to the builder
- Module and file names for the stage machine, tools and parsers.
- The exact JSON schemas for contract, facts, steps, records, findings and decisions, within the fields named here.
- Prompt wording for each stage and the packs, within the standards above.
- The trace table's exact columns, within 5.2.
- How the state card presents the current stage and its inputs.
