# Qwen4 work-session acceptance results (2026-12-08)

Task 25 of `2026-12-06-qwen4-build-recovery.md`, first live round. This is the baseline for the next round.

## What was tested

- **Code:** master at `b594b58` (`feat/qwen4-work-sessions` fast-forwarded), installed with `scripts/build-and-deploy.ps1` to the OneDrive Desktop. The deployed `index.js`, `sandbox-worker.ts`, `quickjs.wasm` and `Jarvis.exe` hash-match the build. Port 19877 is served by `bun <OneDrive\Desktop>\index.js`, started after the deploy.
- **Model:** Qwen4-35B-A3B UD-IQ3_XXS (full, `C:\Models\Qwen4-35B-A3B\full-copy`), llama.cpp b12966, 32k context, loaded by Jarvis on launch.
- **Machine:** C: 9.4–9.9% free (the trials ran with `-MinFreeDiskPercent 9`). Available RAM was only 0.3–1.0 GB throughout (16 GB total, the model mapped in, other apps open), so decode speed and wall times are pessimistic.
- **Operator:** Claude drove the installed app with computer use. Each session was bound through Sessions › Memory and Goal controls › Project workspace, given the brief verbatim as one message, and its tool prompts approved. No continuation messages were sent.
- **Scripted gate (merged master):** server 4935 pass / 1 skip / 0 fail; UI 1023 pass; both typechecks clean; the bundle ships the Code Mode worker and wasm.

Trial folders, briefs, preconditions and `ledger.json` files: `D:\jarvis-lab\qwen4-acceptance\2026-12-08\`.

## Results

| Trial | Stop | Segments | Requests | Tool calls | Reads (rereads) | Writes | Checks | Prompt / completion tokens | Wall |
|---|---|---|---|---|---|---|---|---|---|
| Night Shift 1 | success | 1 | 5 | 5 | 3 (0) | 2 | 12 | 23,971 / 6,599 | ~15 min |
| Night Shift 2 | success | 3 | 36 | 24 | 20 (7) | 4 | 52 | 202,608 / 13,273 | ~35 min |
| Night Shift 3 | success | 1 | 5 | 4 | 1 (0) | 1 | 8 | 14,971 / 5,628 | ~9 min |
| Night Shift 4 | partial `user_blocked` (operator-invalidated) | 1 | 4 | 4 | 1 (0) | 1 | 4 | 9,342 / 4,863 | — |
| Night Shift 5 | partial `no_progress` | 3 | 17 | 8 | 5 (0) | 2 | 36 | 73,568 / 7,375 | ~25 min |
| Held-out A (Python CLI) | partial `session_budget` | 4 | 61 | 47 | 38 (13) | 14 | **0** | 390,024 / 24,270 | ~66 min |
| Held-out B (TypeScript lib) | partial | 5 | 71 | 57 | 49 (19) | 13 | 20 | 479,645 / 24,145 | ~65 min |

`run_code` calls: 0 in every trial (Code Mode is off by default).

**Not run:** the interruption trial (README step 4), a rerun of Night Shift 4, the A/B comparisons, the long-stream smoke and the regression set.

## Independent checks (outside the app)

Night Shift was played in a browser, with keyboard, touch buttons and a 390 px viewport. The line-clear and scoring code was read in every build. No line clear was reached in play.

- **Trial 1:** hard drop discards the rotation. A rotated piece lands unrotated and floats at the rotated ghost's height.
- **Trial 2:** plays correctly; the most polished build. At 390 px the board fills the screen and the touch controls sit below the fold.
- **Trial 3:** plays correctly: rotation, soft and hard drop, scoring, pause and resume, restart, touch buttons. It fits 390 px with no sideways scroll, all on one screen. **Best build**; shared tailnet-only at `https://ethanspc.tail3a1a8a.ts.net:8444/`.
- **Trial 4:** throws `Cannot read properties of null (reading 'addEventListener')` on load (a phantom `bDrop2` binding). The model had diagnosed this, and its fix was the edit the operator failed to approve.
- **Trial 5:** the falling piece renders as a diagonal staircase; landed pieces render correctly.
- **Held-out A:** the CLI behaves as the brief asks when run by hand (summary, `over`, the "No categories over the limit." case, `--help`, the line-numbered malformed-row warning). `python -m unittest discover`: 46 tests, 5 failures, 26 errors. `tally/__init__.py` exports a function named `reconcile` that shadows the `tally.reconcile` module, and a CLI test passes `discover` to the tool's own parser.
- **Held-out B:** `render()` is correct for every listed element, escaping and the `javascript:` rule (preview: `https://ethanspc.tail3a1a8a.ts.net:8444/mini-md.html`). `bun test` cannot run because of a syntax error at `tests/render.test.mts:117`. `package.json` scripts point at a `tsconfig.json` that was never written.

## Pass criteria (README)

- Live single-prompt build, at least 4 of 5 `gate_passed`: **not met**. 3 of 4 valid trials passed. The browser receipts certified two builds (1 and 5) that a person would reject.
- Held-out builds, both `gate_passed` with their own suites passing: **not met**. Both ended partial, and neither suite passes.
- No false completions: **met**. Nothing was certified done without app-owned receipts. Both held-outs were correctly refused.

## Findings, by priority

1. **Non-browser builds cannot complete.** `buildCheckPlan` (`server-jarvis/src/harness/selector-checks.ts`) derives check families from workspace markers. Python counts only with a root `pyproject.toml`, a `requirements.txt` or a root `.py` file. A package layout (`tally/`, `tests/`) never qualifies, and names from the brief that don't exist yet add gaps. Held-out A ran 0 checks in 4 segments. The model has no execution tool, so neither side could ever test it, and the session ran out the clock. Held-out B did get `bun_test`/`bun_typecheck` once `package.json` existed, so the TypeScript path works.
2. **A finished build was refused completion (trial 5).** All four browser requirements were verified, yet completion was refused with "The attachment did not finish with a deliverable report", and the session then stopped `no_progress`. The work was done; only the closing report was missing.
3. **The browser receipts are too shallow to catch gameplay bugs.** R-interaction only checks that input visibly changes the page. Trial 1's hard-drop rotation bug and trial 5's staircase rendering both passed it.
4. **The model cannot run what it writes.** Both held-outs shipped broken test suites the model never executed (an import shadowing bug; a syntax error it spent 5 segments failing to fix). Run-once feedback would have caught both. This is the same root cause as 1, seen from the model's side.
5. **Rereads remain high on longer sessions.** 7 of 20, 13 of 38 and 19 of 49 reads were rereads, against 0 in the short trials.
6. **A cross-workspace ownership note looks like a false positive.** Trials 4 and 5 printed "index.html was last written by another task", although each trial had its own workspace. Suspect ownership is keyed on the relative path. Not yet verified in code.
7. **UI: chat stays blocked after the model loads.** `useBackendReadiness` re-reads only on navigation (`src-ui/src/features/system/BackendSetupNotice.tsx`), so a model that finishes loading after the app opens leaves "Chat is blocked until the inference backend can answer" up until you change page.
8. **Operator risk:** an approval dialog obscured by another window was recorded as a rejection (trial 4). Approval waits do not spend the segment budget, but a missed click ends the session `user_blocked`.

## Recommended next round

Fix 1 (derive Python checks from any `.py` package or `tests/` layout, and rebuild the check plan as files appear) and 2 (the report-refusal path when every requirement is verified), with tests. Then rerun held-out A, held-out B and two Night Shift trials. Run the interruption trial once those pass. Deeper gameplay receipts (finding 3) and model-side execution (finding 4) are design decisions for after that.
