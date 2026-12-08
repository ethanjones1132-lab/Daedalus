# Audit of the Qwen4 build completion and recovery plan

**Audited:** `docs/superpowers/plans/2026-12-06-qwen4-build-recovery.md` against master `8b8d5ef` (December 7, 2026).
**Method:** Read the plan, the selector design (`docs/superpowers/specs/2026-12-05-local-harness-selector-design.md`), the December 6 closeout, and the code paths named below. No tests or live runs were part of this audit. Every code claim cites the line that shows it.

## Summary

The plan's five steps are sound repairs. They still share one assumption: **a turn is allowed to end partial, and the fix is a better partial.** The goal is the reverse. Daedalus should carry the model to a verified deliverable and stop early only for a real blocker the user must resolve. Three structural gaps follow from that, and a fourth gap is a missing capability:

1. **The turn ends on budget, not on outcome.** Ten different exits in `runSelectorLoop` return `partial`, and only one of them needs the user.
2. **The model never sees the final state and never decides whether to continue.** The app writes the ending (`finalText`), and the persisted "next action" is a fixed template.
3. **Prior work reaches the model as file names, not knowledge.** Each maker round starts a fresh conversation that lacks the previous round's report, reads and edits. A resumed turn starts with an empty ledger. The model rereads because rereading is the only way it can learn the state.
4. **Code Mode exists but is not running anywhere.** The QuickJS sandbox landed in DD-180/181. Its API only selects harnesses, and production never calls `runScript`. The maker still pays one full model request per tool call.

Amendments A–D below add these as plan steps. Section E lists smaller corrections to the existing plan.

---

## A. Run to completion, not to the clock (your point 1)

### What the code does today

`selector-loop.ts` returns `partial` from all of these exits:

| Exit code | Where | Needs the user? |
| --- | --- | --- |
| `turn_deadline` | lines 107, 202, 253 | No |
| `finalization` | line 113 | No |
| `attachment_cap` (4 attachments) | line 199 | No |
| `invalid_choice` | lines 146, 162, 179 | No |
| `completion_refused` (refused twice) | line 191 | No |
| `missing_deliverable` (after one recovery) | line 261 | No |
| `attachment_abandoned` | line 254 | No |
| `selector_failed` (any thrown error) | line 277 | Sometimes |
| `write_denied` | line 250 | **Yes** |
| `cancelled` | lines 106, 252 | **Yes** (user Stop) |

The turn also has a hard wall: 15 minutes for local work (`index.ts:2601`), or 21 minutes after a browser repair grant (`index.ts:427`). All five December 6 trials ended on one of the "No" rows. The fifth trial produced a playable game, then timed out without delivering it.

The plan's goal sentence keeps this behavior: "A bounded failure should tell the user exactly what exists and what remains." Step 3 makes that partial result resumable, but the user still has to type "continue". The acceptance criterion "zero continuation prompts" can only pass by chance today, because nothing continues the work automatically.

### Amendment

Add a step before the current step 3: **a work session that spans segments.**

- **Make the turn a segment.** Keep the 15-minute wall and the four-attachment cap, but treat reaching them as a checkpoint. At a checkpoint the server writes the ledger (section C), asks the model for a review (section B), and starts the next segment itself in the same Session stream. The user sees one continuous run with dividers between segments.
- **Stop only on real terminals:**
  - **Gate passed.** The app's completion gate certified the deliverable.
  - **User-blocked.** A write or approval was denied, a required tool or runtime is missing, or the request is ambiguous and the model asks the user a concrete question.
  - **No progress.** K consecutive segments (start with 2) produce no new verified effect and no change in requirement status. This uses the plan's evidence of "useful progress", not tool counts.
  - **Session budget.** A user-visible ceiling on wall time and tokens, set per Session with a sensible default (for example 60 minutes). It replaces the hidden per-turn wall as the outer limit.
  - **User Stop.**
- **Turn the "No" exits into recovery.** `invalid_choice`, `completion_refused`, `missing_deliverable`, `attachment_abandoned` and a recoverable `selector_failed` should checkpoint and enter the next segment with the failure in the ledger. They should not end the run. Each recovery path still needs its own retry bound, so a looping failure falls through to "No progress".
- **Deliver as soon as checks pass.** The closeout's most important remaining improvement, letting fresh verification drive delivery, fits here. If the gate passes at any point, including mid-segment after a browser check, deliver immediately and publish the launcher.

**Acceptance:** On the December 6 fixture, a run that hits the 15-minute wall continues without user input and ends `success`. A run with a denied write ends `blocked` with that denial. A model that rereads the same file across two segments without a new effect ends `no_progress` within the bound. Count the "partial with no user-blocking reason" outcomes; the target is zero.

## B. Give the model the end-of-segment state and the choice (your point 2)

### What the code does today

- The final message comes from `finalText()` (`selector-loop.ts:393`), which joins app-side fields. The model is not called.
- The selector model's `choose()` (`selector-loop.ts:129`) runs only *between* attachments. Cap, deadline and finalization exits return without asking the model (lines 107–113, 199–202).
- The persisted handoff's `nextAction` is one of three fixed strings, for example "Continue the unfinished objective, then verify it." (`chat-selector.ts:401–403`). Nothing written by the model survives.
- On a partial result, `completed` is persisted as `[]` (`chat-selector.ts:398`), even when deliverables were reported done.

### Amendment

Add a **segment review**, one cheap structured call at every checkpoint and before any terminal outcome except user Stop:

- **Input:** The state card from section C, the completion gate's actual verdict and its gaps, and the remaining session budget.
- **Output:** One closed choice.
  - `{"decision":"continue","next":"<one concrete action>","why":"..."}`
  - `{"decision":"done","evidence":["D1: ...", ...]}`. This is only a claim; the app gate decides, as it does now.
  - `{"decision":"blocked","needs_user":"<question or missing thing>"}`. The app accepts it only when it names something the user actually controls, such as a denial, a missing runtime or an unclear requirement. Otherwise the run continues with the refusal in the ledger.
- Persist the model's `next` as the ledger's `nextAction` in place of the template. Persist the full Done/Open deliverable list on partial as well as on success.
- Use the selector's existing cheap-call settings: fixed prefix, no thinking, closed enum, one bounded correction (spec §"Local prefill and role choice"). This is one extra call per segment, not per round.
- The user-facing summary can still be app-assembled. The model's review becomes a short "where I am / what's next" line in it.

## C. One compact work ledger at every boundary (your point 3)

### What the code does today

Context is lost at three levels:

| Boundary | What the model gets | What it loses |
| --- | --- | --- |
| **Maker round → next round** (same attachment) | A fresh conversation (`inkling-maker.ts:672`). The prompt holds the guides, the unchanged brief, "round N of M", and the latest sensor failures (`execution.ts:402–423`). | Its own previous report (collected in `engine.ts:442` but never fed forward), what it read, what it wrote, failed edit attempts and browser receipts. When there are no failing sensors (an empty browser project has none), round 2+ is told **"No sensor results yet: this is the first round, so make the brief true."** (`execution.ts:418–420`). That is false, and it invites a fresh survey. |
| **Attachment → next attachment** | The handoff (`selector-handoff.ts`): Done/Open lines parsed from the report, changed file *names*, a sensor summary, a plan of at most 1,500 characters, and the open requirements. | The `reads` set is tracked (`selector-loop.ts:246`) but never shown to the maker. The last report reaches the maker only in the missing-write recovery directive. File state appears as a name ("Changed: index.html"), so learning what's in it requires a reread. |
| **Turn → resumed turn** | Objective, the template `nextAction`, and `missing`, concatenated into the message (`index.ts:2538–2540`). | A new `runSelectorLoop` starts with empty `deliverables`, `paths`, `reads` and `lastReport`. Observed hashes are stored but not shown. `completed` is `[]` on partial. |

The plan's step 4 tracks read coverage *within a round's conversation*. That is the one place the model already has the content. It doesn't address the three boundaries above, which is where the December 6 rereads came from (eleven list/read calls in one attempt, nine in another).

### Amendment

Replace the three renderers with **one ledger, rendered as one state card**, given at the start of every maker round, every attachment, every segment and every resumed turn. Plan step 3's journal is its store; persist all of it, not only the turn's final row.

The state card, about 1,500–2,500 tokens as the spec already budgets:

```text
Objective: <original request, verbatim, capped>
Requirements:   R1 page loads ............ PASS  (browser entry, index.html@a3f1)
                R2 arrow keys move piece . FAIL  (index.html:132:33 TypeError ...)
                R3 line clear scores ..... UNVERIFIED
Files you have worked on (current version):
  index.html  412 lines  a3f1  outline: <head> L1-20 · style L21-88 · class Board L90-201 ·
              function step L203-240 · keydown L242-270 · init L380-412
              You last saw lines 90-270 at this version (round 2).
  style.css   294 lines  77c0  unchanged since round 1; you have not needed it.
Tried and failed: multi_edit index.html hunk @L130 (no exact match, twice), so read L125-140 first.
Last report (yours, round 3): "Board renders; rotation throws when ..."
Next (yours): fix rotate() bounds check at L132, then rerun the browser check.
Budget: segment 2 of ≤4 · 9 min left in segment · 41 min left in session.
```

Rules:

- **Outlines replace rereads.** For every touched or read file, keep line count, hash and a structural outline (functions, classes, sections) produced by the app, not by the model. A cheap parser or a regex outline per file type is enough.
- **Record what the model has seen.** Keep the ranges supplied at each file version. A read of an unchanged range at the same hash is answered from cache in the same conversation, or flagged in the card ("you saw this at round 2; reading again costs ~N tokens"). Never block a read: refusing reads trains the model to guess.
- **Record failed attempts.** Failed edits with their reason (no match, mismatched hunk, invalid JS) carry forward, so the model doesn't repeat them. The December 6 trials repeated failed atomic edits.
- **The model writes "Last report" and "Next".** The app writes everything else from tool receipts. Model text is labeled as the model's, and the gate never takes it as evidence.
- **Fix the "first round" line now.** It is a one-line fix and should not wait for the ledger: `status` must depend on `round`, not on `failures.length`.

**Worth measuring: keep one conversation per attachment.** llama.cpp prefix caching (`cache_prompt: true`) makes appending to the existing conversation almost free to prefill. Rebuilding a fresh conversation every round pays prefill again; the trials saw 52–89-second cold prefills. A continuing conversation, compacted into the state card only when it nears the context limit, may beat fresh-per-round on both rereads and time. Run an A/B on the fixture before choosing.

**Acceptance (add to step 5):** Report the reread rate (same file, overlapping range, same hash, read again across a boundary) and the share of model requests spent on reads versus writes and checks. Set a target, for example rereads under 10% of reads, and replay the December 6 transcripts' read sequences against the new card to show the drop.

## D. Code Mode for every agent loop (your point 4)

### What exists today

- DD-180/181 added a QuickJS WASM sandbox (`harness/sandbox.ts`, `sandbox-worker.ts`) with CPU and memory caps, plus a script API (`script-api.ts`).
- The API is **harness control only**: `list`, `describe`, `state`, `attach` and `switch`. `spawn` and `request` throw "not available yet".
- **Production never calls `runScript`.** The only callers are tests. Code Mode is not live, not even for the Harness.
- The maker protocol is **one JSON action per model reply** (`inkling-maker.ts:675–677`), with up to 12 requests per round. Every read, grep, edit and check costs a full model request, and at roughly 16 tokens per second each request is expensive. Tool output enters context at up to 6,000 characters per call (`MAKER_TOOL_OUTPUT_MAX_CHARS`), whether or not the model needed all of it.

### Amendment

Build **Code Mode as a tool-runtime capability**, not a Harness feature, so the Direct loop, the selector maker and the orchestrator executor all get it.

1. **One `run_code` action.** The model writes a short JavaScript program against a typed `ws` API and returns only what it needs:
   ```js
   const hits = ws.grep("rotate\\(", { glob: "*.html" });
   const src = ws.read("index.html", { lines: [hits[0].line - 8, hits[0].line + 12] });
   return { hits: hits.length, around: src };
   ```
   One model request then does what took three before, and only the returned value enters context.
2. **The API wraps the existing tool runtime; it does not bypass it.** Calls include `read`, `list`, `grep`, `outline`, `edit`/`multiEdit`, `write`, `runChecks` and `browserCheck`. Every effectful call goes through the same scope check, approval gate, write-intent journal and receipts that JSON tool calls use today. The sandbox keeps no filesystem, network or process access. A read-only loop gets a read-only `ws`.
3. **Fix two runtime limits first.**
   - `answerCall` is synchronous and checks the CPU deadline on host time (`sandbox.ts:33–35`). The 2-second default would fail on any real check run. Separate the sandbox CPU budget from a wall budget for awaited host calls.
   - Make host calls asynchronous (worker blocks on `Atomics.wait`, host resolves, then notifies), and let approval waits pause the wall budget the same way `liveDeadlineAt` does.
4. **Partial effects stay true.** If a script throws after two edits, both edits are journaled and shown in the state card. The script result reports where it stopped.
5. **The maker can add helpers.** A `ws.define(name, source, doc)` call saves a helper (for example `boardSnapshot()` or `checkKeys()`) to a per-workspace library, versioned and hashed. The state card lists signatures and docstrings only, so they cost a few tokens each. Rules:
   - Helpers compose only `ws` calls, so they hold no extra authority.
   - A helper's output is never evidence. Only app-owned receipts (sensors, the browser verifier, write and read receipts) can satisfy the gate. A model-written `verify()` that returns `true` must have no effect on completion. This repo has a history of evidence gaming: the `git_metadata` gap in July and the self-tuner rewarding the tool-call leak.
   - A helper that throws twice is quarantined and marked as such in the card.
6. **Keep JSON single actions as a fallback.** Some local models write worse JS than JSON. Offer both and measure.

**Acceptance:** Run an A/B on the same fixtures, with and without `run_code`. Measure model requests per completed deliverable, prefill and decode tokens, wall time, rereads and script error rate. Ship it on by default only if it wins on completed deliverables without raising false completion. Cover the API boundary with tests: scope escape, write without approval, a CPU loop, a long check inside a script, a throw after a partial write, and a helper that tries to certify itself.

**Order:** Land it after section C. Code Mode cuts the cost of each step; the ledger cuts the number of steps. The ledger is the larger win and it's what makes helpers discoverable.

---

## E. Corrections to the existing plan

1. **The baseline is stale.** The plan says to work from `8c68ac4` plus uncommitted changes in the Codex worktree. That work was merged at `25af374`, and that worktree is now clean. Rebase the plan on master `8b8d5ef`. Master is 60 commits ahead of origin, so push before parallel work starts.
2. **Step 3 is partly built but not wired in.** `WorkHandoff`, `recordWorkHandoff`, `readWorkHandoff`, `resumeWorkWrite`, `recoverLegacyWorkspace` and `recoverCheckpoint` already exist in `selector-checkpoints.ts`. **`resumeWorkWrite`, `recoverLegacyWorkspace` and `recoverCheckpoint` have no production caller.** Reword step 3 from "extend the journal" to "wire and extend". Also fix `resumeWorkWrite`'s ownership lookup: it matches `payload_json LIKE '%path%'` (`selector-checkpoints.ts:263`), so `a.js` matches `data.js`, and an unrelated work item can make a write read as `different_work`.
3. **Step 1 routing relies on recognizing wording.** "Recognize requests to produce an artifact in ordinary language" is the pattern that failed in July: finite verb lists always miss something. Pair any classifier patch with an output-side fence. The fence should be: "a selector route that produced no write for a write-shaped objective is not `success`". Consider TypeSafe for the route classification itself, which you asked to use for routing and classification judgments on this project.
4. **Step 2's timers need a new frame.** Once section A lands, the absolute turn deadline becomes a segment deadline, and the outer limit is the session budget. The plan's progress-versus-stall distinction carries over unchanged.
5. **Step 5 measures one game.** Every December 6 trial and the planned live acceptance use the same falling-block brief. Under your measurement rules (`measure-not-target`), add at least one held-out build brief of comparable size that nobody tunes against, plus one multi-file non-browser task. Report the held-out results separately.
6. **Control for machine pressure.** The trials ran at 98–99% RAM and 96–97% disk, with no measurement of the effect. This C: drive has already crashed the PC under heavy writes when nearly full. Make free disk space (≥10%) and memory headroom a precondition of live acceptance, and record both with each run.
7. **Reward and self-tuning.** If self-tuning sees these runs, make sure a `partial` that ended on the clock with a playable artifact can't be labeled success, and that a checkpoint/continue isn't scored as a failure. The tier-2B diagnosis already found the outcome label inverted once.

## Suggested order

1. Fix the "first round" line (C, one line), with a test.
2. Steps 1 and 2 as planned, reframed per E3 and E4.
3. **C: the ledger and state card**, wiring the existing step 3 helpers (E2).
4. **B: segment review.**
5. **A: multi-segment work session.** A depends on B and C.
6. Step 4 (recovery from oversized generations), now using the ledger.
7. **D: Code Mode**, behind a flag with an A/B.
8. Step 5 as the release gate, with the added held-out briefs, reread and request metrics, and machine preconditions.
