# Qwen4 work sessions: failure modes and inhibitions (2026-12-08)

Every way the first live round ([results](2026-12-08-qwen4-acceptance-results.md)) failed, or held the model back. Each item gives its evidence from the trial data and, where checked, the code that causes it.

**Sources:**
- `server-state.db`: `selector_journal` (1,248 events), `selector_work_ledger` and `selector_work_files`, read-only.
- `llama-server.log`, current run only: 213 requests.
- The delivered workspaces under `D:\jarvis-lab\qwen4-acceptance\2026-12-08\`.
- Play-testing and running the deliverables by hand.

The model's reasoning text is not persisted anywhere, so behaviour inside a request is inferred from its tool calls and reports.

**Confidence:** *Confirmed* = reproduced in data and traced to code. *Probable* = consistent with all evidence, mechanism not isolated. *Observed* = seen, cause not yet traced.

## Time and throughput (what the hour is spent on)

| | Value |
|---|---|
| Model compute across all trials | 129 min: prefill 49 min (265k tokens, ~90 tok/s), decode 80 min (87.5k tokens, ~18 tok/s) |
| Wall time across all trials | ~225 min, so ~40% of wall time was not the model (browser checks, approval waits, session overhead) |
| Whole-file writes | 10 requests over 1,500 output tokens took 32 of the 80 decode minutes |
| Machine state | 0.3–1.0 GB available RAM, 16 GB total, model mapped in |

## A. Completion and gating

**A1. Non-browser Python builds get no checks, so they cannot complete.** *Confirmed.*
- `buildCheckPlan` (`server-jarvis/src/harness/selector-checks.ts`) assigns the Python family only for a root `pyproject.toml`, a `requirements.txt` or a root `.py` file (`markersAt`). A package layout (`tally/`, `tests/`) never qualifies.
- File names from the brief (`__init__.py`, `__main__.py`) become gaps.
- Held-out A ledger: `checks: []`, `gaps: ["__init__.py","__main__.py","this workspace has no supported check"]`, 0 check runs in 4 segments. Success was impossible from segment 1.

**A2. A requirement can exist that no check can produce.** *Confirmed.* Held-out B: `R-cli` ("Verify the requested CLI behavior") has `evidence: null` and no sensor. Even a perfect build could not be certified.

**A3. The refusal text misstates the cause.** *Confirmed.* Held-out A was refused with "A requirement is still unverified", but its requirement list is empty; the real blocker is the gap list. The model is told the wrong thing to fix.

**A4. The report parser turns a null item into open work.** *Confirmed.*
- `applyReport` (`selector-gate.ts:292-311`) maps any `Open Dn: …` line to an open deliverable. Trial 5's "Open D6: none — no requested behavior remains unimplemented" became an open deliverable, and completion was refused for it, although all four requirements were verified.
- In the same family, held-out B's bold, bulleted "**Open D5 (critical):**" missed the strict pattern. The fallback keyed it by the whole lower-cased paragraph, so a deliverable ID became prose.

**A5. The selector repeats a refused completion and never dispatches the fix.** *Confirmed.* Trial 5, segments 2–3: each segment was one 7-token selector call (request complete) plus a re-check. The same refusal repeated, no worker was sent to restate the report, and the session stopped `no_progress` with 5 segments and about 35 minutes unused.

## B. Verification receipts

**B1. The interaction check is too shallow to catch gameplay bugs.** *Confirmed.* R-interaction passes on any visible change after any input ("Enter input changed the visible page state").
- Trial 1 shipped a hard drop that discards rotation, so pieces land floating.
- Trial 5 shipped staircase rendering of the falling piece.
- Both were certified.

**B2. The interaction check is flaky.** *Confirmed outcome; mechanism probable.*
- Trial 2: the same file (`d117a5`) passed after the write, then failed at the final check with "No visible page state changed after real pointer and keyboard input". That cost two extra segments, about 30 requests and about 180k prompt tokens.
- Probable causes:
  1. The whole browser check (launch, phone pass, touch tests, desktop reload, idle diff, input attempts) has a 12–15 s budget (`MAX_BROWSER_MS`, `selector-loop.ts:352`). On a RAM-starved machine the input attempts can be skipped at the deadline.
  2. The page animates while idle (a demo piece falls before input), and the check compares idle snapshots 120 ms apart.
- The fail message does not distinguish "no input was attempted" from "input changed nothing".

**B3. The model optimizes for the checker.** *Confirmed in its own words.* After B2's false failure, the model "added a visible INPUT feedback strip… so pointer and keyboard input produce an immediate DOM text change", then an INSERT COIN button that "gives the interaction check a large, high-contrast DOM target". A shallow, flaky check pulls effort away from the product and toward the probe.

**B4. Layout evidence mislabels what it measured.** *Confirmed.* The requirement is 390 px. The check emulates 390 px with `mobile: false`, so tall pages get a desktop scrollbar and the evidence reads "375px viewport" (trials 2–4). The page did fit; the receipt text does not say what was certified.

**B5. Check excerpts drop the location and show only the first error.** *Confirmed.* Held-out B's `bun_test` excerpt was "Expected ")" but found ";" … Unterminated string literal", with no file or line. The model's next action targeted `src/index.ts`; the error was in `tests/render.test.mts`. A parser stops at its first error, so each fix surfaced exactly one new error a segment later (about 13 minutes per error).

**B6. The model cannot run anything itself.** *Confirmed.*
- Checks run only at attachment boundaries. There is no execution tool, and `run_code` is off by default.
- Held-out A said twice that "no shell tool exists in this toolset", and its saved next action is the exact `python -m unittest discover` command it could not run.
- Consequences: blind edits; unverifiable claims ("those were the only unterminated quotes in the file", false); and late regressions. Held-out A's final edit re-exported a function named `reconcile` from `tally/__init__.py`, shadowing the module, which accounts for most of its 5 failures and 26 errors. Held-out B's cleanup left an undeclared `ORDERED_LIST_RE`, which the model called a "regression I introduced".

## C. Context and reading

**C1. The tool output cap is smaller than the deliverable.** *Confirmed.* `MAKER_TOOL_OUTPUT_MAX_CHARS = 6_000` (`inkling-maker.ts:18`); the delivered files were 11–16 KB. The model cannot see its own file in one read, so every read becomes 3–4 paged requests, each re-reading a growing prompt (2k → 4.5k → 7k → 9k tokens).

**C2. Edit permission depends on how the file was read.** *Confirmed.*
- Only a single `read_file` call covering the whole file marks it read (`filesystem-bundle.ts:541-547`). Paged reads with an offset never unlock editing.
- Trial 5: three paged reads, then "The current file must be read before editing", then two more reads.
- The refusal text says "in this conversation", but tracking is a process-wide set (`fs-read-cache.ts`).

**C3. Every attachment starts cold and rereads.** *Confirmed.*
- Each new attachment is a fresh conversation. The model re-reads whole files at the start despite the state card's outline and seen ranges.
- Trial 2: 4 attachments × ~11k tokens of rereading. The held-outs open every attachment with `read_bundle` plus paged reads.
- Reread rates: 7/20, 13/38, 19/49.
- C1 and C2 make the reread effectively mandatory before any edit.

**C4. The model reads back the file it just wrote.** *Confirmed.* Trials 1, 2 and 5 each spend three paged reads (about 7k prompt tokens) right after `write_file`, although the content is in context.

**C5. Some attachments only read and end.** *Confirmed.* Trial 2 segment 1, and held-out B's second attachment in segments 3, 4 and 5: 4–5 reads, no action, end. Probable cause: the attachment starts too late in the segment and spends its window re-reading (C3).

## D. Edits and approvals

**D1. Exact-match edits fail.** *Confirmed.* Held-out B: `edit_file` "could not match", `multi_edit` "Hunks 2/3 need a unique exact match", 3 failures (`failedAttempts`), each followed by a retry.

**D2. Approval is asked before the edit's preconditions are checked.** *Probable.* Trial 5's `multi_edit` was approved and then failed "must be read before editing". The same edits were re-requested and re-approved in trial 5 and held-out B, so a person approves edits that cannot apply.

**D3. An obscured approval click counts as a rejection.** *Confirmed.* Trial 4: the OneDrive pop-up covered the dialog; `approval_rejected` ended the session `user_blocked`, after the model had correctly diagnosed its own bug.

## E. Budgets

**E1. Approval waits spend the session clock.** *Confirmed.* Segment deadlines move forward while an approval is pending; the 60-minute session deadline (`max_wall_ms: 3_600_000`) does not, and caps the segment deadline. The held-outs needed about 14 approvals each.

**E2. The segment's work window ends mid-construction.** *Confirmed.* "Work time ended" after about 10 requests in held-out A segment 1, held-out B segment 2 and trial 1. Multi-file builds take 3+ segments of setup before any check runs.

**E3. One hour does not fit a multi-file build with tests at this throughput.** *Confirmed.* Both held-outs used 61–71 requests and about 400–480k prompt tokens, and ended at the session cap or after 5 segments.

## F. Ledger and state hygiene

**F1. Cross-workspace ownership false positive.** *Confirmed.* `selector_work_files` stores workspace-relative paths, and `resumeWorkWrite` queries `WHERE path = ?` (`selector-checkpoints.ts:527`). Any other work's `index.html` or `package.json`, in any folder, makes a fresh workspace report `writeConflicts` (trials 1, 2, 4 and 5, held-out B). The write still happens, but the model's state card says the file "was last written by another task".

**F2. Deliverable IDs polluted by mis-parsed reports.** *Confirmed.* This is A4's second case, surfacing as state-card noise.

**F3. Held-out B's first journal turn is labelled segment 2.** *Observed, not traced.*

## G. Operator and UI

**G1. Chat stays blocked after the model loads** until the user changes page (`useBackendReadiness` re-reads only on navigation). *Confirmed.*

**G2. A background poller** (472 identical 1,864-token requests) ran in an earlier server run; none ran during the trials. Recorded as historical only.

## H. Model strengths to keep

- Writes a complete, working single-file game on its first write (5 of 5 loaded; 3 of 5 had correct gameplay).
- Diagnoses accurately when given a located error: trial 4's `bDrop2` null listener, and held-out B's quote mismatch at a specific line.
- Follows the report format closely enough for the parser in most attachments.
- Never claimed success without app receipts (0 false completions).

## Ranked by cost in this round

1. **B6 / C1–C3, blind execution and cold rereading.** Most of the held-outs' 870k prompt tokens and both broken suites.
2. **A1–A3, completion impossible for non-browser builds.** One full trial wasted, unwinnable from segment 1.
3. **B2 / B3, the flaky check and checker-gaming.** About 30 requests and 180k tokens, plus product drift.
4. **A4 / A5, false "not done" and the request-complete loop.** One trial lost with 35 minutes left.
5. **E1–E3, budgets.** Both held-outs hit the ceiling.
6. **B1, shallow receipts.** Two certified games with real gameplay bugs.
7. **B5, located errors.** About one segment per hidden error.
8. **F1, D1–D3, G1.** Noise, retries, operator risk.
