# Qwen4 Build Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From one ordinary workspace request, Jarvis carries local Qwen4 to a verified, runnable deliverable. It stops early only for a reason the user must resolve, a measured lack of progress, the user's visible session budget, or the user's Stop.

**Architecture:** One persisted **work ledger** per objective records app-observed effects, file outlines, seen ranges, failed attempts, checks, blockers and the model's own report and next step. A compact **state card** rendered from it replaces every handoff renderer, at every boundary: maker round, attachment, segment and resumed turn. A **work session** runs the existing selector loop as bounded **segments**. Between segments, a cheap structured **segment review** call shows the model the card and the gate verdict, and the model chooses `continue`, `done` or `blocked`. The app keeps authority over evidence, budgets and the completion gate. **Code Mode** gives every agent loop a `run_code` tool. It runs a short script in the existing QuickJS sandbox against a `ws` API that calls the same wrapped tools, so one model request can do several reads, edits and checks. The maker can save reusable helpers.

**Tech Stack:** Bun + TypeScript (`server-jarvis`, `bun test`, `tsc --noEmit`), `bun:sqlite` server state DB, `quickjs-wasi` 3.0.0 sandbox, llama.cpp OpenAI-compatible API, React + Vitest (`src-ui`), Tauri/Rust native Sessions.

**Spec:** `docs/superpowers/specs/2026-12-05-local-harness-selector-design.md` (selector contract, completion gate, check plan) and `docs/superpowers/plans/2026-12-07-qwen4-plan-audit.md` (findings A–E that this revision implements). The December 6 evidence is in `docs/superpowers/plans/2026-12-06-live-worker-transcript.md`.

## Global Constraints

- Baseline: master `8b8d5ef`. The Codex worktree work was merged at `25af374`. Push master (60 commits ahead) before any parallel work.
- Run every server test from `server-jarvis` with `bun test <file>`, and `bun run typecheck` before each commit. Run UI tests from `src-ui` with `npx vitest run <file>`.
- Conventional commits (`feat(harness): ...`, `fix(harness): ...`, `test(...)`, `docs(plan): ...`).
- The local selector path stays $0: no cloud helper, consult or checker call may be added to it.
- Model text is data, never evidence. Only app-owned receipts can satisfy the completion gate: sensor batches, browser verifier receipts, and write/read receipts recorded by the tool wrappers. This includes maker reports, segment reviews, `run_code` return values and helper output.
- State card size: maker audience ≤ 10,000 characters (about 2,500 tokens); selector and review audiences ≤ 6,000 characters (about 1,500 tokens). These match `MAKER_CHARS` and `SELECTOR_CHARS` in `selector-handoff.ts`.
- Work-session defaults: `max_wall_ms` 3,600,000; `max_segments` 8; `no_progress_segments` 2; `segment_ms` 900,000 (the current local turn wall).
- Never refuse a read for being repeated. Repeated reads are recorded and surfaced; they are never blocked.
- Measurement rules (`measure-not-target`): no prompt, threshold or guide may be tuned against the acceptance fixtures. The held-out briefs in Task 25 are run once per release candidate and never inspected while tuning.
- Live acceptance needs at least 10% free on C: and at least 4 GB of free RAM before a run starts. Record both with the result.

## Review Focus

1. **A new user message arrives mid-segment.** The work session stops at the next boundary, saves the ledger and hands the message to normal routing. An unrelated message gets a new objective, and the old objective stays resumable. Test in Task 14 (loop) and Task 15 (through chat).
2. **The user edits a file in their editor between segments.** The ledger sees a changed hash, drops the seen ranges and any evidence for that file, and the card says the file changed outside the run. Test in Task 6.
3. **The app restarts mid-session.** On reopen, the Session shows the last ledger card. "continue" resumes from the ledger without repeating an applied write or its approval. Test in Task 8.
4. **The model claims `blocked: ambiguous_request` on a clear request, twice.** The first claim is accepted only if no requirement has been verified yet. The second is refused and work continues. Test in Task 12.
5. **A large workspace (500+ files, or files over 5,000 lines).** The state card stays within its character cap, outlines cap at 24 entries a file, and the path list collapses with a count. Test in Task 5.

---

## Phase 0: Correct the misleading round status

### Task 1: Round status depends on the round, not on failures

**Files:**
- Modify: `server-jarvis/src/harness/execution.ts:402-423` (`makerPrompt`)
- Test: `server-jarvis/src/harness/execution.test.ts`

**Interfaces:**
- Produces: `makerPrompt(manifest, round, failures, briefValues, instructions?, stateCard?)`. The sixth parameter is used from Task 7.

- [ ] **Step 1: Write the failing test** `makerPrompt never calls a later round the first round`. Call `makerPrompt(fixture, 2, [], defaults)` and assert the text does not contain `"this is the first round"` and does contain `"No failing checks were reported after round 1."`. For round 1 with no failures, assert the existing first-round sentence is still there.
- [ ] **Step 2: Run** `bun test src/harness/execution.test.ts -t "first round"`. Expected: FAIL.
- [ ] **Step 3: Implement.** Make `status` a function of `round`. Round 1 with no failures keeps the current sentence. Round N > 1 with no failures uses `No failing checks were reported after round ${round - 1}.`. Any failures keep `Latest sensor failures:`.
- [ ] **Step 4: Run** the same test. Expected: PASS. Then run all of `bun test src/harness/execution.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `fix(harness): stop telling later maker rounds they are the first round`.

---

## Phase 1: Route and time correctly (original steps 1 and 2, reframed)

### Task 2: Route by requested action, with an output-side fence

**Files:**
- Modify: `server-jarvis/src/harness/selector-gate.ts` (`decideWorkspaceRoute`, `isArtifactRequest`, `isSelectorWork`)
- Modify: `server-jarvis/src/harness/selector-loop.ts` (fence on `delivered()`)
- Test: `server-jarvis/src/harness/selector-route.test.ts`, `server-jarvis/src/harness/selector.test.ts`

**Interfaces:**
- Consumes: `RouteDecisionInput`, `RouteDecision`, `UnfinishedWork` (unchanged shapes).
- Produces: `RouteDecision.reason` values `"work_request" | "resume_unfinished" | "question" | "explicit_mode" | "read_only" | "new_objective"`.

- [ ] **Step 1: Write the table-driven failing test** `routes the December 6 prompts and controls`. It needs one row per case, with the expected `route` and `reason`:
  - the three saved December 6 prompts (copy them verbatim from the Night Shift fixture under `D:/jarvis-lab/Night-Shift`) → `selector`/`work_request`
  - "How do I build this?" → `direct`/`question`
  - "Explain why the build failed" → `direct`/`question`
  - "audit src/loader.py" → `selector`/`read_only`, with `readOnly: true`
  - an unrelated new request while work is unfinished → `selector`/`new_objective`
  - "continue" with unfinished work → `selector`/`resume_unfinished`
  - "continue" with no unfinished work → `direct`/`question`
- [ ] **Step 2: Write the failing fence test** `a write-shaped objective with no recorded write never ends success`. Script a worker that reports `Done D1: built the game` and records no write. Assert that `runSelectorLoop` returns `subtype: "partial"`, and never `success`.
- [ ] **Step 3: Run** `bun test src/harness/selector-route.test.ts src/harness/selector.test.ts`. Expected: both new tests FAIL.
- [ ] **Step 4: Implement the routing.** Route on action (produce, change, fix, build, write, run the checks) plus Session context, not on a word list alone. In `delivered()`, refuse success when `isArtifactRequest(request)` is true, the request is not read-only, and `paths.length === 0`. Refuse with `"No workspace write was recorded for a requested deliverable."`.
- [ ] **Step 5: Run** the same tests. Expected: PASS.
- [ ] **Step 6: Commit** `feat(harness): route work requests by action and fence write-shaped success without a write`.

### Task 3: Time limits that tell progress from a stall

**Files:**
- Modify: `server-jarvis/src/orchestration/turn-budget.ts`, `server-jarvis/src/stream-liveness.ts`, `server-jarvis/src/harness/inkling-maker.ts` (request deadline), `server-jarvis/src/harness/selector-model.ts`
- Test: `server-jarvis/src/orchestration/turn-budget.test.ts`, `server-jarvis/src/harness/inkling-maker.test.ts`

**Interfaces:**
- Produces: `type StopCause = "stalled_model" | "segment_budget" | "user_cancelled"`. It is carried on `SelectorLoopResult.code` (as `"turn_deadline"` → renamed `"segment_budget"`) and on maker failure codes.

- [ ] **Step 1: Write the virtual-clock failing test** `a slow prefill followed by a long streamed tool call executes once`. Use 89 s of prefill, then stream valid tool-call argument deltas for 120 s, with segment time left. Assert the tool executes exactly once and the result is not `stalled_model`.
- [ ] **Step 2: Write the control tests**, one per stop cause:
  - **Genuinely silent backend:** expect `stalled_model`.
  - **Heartbeats only:** expect `stalled_model`. Keepalives never count as progress.
  - **Expiry between headers and body:** expect `segment_budget`.
  - **User Stop:** expect `user_cancelled`.
- [ ] **Step 3: Run** `bun test src/orchestration/turn-budget.test.ts src/harness/inkling-maker.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 4: Implement separate deadlines.** Give connection and prefill, semantic progress (growing text or tool arguments) and the absolute segment deadline each their own deadline. Keep time reserved to record the outcome. Carry the cause through fetch, body reads, terminal frames and stored runs. The absolute turn deadline becomes the segment deadline, and Task 13 adds the outer session budget.
- [ ] **Step 5: Run** the same tests. Expected: PASS.
- [ ] **Step 6: Add a packaged-runtime regression** for a body-stream abort, where the generic error surfaced on December 6. Run it with the packaged Bun (`scripts/` release smoke with `-AllowChatError`) and record the outcome code.
- [ ] **Step 7: Commit** `fix(harness): distinguish a stalled model, a spent segment and a user stop`.

---

## Phase 2: The work ledger and state card (audit C, your point 3)

### Task 4: App-side file outlines

**Files:**
- Create: `server-jarvis/src/harness/file-outline.ts`
- Test: `server-jarvis/src/harness/file-outline.test.ts`

**Interfaces:**
- Produces: `interface OutlineEntry { label: string; from: number; to: number }` and `outlineFile(path: string, text: string): OutlineEntry[]` (at most 24 entries, 1-based inclusive line ranges).

- [ ] **Step 1: Write the failing tests:**
  - `outlines an html game`: the 82-line HTML fixture from Night Shift yields entries labelled `<head>`, `<style>`, `<script>`, plus each `function name` and `class Name` inside the script, with correct line ranges.
  - `outlines js, ts, css, py and rs`: one small fixture each. Expected labels: JS/TS `function x`, `class Y`, `const z = (...) =>`; CSS grouped top-level selectors; Python `def`/`class`; Rust `fn`/`struct`/`impl`.
  - `caps a 5,000-line file at 24 entries`, plus `falls back to 50-line windows for unknown types`.
- [ ] **Step 2: Run** `bun test src/harness/file-outline.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement `outlineFile`.** Use regex per extension (no parser dependency). An entry's `to` is the line before the next entry, or EOF. When there are more than 24 entries, keep the 24 largest spans in source order.
- [ ] **Step 4: Run** the same tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): outline workspace files for the work ledger`.

### Task 4b: Outlines for any repository, not just the game fixtures

Added 2026-12-08 at Ethan's request. Task 4 was tested only on the December 6 game files. It understands only `.html/.htm`, `.css`, `.js`, `.ts`, `.py` and `.rs`, and its JS/TS anchors miss interfaces, types, enums and React components. Everything else falls back to 50-line windows. The ledger outlines every file in any workspace, so the outliner must hold up on ordinary repositories.

**Files:**
- Modify: `server-jarvis/src/harness/file-outline.ts` (split per-language anchor rules into a table so each language is one entry)
- Create: `server-jarvis/src/harness/fixtures/outline/repo/` (snapshot copies of real files from THIS repository, never from other repositories), `server-jarvis/src/harness/fixtures/outline/langs/` (small synthetic samples for languages this repository lacks)
- Test: `server-jarvis/src/harness/file-outline.test.ts`

**Interfaces:**
- Produces: `outlineFile(path, text)` (unchanged signature) and `OUTLINE_LANGUAGES: ReadonlyArray<{ id: string; extensions: readonly string[] }>`, exported for the coverage test.

**Language table** (regex anchors, top-level plus one indentation level for class or impl members):

| id | extensions | anchors |
| --- | --- | --- |
| js | .js .jsx .mjs .cjs .ts .tsx .mts .cts | function / async function / generator; class; interface; type X =; enum; export default; `const|let X = (…) =>` and `= function`; React components (`function Foo(`, `const Foo = (` with a capitalised name); class methods |
| py | .py .pyi | def, async def, class (decorators attach to the next anchor) |
| rs | .rs | fn (all qualifiers), struct, enum, trait, impl, mod, macro_rules! |
| go | .go | func (incl. methods), type X struct / interface |
| jvm | .java .kt .kts .scala | class, interface, enum, record, object, fun, method signatures |
| cs | .cs | class, interface, struct, record, enum, namespace, method signatures |
| swift | .swift | class, struct, enum, protocol, extension, func |
| c | .c .h .cc .cpp .cxx .hpp .hh | column-0 function definitions, class, struct, namespace, `#pragma region` |
| rb | .rb | def, class, module |
| php | .php | function, class, interface, trait |
| shell | .sh .bash .zsh .ps1 .psm1 | function definitions |
| md | .md .mdx | headings `#` to `###` |
| data | .json .yaml .yml .toml | top-level keys / `[tables]` |
| sql | .sql | CREATE TABLE / VIEW / FUNCTION / PROCEDURE / INDEX |
| sfc | .vue .svelte .astro | `<template>`, `<script>`, `<style>` blocks, plus script anchors |
| css | .css .scss .sass .less | as Task 4 |
| html | .html .htm | as Task 4 |

A known type that yields no anchors falls back to 50-line windows (Task 4's deferred minor), so no file ever outlines to nothing.

- [ ] **Step 1: Write the failing tests:**
  - `outlines real files from this repository`. Snapshot one file per kind into `fixtures/outline/repo/`:
    - a server TypeScript module (`server-jarvis/src/harness/selector-loop.ts`)
    - a React `.tsx` component from `src-ui/src/features/sessions/`
    - a Rust file from `src-tauri/src/`
    - a Python script from `scripts/`
    - a `.ps1` script
    - a Markdown doc from `docs/`
    - `server-jarvis/package.json`
    - `src-tauri/Cargo.toml`

    For each, assert at least three specific labels you read from the snapshot (for example `function runSelectorLoop` for selector-loop.ts), plus the invariants below.
  - `outlines one synthetic sample per remaining language`: go, jvm, cs, swift, c, rb, php, sql, sfc, with exact labels and ranges.
  - `every language in OUTLINE_LANGUAGES has a fixture`: a coverage test that fails when a language is added without a sample.
  - `invariants hold for every fixture`, both game and repo:
    - 1 ≤ from ≤ to ≤ lines
    - entries ascending by `from`
    - at most 24 entries
    - no empty outline for a non-empty file
    - no entry longer than 120 characters in its label
- [ ] **Step 2: Run** `bun test src/harness/file-outline.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the table-driven anchors. Keep the Task 4 HTML/CSS behaviour and its tests unchanged.
- [ ] **Step 4: Run** the same tests, then `bun test src/harness`. Expected: PASS.
- [ ] **Step 5: Controller probe (not committed).** Run `outlineFile` read-only over every text file under 1 MB in the user's other local repositories (Versutus, Corvus, kalshi-build, wall-slayer). Report, per language:
  - the share of files with at least one non-window anchor
  - any invariant violation

  Treat violations as review findings. No file content from those repositories is copied or committed.
- [ ] **Step 6: Commit** `feat(harness): outline files across common languages, not just the game fixtures`.

### Task 5: The ledger model and the state card

**Files:**
- Create: `server-jarvis/src/harness/work-ledger.ts`
- Test: `server-jarvis/src/harness/work-ledger.test.ts`

**Interfaces:**
- Consumes: `outlineFile`, `OutlineEntry` (Task 4); `Deliverable` and `applyReport` (`selector-gate.ts`); `RequirementState` and `ReceiptOutcome` (`selector-contract.ts`).
- Produces:
  ```ts
  interface SeenRange { from: number; to: number; sha256: string; boundary: string }
  interface LedgerFile { path: string; lines: number; sha256: string; outline: OutlineEntry[]; seen: SeenRange[]; written: boolean; changedOutside: boolean }
  interface FailedAttempt { tool: string; path: string | null; reason: string; count: number; boundary: string }
  interface LedgerCheck { id: string; outcome: ReceiptOutcome; excerpt: string; fingerprint: string | null; boundary: string }
  interface LedgerRequirement { id: string; text: string; state: RequirementState; evidence: string | null }
  interface LedgerBlocker { kind: "approval_denied" | "tool_unavailable" | "backend_unavailable"; detail: string; boundary: string }
  interface WorkLedger {
    version: 2; workId: string; sessionId: string; objective: string; workspace: string;
    requirements: LedgerRequirement[]; deliverables: Deliverable[]; files: LedgerFile[];
    failedAttempts: FailedAttempt[]; checks: LedgerCheck[]; blockers: LedgerBlocker[];
    lastReport: string | null; nextAction: string | null; ambiguousClaims: number;
    segment: number; attachment: number; round: number;
    usage: { requests: number; toolCalls: number; promptTokens: number | null; completionTokens: number | null };
  }
  interface StateCardBudget { segmentsLeft: number; segmentMsLeft: number; sessionMsLeft: number; attachmentsLeft?: number }
  createLedger(input: { workId: string; sessionId: string; objective: string; workspace: string }): WorkLedger
  boundaryLabel(ledger: WorkLedger): string                       // "s2·a1·r3"
  observeFile(ledger, input: { path: string; text: string }): WorkLedger
  recordRead(ledger, input: { path: string; sha256: string; from: number; to: number }): WorkLedger
  recordWrite(ledger, input: { path: string; text: string }): WorkLedger
  recordFailedAttempt(ledger, input: { tool: string; path: string | null; reason: string }): WorkLedger
  recordCheck(ledger, check: Omit<LedgerCheck, "boundary">): WorkLedger
  recordBlocker(ledger, blocker: Omit<LedgerBlocker, "boundary">): WorkLedger
  applyMakerReport(ledger, narrative: string | undefined): WorkLedger
  setRequirements(ledger, requirements: LedgerRequirement[]): WorkLedger
  setModelNext(ledger, next: string): WorkLedger
  ledgerProgress(before: WorkLedger, after: WorkLedger): { progressed: boolean; reasons: string[] }
  renderStateCard(ledger, options: { audience: "maker" | "selector" | "review"; budget: StateCardBudget }): string
  ```
  All functions are pure and return a new ledger.

- [ ] **Step 1: Write the failing tests:**
  - `recordWrite invalidates seen ranges at the old hash` and `observeFile with a new hash and no write marks changedOutside`. These cover Review Focus 2.
  - `recordFailedAttempt deduplicates by tool, path and reason and counts`.
  - `applyMakerReport merges by deliverable id and never reopens a done item from a later partial report`.
  - `ledgerProgress`:
    - true for a new written hash, an improved requirement state, or a new passing check
    - false for reads only
    - false for a rewrite back to an earlier hash
    - false for an unchanged failing check
  - `renderStateCard maker audience matches the golden card`. The expected text is below.
  - `renderStateCard stays under cap for 500 files and long reports`. Review Focus 5: maker ≤ 10,000 characters, selector and review ≤ 6,000. Truncation drops in this order: older green checks collapsed to one line, untouched-file outlines, older failed attempts, then path overflow `and N more`. Unresolved requirements, the latest failure, the model's next step and the budget line are never dropped.
  - `model text is labelled as the model's`: `Last report (yours, s1·a1·r3):` and `Next (yours):`.
- [ ] **Step 2: Run** `bun test src/harness/work-ledger.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Golden maker card format (line order is fixed; omit empty sections):
  ```text
  Objective: <objective, capped at 600 chars>
  Requirements:
    R1 <text> . PASS (<evidence>)
    R2 <text> . FAIL (<excerpt>)
    R3 <text> . UNVERIFIED
  Files you have worked on (current version):
    <path>  <lines> lines  <sha8>  outline: <label> L<from>-<to> · ...
      You last saw lines <from>-<to> at this version (<boundary>).   | Changed outside this run since you read it.
  Tried and failed: <tool> <path> (<reason>, <count>x)
  Checks: <id> <outcome> <excerpt>
  Blocked by: <kind>: <detail>
  Last report (yours, <boundary>): "<lastReport, capped at 800 chars>"
  Next (yours): <nextAction>
  Budget: segment <segment> · <segmentsLeft> segments left · <m> min left in segment · <m> min left in session[ · <attachmentsLeft> attachments left]
  ```
  Selector and review audiences omit outlines and seen ranges, and keep at most one line per file.
- [ ] **Step 4: Run** the same tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): add the work ledger and its state card`.

### Task 6: Feed the ledger from app-observed events

**Files:**
- Modify: `server-jarvis/src/harness/chat-selector.ts` (owns the ledger for the segment), `server-jarvis/src/harness/maker-tools.ts` (read ranges and failed attempts), `server-jarvis/src/harness/inkling-maker.ts` (tool_result activity carries the range)
- Test: `server-jarvis/src/harness/selector-checkpoints.test.ts`, `server-jarvis/src/harness/selector.test.ts`

**Interfaces:**
- Consumes: Task 5 functions.
- Produces: `ChatSelectorInput.ledger?: WorkLedger` (in) and `SelectorLoopResult.ledger?: WorkLedger` (out). The activity event `tool_result` gains `range?: { from: number; to: number; sha256: string }` for `read_file`.

- [ ] **Step 1: Write the failing tests:**
  - **`a scripted segment fills the ledger from receipts`.** Script a worker that reads `index.html` lines 1–80, makes a failed `multi_edit` (no exact match), writes `index.html`, then runs a browser check that fails. Assert the returned ledger has:
    - `index.html` with the new hash, `written: true` and an outline
    - the seen range cleared by the write
    - one `FailedAttempt` `{ tool: "multi_edit", reason: "no exact match" }`
    - a `LedgerCheck` for `browser_interaction` with outcome `fail`
    - requirements from `evaluateContract`
  - **`an outside edit between segments is detected`** (Review Focus 2). Persist a ledger, change the file on disk, start the next segment, and assert `changedOutside: true` and no PASS evidence for that file.
  - **`a denied write records an approval_denied blocker`.**
- [ ] **Step 2: Run** `bun test src/harness/selector.test.ts src/harness/selector-checkpoints.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the wiring.** Hook these existing events: `onWriteSettled` → `recordWrite` (read the settled file from disk); read `tool_result` with range → `recordRead`; a `multi_edit`/`edit_file` failure, a truncated generation or an invalid action → `recordFailedAttempt`; `recordCheck` → `recordCheck`; `write_block` → `recordBlocker`; each attachment's narrative → `applyMakerReport`. At segment start, re-hash every ledger file against the disk with `observeFile`.
- [ ] **Step 4: Run** the same tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): record reads, writes, failed attempts and checks in the work ledger`.

### Task 7: The state card replaces every handoff, every round

**Files:**
- Modify: `server-jarvis/src/harness/selector-loop.ts` (`handoff()`, brief assembly, snapshot), `server-jarvis/src/harness/engine.ts` (per-round card), `server-jarvis/src/harness/execution.ts` (`makerPrompt`, `runMaker`), `server-jarvis/src/harness/selector-handoff.ts` (keep only `renderSensorEvidence`)
- Test: `server-jarvis/src/harness/selector.test.ts`, `server-jarvis/src/harness/engine.test.ts`, `server-jarvis/src/harness/selector-handoff-recovery.test.ts`

**Interfaces:**
- Consumes: `renderStateCard` (Task 5), `makerPrompt(..., stateCard?)` (Task 1).
- Produces:
  - `EngineInput.stateCard?: () => string`, evaluated once per round.
  - `HarnessControllerInput["runMaker"]` input gains `stateCard?: string`.
  - The selector snapshot becomes `Request` + `renderStateCard(ledger, { audience: "selector" })` + eligible choices.
  - The maker brief becomes role guide + `REPORT_GUIDE` + request. The card is injected per round by `makerPrompt`, after the guides and before the round line.

- [ ] **Step 1: Write the failing tests:**
  - **`round 2 sees round 1's report, writes and failed edit`.** The engine runs two rounds with a stub maker. Assert the round 2 prompt contains round 1's `Last report (yours`, the written path with its outline, and the failed attempt.
  - **`the second attachment sees what the first one read`.** Assert the maker brief for attachment 2 contains `You last saw lines`.
  - **`renderSelectorSnapshot and renderMakerHandoff are gone`.** A compile-level check: `selector-handoff.ts` exports only `renderSensorEvidence`.
- [ ] **Step 2: Run** `bun test src/harness/engine.test.ts src/harness/selector.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Remove `renderSelectorSnapshot`/`renderMakerHandoff`, and update their tests to assert the equivalent card lines.
- [ ] **Step 4: Run** `bun test src/harness`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): give every maker round and selection the current state card`.

### Task 8: Persist the ledger, resume from it, and stop duplicate writes

**Files:**
- Modify: `server-jarvis/src/harness/selector-checkpoints.ts` (schema, `saveLedger`/`loadLedger`, `resumeWorkWrite`, legacy recovery), `server-jarvis/src/index.ts:2535-2545` (resume path), `server-jarvis/src/harness/chat-selector.ts:365-425` (handoff record → ledger)
- Test: `server-jarvis/src/harness/selector-checkpoints.test.ts`, `server-jarvis/src/harness/selector-handoff-recovery.test.ts`

**Interfaces:**
- Consumes: `WorkLedger` (Task 5).
- Produces:
  - `saveLedger(ledger: WorkLedger, dbPath?: string): void`
  - `loadLedger(workId: string, dbPath?: string): WorkLedger | undefined`. Lazily migrates a `selector_work_handoff` v1 row through `ledgerFromHandoffV1(handoff: WorkHandoff): WorkLedger`.
  - `resumeWorkWrite` keeps its signature and return type. Ownership moves to a new table `selector_work_files(work_id TEXT, path TEXT, sha256 TEXT, PRIMARY KEY (work_id, path))` with exact path matching.
  - New table: `selector_work_ledger(work_id TEXT PRIMARY KEY, session_id TEXT, workspace TEXT, version INTEGER, payload_json TEXT, updated_at TEXT)`.

- [ ] **Step 1: Write the failing tests:**
  - **`resumeWorkWrite matches paths exactly`.** A row owning `src/data.js` must not make `a.js` read as `different_work`. This reproduces the current `LIKE '%path%'` bug.
  - **`a partial ledger keeps done deliverables and the model's next step`.** This replaces `completed: []` and the templated `nextAction`.
  - **`resume after restart reuses an applied write with no second approval`** (Review Focus 3). Save the ledger after write 1, then simulate a process restart (new DB handle). Resume with "continue" and assert:
    - `resumeWorkWrite` returns `already_applied` for the same hash
    - `requestApproval` is not called for it
    - the card lists the file as written
  - **`a legacy session with files but no journal recovers only what inspection proves`.** This wires `recoverLegacyWorkspace`.
  - **`a resumed turn starts from the ledger, not from a concatenated message`.** The selector receives the original objective as the request and the card as state. The user's "continue" appears only as `Resume note:`.
- [ ] **Step 2: Run** `bun test src/harness/selector-checkpoints.test.ts src/harness/selector-handoff-recovery.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Migrate the schema through `migrateSelectorJournal` (bump `JOURNAL_VERSION`).
  - In `index.ts`, load the ledger for `resume_unfinished`. Pass it to the selector, and drop the `selectorMessage` concatenation of `nextAction`/`missing`.
  - Call `resumeWorkWrite` from the `onWriteIntent` hook to skip already-applied writes.
  - Have `projectWorkHandoff` render from the ledger.
- [ ] **Step 4: Run** `bun test src/harness`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): persist the work ledger and resume from it without repeating writes`.

### Task 9: Read ranges the model can trust, and no duplicate pages in one conversation

**Files:**
- Modify: `server-jarvis/src/tool-result-truncation.ts`, `server-jarvis/src/filesystem-bundle.ts` (`read_file` page metadata), `server-jarvis/src/harness/inkling-maker.ts` (`readFileContext`, duplicate detection)
- Test: `server-jarvis/src/filesystem-bundle.test.ts`, `server-jarvis/src/harness/inkling-maker.test.ts`

**Interfaces:**
- Produces: `read_file` output ends with the machine line `[lines <from>-<to> of <total> · sha <sha8> · next offset <n|none>]`, computed from the lines actually returned after truncation.

- [ ] **Step 1: Write the failing tests:**
  - **`consecutive pages of the recorded fixture cover every line without a gap`.** Replay the 82-line HTML and 294-line CSS fixtures with the December 6 offsets and caps. The union of returned ranges must equal the requested lines, and each `next offset` must be correct.
  - **`an identical page in the same conversation returns a short note`.** For the same path, range and hash, return `Unchanged: you received lines <from>-<to> of <path> (sha <sha8>) earlier in this conversation.`. A different hash or range returns content.
  - **`a page after compaction is served in full`.** The note is used only while the earlier result is still in the message list.
- [ ] **Step 2: Run** `bun test src/filesystem-bundle.test.ts src/harness/inkling-maker.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Size the page to its context allowance before generic output truncation. Track pages supplied per conversation.
- [ ] **Step 4: Run** the same tests. Expected: PASS.
- [ ] **Step 5: Commit** `fix(tools): report exact read ranges and skip duplicate pages within a conversation`.

### Task 10: Experiment: one maker conversation per attachment

**Files:**
- Modify: `server-jarvis/src/harness/inkling-maker.ts`, `server-jarvis/src/harness/execution.ts`, `server-jarvis/src/harness/selector-flags.ts`
- Test: `server-jarvis/src/harness/inkling-maker.test.ts`

**Interfaces:**
- Produces: the flag `continueConversation` (env `JARVIS_MAKER_CONTINUE_CONVERSATION`, default `"0"`). When on, round N+1 appends `[Round N+1] <state card>` to round N's messages instead of starting fresh. When the estimated prompt passes 70% of the server context (`/props` `n_ctx`, characters ÷ 4), the history is compacted to system + latest card.

- [ ] **Step 1: Write the failing tests:**
  - `with the flag, round 2 reuses round 1's messages and appends the card`.
  - `past 70% of context, history compacts to system plus card`.
  - `with the flag off, behaviour is unchanged`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** behind the flag.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): optional single maker conversation per attachment`. The default flips only on the Task 25 A/B result.

---

## Phase 3: Segment review: the model sees the state and chooses (audit B, your point 2)

### Task 11: Segment review request and parser

**Files:**
- Create: `server-jarvis/src/harness/segment-review.ts`
- Test: `server-jarvis/src/harness/segment-review.test.ts`

**Interfaces:**
- Consumes: `renderStateCard` (Task 5), `LOCAL_HARNESS_PREFIX` and the request shape of `requestHarnessChoice` (`selector-model.ts`).
- Produces:
  ```ts
  type SegmentReview =
    | { decision: "continue"; next: string; why: string }
    | { decision: "done"; evidence: string[] }
    | { decision: "blocked"; kind: "approval" | "missing_tool" | "ambiguous_request" | "external"; needs_user: string };
  const SEGMENT_REVIEW_SYSTEM: string
  interface SegmentReviewRequest { url: string; model: string; card: string; gate: string; signal: AbortSignal; fetch?: typeof fetch; session_id?: string; run_id?: string; onUsage?: ChoiceRequest["onUsage"] }
  requestSegmentReview(input: SegmentReviewRequest): Promise<string>
  parseSegmentReview(raw: string): SegmentReview | undefined
  ```
- [ ] **Step 1: Write the failing tests:**
  - `parses each decision`.
  - `rejects a continue without next, a done without evidence, and an unknown blocked kind`.
  - `the request uses a fixed system prefix, thinking off, a JSON schema response format, and a 400-token cap`. Assert the fetch body.
  - `an empty or length-limited reply is undefined, not an exception`.
- [ ] **Step 2: Run** `bun test src/harness/segment-review.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Follow `requestHarnessChoice` exactly for transport, inference-attempt recording and usage. `SEGMENT_REVIEW_SYSTEM` is the prefix, then: `"You are reviewing your own unfinished work. Read the state card and the gate verdict. Reply with one JSON object: continue with one concrete next action, done with the evidence lines, or blocked only when the user must act."`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): add the segment review call`.

### Task 12: The app decides what a review may do

**Files:**
- Modify: `server-jarvis/src/harness/segment-review.ts`
- Test: `server-jarvis/src/harness/segment-review.test.ts`

**Interfaces:**
- Produces: `acceptReview(review: SegmentReview | undefined, ledger: WorkLedger, gate: { ok: true } | { ok: false; refusal: string }): { action: "deliver" } | { action: "continue"; next: string; refusal?: string } | { action: "stop_blocked"; needs_user: string; kind: string }`.

- [ ] **Step 1: Write the failing tests**, one per rule:
  - **Done:** `done is delivered only when the gate passed`. Otherwise it becomes continue, with refusal = gate refusal.
  - **Approval:** `blocked approval needs an approval_denied blocker in the ledger`.
  - **Missing tool:** `blocked missing_tool needs a tool_unavailable blocker`.
  - **External:** `blocked external needs a backend_unavailable blocker`.
  - **Ambiguity (Review Focus 4):** `blocked ambiguous_request is accepted once, and only before any requirement is verified`, and `the second ambiguity claim is refused and work continues`. Track the count with `ledger.ambiguousClaims`.
  - **Invalid review:** `an undefined review continues with the ledger's nextAction or, failing that, the first unresolved requirement`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `acceptReview`. On `continue`, call `setModelNext(ledger, next)` so the model's step persists.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): let the gate and ledger decide what a segment review can end`.

---

## Phase 4: Work sessions: run to completion (audit A, your point 1)

### Task 13: Work-session limits in config

**Files:**
- Modify: `server-jarvis/src/config.ts:548` (`OrchestratorConfig`), defaults near `config.ts:930`
- Test: `server-jarvis/src/config.test.ts`

**Interfaces:**
- Produces: `OrchestratorConfig.work_session?: { max_wall_ms: number; max_segments: number; no_progress_segments: number; segment_ms: number; max_tokens: number | null }`, with defaults 3,600,000 / 8 / 2 / 900,000 / null.
- Produces: `interface WorkSessionLimits { maxWallMs: number; maxSegments: number; noProgressSegments: number; segmentMs: number; maxTokens: number | null }`, declared in `server-jarvis/src/harness/work-session-limits.ts` and re-exported by Task 14's `work-session.ts`.
- Produces: `resolveWorkSessionLimits(cfg: JarvisConfig): WorkSessionLimits`, in the same file.

- [ ] **Step 1: Write the failing tests:**
  - `defaults resolve when the block is absent`.
  - `a blank or zero saved field keeps the default`. This is the deep-merge blank-clobber trap from July.
  - `values are clamped`: `max_wall_ms` 300,000–14,400,000; `max_segments` 1–24; `no_progress_segments` 1–6; `segment_ms` 300,000–1,800,000.
- [ ] **Step 2: Run** `bun test src/config.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(config): add work-session limits`.

### Task 14: The work-session loop

**Files:**
- Create: `server-jarvis/src/harness/work-session.ts`
- Modify: `server-jarvis/src/harness/selector-loop.ts` (export the stop classification)
- Test: `server-jarvis/src/harness/work-session.test.ts`

**Interfaces:**
- Consumes: `WorkLedger`, `ledgerProgress`, `renderStateCard` (Task 5); `requestSegmentReview`, `parseSegmentReview`, `acceptReview` (Tasks 11–12); `SelectorLoopResult`.
- Produces:
  ```ts
  // WorkSessionLimits comes from Task 13 (work-session-limits.ts)
  type WorkSessionCode = "gate_passed" | "user_blocked" | "no_progress" | "session_budget" | "cancelled";
  interface WorkSegmentFrame { type: "work_segment"; segment: number; phase: "start" | "review" | "end"; reason?: string; next?: string; session_ms_left: number }
  interface WorkSessionInput {
    ledger: WorkLedger; limits: WorkSessionLimits; signal: AbortSignal; now?: () => number;
    runSegment(input: { ledger: WorkLedger; segment: number; deadlineAt: number }): Promise<{ result: SelectorLoopResult; ledger: WorkLedger }>;
    review(input: { card: string; gate: string }): Promise<string>;
    gate(ledger: WorkLedger): Promise<{ ok: true } | { ok: false; refusal: string }>;
    saveLedger(ledger: WorkLedger): void;
    onFrame?(frame: WorkSegmentFrame): Promise<void> | void;
    superseded?(): boolean;
  }
  type WorkSessionResult = { kind: "direct" } | { kind: "done"; subtype: "success" | "partial"; code: WorkSessionCode; text: string; ledger: WorkLedger };
  runWorkSession(input: WorkSessionInput): Promise<WorkSessionResult>
  // selector-loop.ts
  const USER_BLOCKING_STOPS: ReadonlySet<string>   // "write_denied", "cancelled"
  ```
- [ ] **Step 1: Write the failing tests**, scripted with a fake clock:
  - **`a segment that ends on segment_budget with progress starts the next segment without user input`.** Expect two `runSegment` calls, one review between them, and the final result `success`/`gate_passed`.
  - **`each non-user selector exit continues`.** Parameterise over `segment_budget`, `finalization`, `attachment_cap`, `invalid_choice`, `completion_refused`, `missing_deliverable`, `attachment_abandoned`, and a non-outage `selector_failed`.
  - **`write_denied and cancelled end immediately`** with `user_blocked` and `cancelled`.
  - **`two segments without ledger progress end no_progress`.** Reads only, with a rewrite to the same hash.
  - **`the session wall and segment cap end session_budget`.** Same for `maxTokens` when set.
  - **`a backend outage retries one segment, then ends user_blocked with an external blocker`.**
  - **`the gate passing mid-segment delivers at once`.** No review call is made.
  - **`a superseding user message stops at the next boundary and saves the ledger`** (Review Focus 1).
  - **`the ledger is saved after every segment and every review`.**
- [ ] **Step 2: Run** `bun test src/harness/work-session.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the loop.** The segment deadline is `min(now + segmentMs, sessionStart + maxWallMs)`. Review only when a segment ends without success and without a user-blocking stop. A failed review (undefined after one correction) continues, per Task 12. Increment `ledger.segment` before each segment. Emit a `work_segment` frame at start, review and end.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): run selector work as segments until the gate passes or the user must act`.

### Task 15: Wire work sessions into chat, the stream and the Session UI

**Files:**
- Modify: `server-jarvis/src/index.ts:2525-2620` (replace the single `runChatHarnessSelector` call), `server-jarvis/src/harness/chat-selector.ts` (accepts and returns the ledger), `server-jarvis/src/harness/selector-transcript.ts` (forward `work_segment`)
- Modify: `src-ui/src/features/sessions/useSessionTurn.ts` (handle `work_segment`), the Session turn renderer that shows selector activity (segment divider plus the "Next (yours)" line)
- Test: `server-jarvis/src/harness/selector.test.ts` (through the chat endpoint), `src-ui/src/features/sessions/SessionsPage.work-segments.test.tsx` (new, beside `SessionsPage.activity.test.tsx`)

**Interfaces:**
- Consumes: `runWorkSession` (Task 14), `resolveWorkSessionLimits` (Task 13), `loadLedger`/`saveLedger` (Task 8).
- Produces: one SSE stream per work session, with each segment's frames inside it, one terminal event and one persisted assistant answer. The final text includes `Stop: <WorkSessionCode>` and, on a partial result, the review audience card.

- [ ] **Step 1: Write the failing tests:**
  - **`a scripted two-segment build through the chat endpoint`.** Segment 1 ends on `segment_budget` with a written file. The review says continue. Segment 2 passes the browser gate. Assert:
    - two `work_segment` start frames
    - one terminal event with subtype `success`
    - one persisted answer
    - `extendForLocalModelWarmup` never pushed a segment past `segment_ms`
  - **UI: `a work_segment frame renders a divider with the segment number and the model's next step, and the turn stays live across segments`.**
- [ ] **Step 2: Run** the server and UI tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Each segment gets a fresh `TurnBudget` from `createTurnBudget` with `turn_ms = segment_ms`.
  - The existing productive-progress extensions (`index.ts:2597-2602`) and the browser repair grant apply within a segment.
  - Keep `recordMemoryTerminal` and `session.finish` once, at the end.
- [ ] **Step 4: Run** the same tests. Expected: PASS.
- [ ] **Step 5: Prove a 60-minute stream survives the real chain.** Run a packaged desktop smoke with a stub llama server that streams for 65 minutes with heartbeats, through the native proxy and the webview. Record it under `D:/jarvis-lab/work-session-smoke`. Expected: one terminal event, no proxy or client timeout. Bun `idleTimeout` is 0 (`index.ts:7829`). Confirm the native proxy and `useSessionTurn` have no lower cap.
- [ ] **Step 6: Commit** `feat(harness): run local work sessions through chat with segment dividers`.

---

## Phase 5: Recover from oversized generations (original step 4)

### Task 16: A truncated generation becomes a smaller valid edit

**Files:**
- Modify: `server-jarvis/src/local-generation.ts`, `server-jarvis/src/harness/inkling-maker.ts`, the Direct tool loop in `server-jarvis/src/index.ts`
- Test: `server-jarvis/src/harness/inkling-maker.test.ts`, `server-jarvis/src/local-generation.test.ts`

**Interfaces:**
- Consumes: `recordFailedAttempt` (Task 5).
- Produces: a length-limited response yields `FailedAttempt { tool: "<attempted tool>", reason: "generation cut off at <n> tokens" }`. The next request carries `Your last reply was cut off before a valid action. Last confirmed effect: <…>. Make one smaller, independently valid edit now.`

- [ ] **Step 1: Write the failing tests:**
  - **`a finish_reason length reply discards partial tool arguments and asks for a smaller edit`.**
  - **`a second cut-off with no new effect ends the attachment with the checkpoint`.** It must not loop.
  - **`the configured completion cap is unchanged`.** This is the control.
  - **Inspection loops, on both Direct and selector paths:**
    - `a worker that rereads CSS while the engine file is missing gets one redirect naming the missing deliverable`
    - `a worker that legitimately needs distinct pages gets none`
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The redirect fires when the ledger shows two consecutive model requests with only reads of already-seen ranges at the current hash, and at least one requirement still open.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `fix(harness): recover from cut-off generations and redirect repeated inspection`.

---

## Phase 6: Code Mode for every agent loop (audit D, your point 4)

### Task 17: A general sandbox with async host calls and a wall budget

**Files:**
- Create: `server-jarvis/src/code-mode/sandbox.ts`, `server-jarvis/src/code-mode/sandbox-worker.ts` (moved from `harness/`, generalized)
- Modify: `server-jarvis/src/harness/sandbox.ts` (becomes an adapter that keeps `runScript(code, api, caps)` for the harness API)
- Test: `server-jarvis/src/code-mode/sandbox.test.ts`, the existing `server-jarvis/src/harness/sandbox.test.ts`, `server-jarvis/src/harness/selector-bundle.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type HostDispatch = (method: string, args: unknown[]) => Promise<unknown>;
  interface ScriptCaps { cpu_ms?: number; mem_mb?: number; wall_deadline_at: () => number; prelude?: string }
  type ScriptResult = { ok: boolean; value?: unknown; error?: string };
  runSandboxedScript(code: string, dispatch: HostDispatch, caps: ScriptCaps): Promise<ScriptResult>
  ```
  - `cpu_ms` (default 2,000) counts only time spent inside QuickJS.
  - `wall_deadline_at` is live, so an approval pause moves it, the same way `liveDeadlineAt` does.
  - Host calls may await.
- [ ] **Step 1: Write the failing tests:**
  - **`a host call that awaits 5 seconds does not count against cpu_ms`.**
  - **`an infinite loop stops at cpu_ms`.**
  - **`the wall deadline stops a script waiting on a host call`.**
  - **`moving wall_deadline_at during a host call extends the run`.** This models an approval wait.
  - **`the harness adapter's existing tests still pass`.**
  - **`the bundled server includes the worker and the wasm`.** This extends `selector-bundle.test.ts`.
- [ ] **Step 2: Run** `bun test src/code-mode src/harness/sandbox.test.ts src/harness/selector-bundle.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The worker blocks on `Atomics.wait` per call, the host resolves `dispatch` asynchronously, and the result is posted back before `Atomics.notify`. CPU accounting pauses while blocked.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(code-mode): general QuickJS sandbox with async host calls and separate cpu and wall budgets`.

### Task 18: The `ws` API and the `run_code` tool

**Files:**
- Create: `server-jarvis/src/code-mode/ws-api.ts`, `server-jarvis/src/code-mode/run-code.ts`, `server-jarvis/src/code-mode/helper-types.ts` (types only; Task 20 implements them)
- Test: `server-jarvis/src/code-mode/run-code.test.ts`

**Interfaces:**
- Consumes: `runSandboxedScript` (Task 17), `OutlineEntry` (Task 4).
- Produces:
  ```ts
  // helper-types.ts
  interface HelperSummary { name: string; signature: string; doc: string; version: number; quarantined: boolean }
  interface HelperLibrary { list(): HelperSummary[]; source(name: string): string | undefined; define(input: { name: string; source: string; doc: string }): { ok: true; version: number } | { ok: false; error: string }; recordFailure(name: string): void }
  // ws-api.ts and run-code.ts
  type ToolInvoker = (name: string, args: Record<string, unknown>) => Promise<{ ok: boolean; output: string }>;
  const CODE_MODE_TOOLS: readonly string[]  // read_file, list_directory, glob, grep, edit_file, multi_edit, write_file, git_metadata, git_diff, git_log, run_sensors
  type WsMethod = "read" | "list" | "glob" | "grep" | "edit" | "multiEdit" | "write" | "gitStatus" | "gitDiff" | "gitLog" | "check" | "outline";
  buildWsPrelude(available: ReadonlySet<string>, helpers: HelperSummary[]): string
  interface RunCodeOptions { invoke: ToolInvoker; available: ReadonlySet<string>; outline?: (path: string) => OutlineEntry[]; helpers?: HelperLibrary; wallDeadlineAt: () => number; outputMaxChars?: number /* default 6000 */ }
  interface RunCodeResult { ok: boolean; value?: unknown; error?: string; calls: Array<{ tool: string; ok: boolean; path?: string }>; stopped_at?: number }
  createRunCodeTool(options: RunCodeOptions): { definition: ToolDefinition; execute(args: Record<string, unknown>): Promise<{ ok: boolean; output: string }> }
  ```
  - `ws` methods map one-to-one to tools: `read`→`read_file`, `list`→`list_directory`, `glob`, `grep`, `edit`→`edit_file`, `multiEdit`→`multi_edit`, `write`→`write_file`, `git*`→`git_*`, `check`→`run_sensors`. `outline` is app-side.
  - A method is defined only when its tool is in `available`.
  - A failed call throws `WsError(tool, output)`. Its message carries the tool output, capped at 1,000 characters.
  - The script's return value is JSON-serialised and capped at `outputMaxChars` with `[run_code output truncated]`.
- [ ] **Step 1: Write the failing tests:**
  - **`one script does a grep and a ranged read in one call`.** Assert 2 `invoke` calls and that only the returned value is in the output.
  - **`a read-only available set exposes no write methods`.** Expect `ws.write` to be undefined.
  - **`a throw after two edits reports both effects and stopped_at 3`.**
  - **`every call goes through invoke`.** The sandbox has no `fetch`, `require`, `Bun`, `process` or filesystem globals.
  - **`output over 6,000 characters is truncated with the marker`.**
  - **`the definition documents the ws methods available to this loop`.** The description lists only available methods, each with a one-line signature.
- [ ] **Step 2: Run** `bun test src/code-mode/run-code.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(code-mode): add the ws API and run_code tool`.

### Task 19: Register `run_code` in every loop, through each loop's own wrappers

**Files:**
- Modify: `server-jarvis/src/harness/maker-tools.ts` (invoker = the wrapped `HarnessMakerTool` executors, so scratch-path refusal, read-only refusal, approvals, write intents and `writtenPaths` all apply)
- Modify: `server-jarvis/src/harness/inkling-maker.ts:172` (`MUTATING_TOOLS` includes `run_code` when its available set has a mutating tool)
- Modify: `server-jarvis/src/index.ts:552-566` (chat runtime: register `run_code` with invoker `runtime.execute(call, ctx)` for the Direct loop)
- Modify: `server-jarvis/src/orchestration/pipeline.ts` (executor tool set) and `server-jarvis/src/tool-capabilities.ts` (`run_code` capability: mutating when its set mutates; read-only profile when built read-only)
- Modify: `server-jarvis/src/harness/selector-flags.ts`, plus `config.ts` `tools.code_mode: "off" | "on"` (default `"off"`; env `JARVIS_CODE_MODE`)
- Test: `server-jarvis/src/harness/maker-tools.test.ts` (new), `server-jarvis/src/orchestration/pipeline-code-mode.test.ts` (new), `server-jarvis/src/tool-capabilities.test.ts`

**Interfaces:**
- Consumes: `createRunCodeTool`, `CODE_MODE_TOOLS` (Task 18).
- Produces: each loop gets `run_code` whose `available` equals that loop's own allowed tools ∩ `CODE_MODE_TOOLS`.

- [ ] **Step 1: Write the failing tests:**
  - **`a maker run_code write asks approval and records the write intent exactly like write_file`.**
  - **`a read-only harness round's run_code cannot write`.**
  - **`a scratch probe path written from run_code is refused`.**
  - **`the Direct loop and the orchestrator executor list run_code when code mode is on and not when off`.**
  - **`getToolsForMode read-only modes include run_code only in its read-only form`.**
  - **`the text-tool protocol instructions describe run_code for local models`.**
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bun test src/harness src/orchestration src/tool-capabilities.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(code-mode): offer run_code in the maker, Direct and executor loops`.

### Task 20: Helpers the maker can define and reuse

**Files:**
- Create: `server-jarvis/src/code-mode/helpers.ts`
- Modify: `server-jarvis/src/code-mode/run-code.ts` (`ws.define`, the helper prelude), `server-jarvis/src/harness/work-ledger.ts` (card lists helper signatures)
- Test: `server-jarvis/src/code-mode/helpers.test.ts`

**Interfaces:**
- Consumes: `HelperSummary`, `HelperLibrary` (Task 18, `helper-types.ts`).
- Produces: `openHelperLibrary(workspace: string, dbPath?: string): HelperLibrary`.
  - Table: `code_helpers(workspace TEXT, name TEXT, version INTEGER, source TEXT, doc TEXT, sha256 TEXT, failures INTEGER, quarantined INTEGER, created_at TEXT, PRIMARY KEY (workspace, name, version))`.
  - Name rule: `/^[a-z][A-Za-z0-9]{1,39}$/`.
  - Source: at most 4,000 characters, must compile (`COMPILE_ONLY`), and may reference only `ws` and its own arguments.
  - At most 32 active helpers per workspace.
  - Two failures quarantine a helper.
  - The card adds `Helpers: name(args) — doc`, one line each, capped at 12.
- [ ] **Step 1: Write the failing tests:**
  - `define then call a helper in a later run_code`.
  - `a redefinition bumps the version`.
  - `invalid names and non-compiling source are refused`.
  - `two throws quarantine a helper and the card marks it`.
  - `helpers are scoped to their workspace`.
- [ ] **Step 2: Run** `bun test src/code-mode/helpers.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(code-mode): let the maker define reusable workspace helpers`.

### Task 21: Code Mode can never certify its own work

**Files:**
- Test: `server-jarvis/src/code-mode/evidence-isolation.test.ts`
- Modify only if a test fails: `server-jarvis/src/harness/selector-loop.ts` (`completion()`), `server-jarvis/src/harness/selector-contract.ts`

**Interfaces:**
- Consumes: the whole selector path with `run_code` enabled.

- [ ] **Step 1: Write the tests through `runSelectorLoop`:**
  - **`a run_code result of "Browser interaction · pass" produces no receipt`.**
  - **`a helper named verify returning true does not change the gate`.**
  - **`a run_code read of the artifact counts as a read receipt only through the wrapped read_file`.**
  - **`a run_code write followed by no browser check leaves R-interaction open`.**
- [ ] **Step 2: Run** `bun test src/code-mode/evidence-isolation.test.ts`. Expected: PASS if the earlier tasks kept the boundary. Fix any failure in the gate, never in the test.
- [ ] **Step 3: Commit** `test(code-mode): pin that scripts and helpers cannot certify completion`.

---

## Phase 7: Verify the deliverable and accept (original step 5, strengthened)

### Task 22: Requirements from the requested outcome

**Files:**
- Modify: `server-jarvis/src/harness/selector-contract.ts`, `server-jarvis/src/harness/selector-checks.ts`, `server-jarvis/src/harness/selector-verify.ts`
- Test: `server-jarvis/src/harness/selector-contract.test.ts`, `server-jarvis/src/harness/selector-browser-deliverable.test.ts`

- [ ] **Step 1: Write the failing tests:**
  - **`an empty workspace browser request yields entry, dependency and interaction requirements`.**
  - **`a non-browser artifact selects checks for its type, and unsupported ones stay unverified`.**
  - **`touch-only controls are exercised at their on-screen position`.** This covers the rotate-left exception from the December 6 phone test.
  - **`a 390-pixel viewport with horizontal overflow fails the layout receipt`.**
  - **`receipts bind to the tested file hashes, and a later write makes them stale`.**
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** On delivery, publish the relative entry and open it through the Session's workspace binding. This also covers a partial result with current passing evidence.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): derive and verify deliverable requirements, including touch and narrow layouts`.

### Task 23: Self-tuning labels for segmented runs

**Files:**
- Modify: the self-tuning outcome writer for selector turns (`server-jarvis/src/self-tuning/` turn outcome recording)
- Test: the matching self-tuning test file

- [ ] **Step 1: Write the failing tests:**
  - **`a work session that ended session_budget with a playable artifact is labelled partial, never success`.**
  - **`a checkpoint between segments is not scored as a failure`.**
  - **`only gate_passed is labelled success`.**
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `fix(self-tuning): label work sessions by their gate outcome`.

### Task 24: Metrics the acceptance needs

**Files:**
- Modify: `server-jarvis/src/harness/work-ledger.ts` (counters), `server-jarvis/src/harness/selector-transcript.ts` (final usage frame)
- Test: `server-jarvis/src/harness/work-ledger.test.ts`

**Interfaces:**
- Produces: `WorkLedger.usage` gains `reads`, `rereads` (same path, overlapping range, same hash, across a boundary), `writes`, `checkRuns`, `runCodeCalls` and `toolCallsPerRequest`. The final transcript frame `work_metrics` carries them.

- [ ] **Step 1: Write the failing test** `rereads count only same-hash overlapping ranges across a boundary`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(harness): record reread and tool-density metrics per work session`.

### Task 25: Scripted, source and live acceptance

**Files:**
- Create: `scripts/qwen4-acceptance/README.md`, `scripts/qwen4-acceptance/run.ps1`, `scripts/qwen4-acceptance/briefs/` (one tuning brief, two held-out briefs, kept unopened while tuning)
- Output: `D:/jarvis-lab/qwen4-acceptance/<date>/`

- [ ] **Step 1: Run the scripted gate.** Run `bun test src/harness src/code-mode src/orchestration` and `bun run typecheck` in `server-jarvis`, then `npx vitest run src/features/sessions` in `src-ui`. Expected: all PASS.
- [ ] **Step 2: Check the preconditions.** `run.ps1` refuses to start below 10% free on C: or 4 GB of free RAM, and writes both to `preconditions.json`.
- [ ] **Step 3: Run the live single-prompt build, five fresh trials.**
  - Use the installed desktop build, real local Qwen4, an empty bound directory and the original falling-block brief. Normal tool approvals are allowed. Send zero continuation messages.
  - **Pass:** at least 4 of 5 end `gate_passed` with the launcher shown, and independent offline play confirms movement, rotation, both drops, a line clear, scoring, pause/resume, restart, touch controls and no 390-pixel overflow.
  - Record per trial: segments, reviews and their decisions, stop codes, model requests, tool calls, `toolCallsPerRequest`, rereads, tokens and wall time.
- [ ] **Step 4: Run the interruption trial.** Kill the app after the first verified write, reopen it, and say "continue". **Pass:** no duplicate write or approval, the ledger card is shown, and the session ends `gate_passed`.
- [ ] **Step 5: Run two more unique one-shot builds, held out** (added 2026-12-08 at Ethan's request). Neither is a game, and neither is opened or tuned against before its run. Each starts from an empty bound directory with one prompt and zero continuation messages:
  - **(a) A Python command-line tool** with a multi-file package and a unittest suite. Example shape: a CSV budget reconciler with `--help`, two subcommands and tests for each.
  - **(b) A TypeScript project with its own test runner.** Example shape: a small dependency-free Markdown-to-HTML converter library with a CLI entry and Vitest or Bun tests.

  The controller writes the brief texts into `briefs/held-out-*.md` before any trial. No implementer or tuning step reads them. **Pass:** each ends `gate_passed`, its own test suite runs green under the app-owned checks, and an independent run of the delivered CLI produces the requested behaviour. Report both separately from the falling-block brief.
- [ ] **Step 6: Run the A/B comparisons** on the same fixtures and checkpoint, three runs per arm, from clean copies:
  - `code_mode` off vs on
  - `continueConversation` off vs on
  - **Report:** completed deliverables, false completions, model requests per deliverable, prefill and decode tokens, rereads and wall time.
  - **Decision:** flip a default only when completed deliverables do not drop, false completions stay at zero, and requests per deliverable fall.
- [ ] **Step 7: Rerun the regression set.** Prior stock fix, read-only audit (no write allowed), direct question, single-file note. Each must keep its prior outcome.
- [ ] **Step 8: Record the results.** Write `docs/superpowers/plans/<date>-qwen4-acceptance-results.md`, with the scripted, source and packaged results reported separately and the build SHA. Runtime acceptance stays open until Step 3 and Step 4 pass on the installed application.
- [ ] **Step 9: Commit** `docs(plan): record Qwen4 work-session acceptance`.

---

## December 6 failures, and the task that addresses each

| December 6 attempt, Eastern | Observed failure | Tasks |
| --- | --- | --- |
| 12:46 PM, original build | Selector missed the request; 89 s cold prefill; a request timer cut off active generation | 2, 3 |
| 12:50 PM, first continuation | Task list saved, then generation aborted 180 s into the next request | 3, 8, 14 |
| 12:53 PM, retry | Writes succeeded; next request aborted; no handoff identified the missing engine | 6, 8, 11–12 |
| 1:11 PM, retry | Nine list/read calls, then a 4,096-token completion-limit error | 7, 9, 16, 18 |
| 1:16 PM, engine continuation | Eleven list/read calls over ten rounds; repeated CSS pages; no engine write | 1, 7, 9, 16 |
| Evening trials 1–5 | Turns ended partial on the clock; the playable game timed out without a launcher; touch and layout defects | 14, 15, 22 |

## Audit findings, and the task that addresses each

| Finding (`2026-12-07-qwen4-plan-audit.md`) | Tasks |
| --- | --- |
| A: ten partial exits, only two user-blocking; 15-minute wall | 13, 14, 15 |
| B: no model review at the end; templated `nextAction`; `completed: []` on partial | 8, 11, 12, 14 |
| C: fresh conversation per round without prior work; "first round" line; reads hidden; resume starts empty | 1, 4–10 |
| D: Code Mode unwired and harness-only; one tool per request | 17–21 |
| E1 baseline stale | Global Constraints |
| E2 step 3 helpers unwired; `LIKE` path bug | 8 |
| E3 wording-based routing needs a fence | 2 |
| E4 deadlines reframed as segments | 3, 14 |
| E5 one-brief acceptance | 25 |
| E6 machine pressure | 25 (Global Constraints) |
| E7 self-tuning labels | 23 |

## Execution order and parallel lanes

Tasks run in numeric order on one branch. Three lanes are independent and can run in parallel worktrees:
- **Lane 1:** Tasks 1–3, then 4–10. The ledger lane, on the critical path.
- **Lane 2:** Tasks 17–18, the Code Mode core. It needs nothing from the ledger until Task 19.
- **Lane 3:** Task 22, the deliverable requirements.

The merge order is Lane 1 → 11–16 → Lane 2's 17–18 → 19–21 → Lane 3 → 23–25. Task 15 (UI) is the only task that touches `src-ui`.
