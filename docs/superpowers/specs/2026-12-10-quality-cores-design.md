# Quality cores by stage and task kind

**Status:** draft for owner approval, 2026-12-10
**Amends:** [stage harness design](2026-12-09-stage-harness-design.md) §7.1 (the single always-loaded core) and §7.3
**Evidence:** [Step 1 probe results](../plans/2026-12-10-stage-step1-probe-results.md), "What the quality core did"

## 1. Intent

The model should be handed the definition of "good" that fits the work in front of it, chosen by the app from the stage it is in and the kind of task. It should not get one page for everything.

Owner, 2026-12-10: "the quality core honestly needs to be different depending on the state/harness it's running. The overall goal is for the model to be handed the corresponding core depending on the harness and task defined. Fixes, builds, reviewing, planning, and etcetera should have separate definitions."

**Why now:** the Step 1 probes showed that the single core pushes a repair the wrong way.
- It added 66% more lines than plain stage.
- It made fixes longer: +13 lines where +1 did.
- It once ignored "do not make needless edits", adding 39 lines.
- It cost about 45% more time per run, with no gain in outcomes.

It is doing what it says, which is the right pressure for a new build and the wrong one for a fix.

## 2. Goals, non-goals, anti-goals

**Goals**
- Each prompt site gets two short pages: one for its **stage** and one for the session's **task kind**. Topic packs (library, design, frontend; spec §7.2) stack on top as before.
- The app chooses the pages. The model never picks its own standards.
- Each page is measured on the probes where it applies, and kept only if it shows a gain there (spec §8.2).
- Pages stay short: about 60–120 tokens each, so a worker brief carries about 250 tokens of standards, less than today's single core.

**Non-goals**
- Per-step task kinds. Step 2's Plan adds them; this slice uses one kind per session.
- Model-written classification of the task kind. Step 2's Frame does that; this slice uses an app rule.
- Changing the packs' content.

**Anti-goals**
- Constrictive quality. The build page keeps the current core's ambition, "exceeds the ask" included. Spec §2 still holds: pages raise the ceiling, they don't shrink builds.
- Tuning pages to probe families. Pages are written from the work process, not from probe failures, and gains are confirmed on sealed probes (owner rule "measure, not target").
- Pages that contradict the harness. Gates, permissions and the app-written report stay enforced in code; pages never restate or loosen them.

## 3. Constraints

- **Prompt sites in the stage engine today** (`server-jarvis/src/harness/stages/loop.ts`):
  - **Worker brief** (`attach("worker")`, line 73). One conversation per attachment covers build, experiment, decide and the report fields.
  - **Planner brief** (`attach("planner")`). It runs only on replan, because `planAtStart` is false (Ruling 5).
  - **Review prompt** (`requestSegmentReview` from `chat-selector.ts`, `SEGMENT_REVIEW_SYSTEM`). It gets a fresh context.
- Read-only and audit turns do not use the stage engine (`chat-selector.ts:117`); they fall back to the selector.
- Prefill runs at about 90 tok/s on this machine, so every 100 tokens of standards costs about 1 s per request.
- The existing flag `qualityCore` (`JARVIS_QUALITY_CORE`) and the `stage-quality` probe arm stay. Their meaning changes from "the single core" to "the per-stage and per-kind pages".

## 4. Approaches

| | Approach | Trade-off |
|---|---|---|
| A | Keep one core for everything (today) | Simplest; measured to push fixes the wrong way |
| **B (chosen)** | **Two layers: a stage page plus a task-kind page, composed by the app** | About 10 short pages, each testable on its own probes; a mixed request gets one compromise kind until Step 2 |
| C | One page per stage-and-kind pair | Most precise; about 30 pages to write, measure and keep consistent |

The owner chose B. For mixed requests, the owner chose "per session, step 2 makes it per step".

## 5. Design

### 5.1 Stage pages

One per prompt site, each saying what good **output** looks like at that stage.

| Page | Used at | Says, in substance |
|---|---|---|
| `plan` | planner brief (Step 1 replan; Step 2 S3) | Small steps, each with one check that can run inside a segment; a prediction per step; the riskiest unknown first; extras listed after the required work. |
| `build` | worker brief | Change only what the current step needs; nothing faked; read the region before editing; prove each step with its check before moving on. |
| `decide` | worker brief (finish move) | One move; name its cause by the id from the record; never repeat a refused move without new evidence; stop with `deliver_partial` when the blocker is outside the workspace. |
| `review` | review prompt | Judge against the request and the records; at most three findings, each specific (file, line, what to do); say "done" when the work meets the request, not when it is perfect. |
| `deliver` | worker brief (report fields) | Claim only what a record proves; say what is left and why; "how to use" is one runnable line. |

In Step 1 the worker brief carries `build` + `decide` + `deliver`, the planner `plan`, and the review prompt `review`. Step 2 adds `frame` and `survey` pages at its new sites.

### 5.2 Task-kind pages

One per session, chosen once at session start and recorded in the ledger (`taskKind`, ledger v3, optional field).

| Kind | When (interim rule, Step 1) | Says, in substance |
|---|---|---|
| `build` | the request asks for a new artifact and the workspace is empty (today's `newWorkspaceBuild`: `isArtifactRequest` and no files) | Today's Q1–Q7, ambition and "exceeds the ask" included; a broken extra is cut before delivery. |
| `fix` | the request names a defect (bug, broken, failing, error, crash, wrong), or a seeded ledger already holds a failing check, or see the one upgrade below | The smallest correct change at the located cause; the request's limits win; prove it with the check that failed; no unrelated cleanup. |
| `change` | everything else that edits an existing workspace (the default) | Fit the existing style and structure; touch only what the change needs; keep everything that worked working, proven by the existing checks. |
| `review` | read-only or audit requests | Read-only; findings with file and line, most severe first; say what was not checked. |
| `answer` | questions about the code | Cite what was read; say what is inferred rather than seen. |

The `review` and `answer` pages are written now but delivered only when those requests run on the stage engine. Today they fall back to the selector (§3), and wiring them into the selector is out of scope.

**Scope rule, on every kind:** when the request sets its own limit ("smallest edit", "do not change X", "only Y"), that limit wins over every page.

**One upgrade, then fixed:** the kind is chosen at session start. A session that started as `change` becomes `fix` at the next attachment if its first experiment record fails before any edit. After that, or after the first edit, the kind is fixed for the session and recorded in the ledger, so a resumed session keeps it.

**Interim classifier:** an app rule in the same module as the pages. It reuses today's request signals (`isArtifactRequest`, `isReadOnlyTurn`, `isAuditTurn`) plus the workspace file count and the first check's outcome. When unsure it picks `change`, the neutral page. A finite word list always misses some phrasings (memory: write-path fixes), so a miss falls to `change`, never to `build`.

### 5.3 Composition

- **Brief order:** first line, stage page, task page, packs, `STAGE_WORKER_GUIDE`, contract, state card, request. The pages sit before the guide, so the guide's tool rules come last before the work.
- **Shared text:** the pages live in one module (`stages/quality.ts`, replacing `QUALITY_CORE`) as named constants, plus `qualityFor(stage, kind): string`, which returns the composed text.
- **Traces:** each trace row records which pages were sent, so distillation knows which standards shaped each turn.
- **Flag off:** with `qualityCore` off, no pages are sent, the same as plain `stage` today.

### 5.4 Measurement

- **Fix and change pages:** rerun the fix-type probes (`step1`, `step0`, both sealed sets) on `stage` against `stage-quality`, 3 repeats.
  - Pass: reached-target no worse, lines changed and wall time no higher than `stage`, and zero edits on probes that ask for none.
  - New sealed probes, written by a separate agent: a fix request in a workspace with tempting nearby problems, to measure scope.
- **Build page:** Task 20's end-to-end brief, and Step 2's fresh-build probes. Its craft is judged by the owner or an independent reviewer, as Task 20 already says.
- **Decide page:** the S7 probes (stuck partial, all-pass): the chosen move matches the move the sealed author labelled correct.
- **Review page:** Step 3's seeded-defect probes (S8). Until then, a light check that review findings name a file and line.

## 6. Decided by the owner

- Two layers, stage page plus task-kind page (2026-12-10).
- One task kind per session now; per plan step from Step 2 (2026-12-10).
- The quality core should differ by harness and task; "fixes, builds, reviewing, planning, and etcetera should have separate definitions" (2026-12-10).

## 7. Calls made by the driver (check these)

- The five task kinds and their interim rules (§5.2). `change` is the default.
- One upgrade from `change` to `fix` when the first check fails before any edit; then the kind is fixed (§5.2).
- Page wording is the driver's first draft, written from the work process, for owner review before measurement.
- `review` and `answer` pages are not wired into the selector's read-only path in this slice.
- The flag and the probe arm keep their names; the ledger gets an optional `taskKind`.

## 8. Left to the builder

- Exact page wording within the token range, after owner review.
- Test names and fixtures for the classifier and the composition.
- How the review prompt takes its page. Either a system suffix in `segment-review.ts` used only by the stage path, or a stage-specific system constant.
