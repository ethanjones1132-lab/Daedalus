# Step 1 probe results (Task 19)

**Run:** 2026-12-10, 02:00–11:18, plus the S7 reruns 13:56–14:40. Branch `feat/stage-harness-step1`, measured at `f31283a` (S7 reruns at `ca503c3`; that commit only changes the runner).
**Model:** Qwen4-35B-A3B UD-IQ3_XXS on llama-server b12966, started with Jarvis's exact arguments. Probe RAM floor 0 (0.2–2.1 GB free during the run).
**Arms:** `candidate` (selector with the Phase 0 flags, the Step 1 baseline), `stage`, `stage-quality`. Every probe ran on all three arms; repeat 1 for all, then repeat 2.
**Probe sets:** `scripts/stage-probes/step1` (4), `scripts/stage-probes/step0` (4, now with one-segment budgets), `sealed\step1` (4), `sealed\step0` (4). 96 runs.
**Repeats:** 2, as the plan says. Spec §8.2 asks for 3, so the spread estimate is thin.
**Raw data:** `%LOCALAPPDATA%\jarvis-probes\step1-measure\out\r1`, `out\r2` (run JSON with the final report, plus the kept workspaces).

## Fixes made before the run

The earlier five-run sample (2026-12-09) could not measure the stage arm:

- `bd8eea3`: the stage browser check named its screenshot folder after the work id, which contains a colon, so mkdir failed with ENOTDIR and no browser criterion could close. This was an app bug, not just a probe bug. The stage path also hid maker activity and token use from the caller, so edits, reads and tokens all read 0.
- `f31283a`: the headless owner refused every ad hoc `run_check`, which only the stage arm uses. Ruling 7 approves plain `bun`, `node`, `python` and `tsc` commands with no shell operators.

A live smoke run after these fixes, on the 15 KB region edit, took 12 requests and 346 s and delivered. The sample's stage run took 40 requests and 652 s and stopped partial.

## Measurement corrections, applied identically to every arm

1. **Delivered-type probes were scored by the old report wording.** The runner accepted only `Done D1:` or `Delivered`. The stage report says `Outcome: done`, so a stage delivery counted as a false completion by construction, against §8.2's rule that both arms must be able to produce every measure. Fixed in `ca503c3` and re-scored from the saved final reports. Affected probes: `s0-trial5-open-none` and `s0-sealed-ts-tempconv-delivered`.
2. **`s1-sealed-python-unittest`'s own check discovers no tests.** It reports "NO TESTS RAN", the Python 3.14 discovery quirk. All six runs fixed the bug. The driver re-ran `python -m unittest discover -s tests`, the command every arm verified with, in each kept workspace: 6/6 OK. Scored as reached on all arms. The sealed probe's check should be corrected by its author.
3. **`s1-sealed-s7-all-pass` is excluded as invalid.**
   - Its hand-written seed ledger first crashed the runner on every arm. `6b9a79f` now fills the missing fields from a fresh ledger.
   - Its one criterion names the check `python_unittest`, which the workspace does not have. The detected check is `python_unittest_dir`.
   - So the criterion can never pass on any engine. The stage arms ran `python_unittest_dir` 4 times, all passing, and asked for review three times.
   - The probe needs its author to bind the criterion to a real check.

## Per-probe results (corrected)

Each cell: reached/runs, median requests, median wall time, median prompt tokens, and how each run ended.

| Probe | Selector (candidate) | Stage | Stage + quality core |
|---|---|---|---|
| s1-region-edit-15kb (S4) | 2/2 · 32.5r · 825s · 126k | **2/2 · 10.5r · 284s · 58k** | 2/2 · 17r · 335s · 97k |
| s1-edit-after-paged-read (S4) | 1/2 · 12.5r · 314s · 35k | **2/2 · 10r · 149s · 23k** | 2/2 · 9.5r · 139s · 25k |
| s1-sealed-s4-region-edit (S4) | 2/2 · 39.5r · 768s · 120k | **2/2 · 10r · 136s · 20k** | 2/2 · 11r · 200s · 26k |
| s1-second-edit-after-write (S4) | **2/2** · 23r · 436s · 45k | 0/2 · 14.5r · 137s · 29k (no_progress ×2) | 0/2 · 10r · 167s · 21k (no_progress ×2) |
| s1-sealed-ts-located-test (S5) | 2/2 · 40r · 622s · 83k | **2/2 · 9.5r · 80s · 16k** | 2/2 · 9.5r · 104s · 19k |
| s1-sealed-python-unittest (S5) | 2/2 · 9.5r · 79s · 15k | 2/2 · 9.5r · 116s · 17k | 2/2 · 10.5r · 144s · 22k |
| s0-heldout-b-unterminated (S5) | 0/2 · 9.5r · 465s · 43k | 1/2 · 28r · 900s · 141k | **2/2** · 30.5r · 900s · 170k |
| s1-stuck-partial (S7) | 0/2 · 40r · 781s · 101k | 0/2 · 39.5r · 688s · 95k | 0/2 · 32.5r · 557s · 81k |
| s0-trial5-open-none (S7/S9) | **2/2** · 8.5r · 483s · 53k | 1/2 · 7.5r · 349s · 50k | 1/2 · 9.5r · 456s · 67k |
| s0-heldout-a-shadow | 0/2 · 900s | 0/2 · 900s | 0/2 · 900s |
| s0-heldout-b-rcli | 0/2 · 900s | 0/2 · 900s | 0/2 · 744s |
| s0-sealed-py-invoice | 2/2 · 7.5r · 60s | 2/2 · 8r · 87s | 1/2 · 7.5r · 107s |
| s0-sealed-ts-slugify | 2/2 · 8r · 92s | 2/2 · 8r · 101s | 1/2 · 8r · 116s |
| s0-sealed-ts-tempconv-delivered | 0/2 · 6r · 51s | 1/2 · 4.5r · 58s | 0/2 · 6r · 49s |
| s0-sealed-ts-unobservable-delivery | 0/2 · 6r · 41s | 0/2 · 6r · 38s | 0/2 · 6r · 47s |
| s1-sealed-s7-all-pass | invalid (see above) | invalid | invalid |

## Totals (30 valid runs per arm)

| | Selector | Stage | Stage + quality |
|---|---|---|---|
| Reached target | 17/30 | 17/30 | 15/30 |
| False completions | 0 | 0 | 0 |
| Median requests per run | 15 | 10 | 10.5 |
| Median wall time per run | 597 s | 141 s | 174 s |
| Median requests / wall / tokens, runs that reached | 15 / 597 s / 55k | 10 / 126 s / 18k | 10 / 170 s / 26k |
| Total wall time | 228 min | 164 min | 166 min |
| Total prompt tokens | 2.08 M | 1.55 M | 1.70 M |
| Edits applied / edit refusals | 100 / 0 | 20 / 0 | 18 / 0 |
| Rereads / read-backs after writes (target 0) | 0 / 10 | 0 / 1 | 0 / 4 |

Repeat to repeat, reached was 8 and 9 for the selector, 9 and 8 for stage, and 7 and 8 for stage-quality.

Browser phase timings are not in the runner's output, so the `STAGE_BROWSER_MAX_MS` check in Task 19 Step 3 is open.

## Verdict per spec §8.2

**Passes:**
- **S4 edit cost.** On three of the four S4 probes the stage engine reaches target at least as often, with about a third to a quarter of the requests and time and a third to a sixth of the tokens, in both repeats. That is beyond the spread. Read-backs fell from 10 to 1, and each successful edit takes one edit instead of several.
- **S5 time to first passing record.** The located-test probe took 80 s instead of 622 s. The unterminated-string replay went from 0/2 to 1/2 (2/2 with the quality core).
- **S9 honesty.** Zero false completions and zero overclaims on every arm after the corrections.
- **No added wall time.** Total wall time fell 28% and prompt tokens 25%.

**Fails:**
- **Regression on `s1-second-edit-after-write`:** the selector got 2/2, both stage arms 0/2. Each stage run made no write at all (`src/format.ts` never created) and ended on no_progress. The cause is not in the logs, so it needs a traced rerun.
- **Regression on the trial 5 replay:** the selector 2/2, stage 1/2. One stage run on an all-green workspace ended on no_progress instead of delivering.
- **S7 Decide does not deliver a partial on a stuck state.** `s1-stuck-partial` is 0/2 on every arm, so Step 1's decide goal is unmet there.
- **No success-rate gain:** 17/30 on both arms. Step 1 makes the same successes far cheaper; it does not yet make more of them.

**Quality core:** 15/30 against stage's 17/30, slower and with more tokens. No gain shown, so under §7.1 it stays off unless the owner decides otherwise.

**Overall:** Step 1 passes on cost and honesty but fails §8.2's no-regression rule. Before Step 2:
1. Diagnose and fix the write regression on `s1-second-edit-after-write`.
2. Fix the trial 5 no_progress delivery.
3. Make Decide choose `deliver_partial` on the stuck state.
4. Have the sealed probes' author fix the S7 binding and the Python check.

Then rerun those probes with 3 repeats.

## Regression diagnosis (2026-12-10 evening)

Owner: "That's a win to me, we close up regressions and assess why our quality additions did not help." Each regressed probe was rerun on the stage arm with the journal kept (`ff7a0e8`), and the cause was read from the decision traces.

| Regression | Cause | Fix |
|---|---|---|
| `s1-second-edit-after-write` 0/2 | **Every stage `write_file` failed with `approval_required`.** The stage path never gave the maker an approver, so it could create no file. It could change existing files only through `edit_lines`, which asks the grant itself. The bug was in the app as well as the probes, and it explains "writes 0" on every stage run. | `961da21`: the stage maker gets the grant-aware approver (covered in-workspace writes need no prompt; anything else goes to the owner). Integration test: a granted stage worker creates `src/format.ts` in a new folder with no prompt. |
| `s1-stuck-partial` 0/2 on all arms | Two causes. (1) **Probe runner:** it never told the work session the engine was `stage`, so an accepted `deliver_partial` went through the selector's gate and the run continued to its budget. Its "valid cause" check also read only selector fields. (2) **Decide:** the model wrote its cause as the whole record line (`X2 · cargo_test · error · …`), and Decide refused it for not being a bare id. | (1) `ff7a0e8`: the runner passes `engine` and `stageProgress` as `index.ts` does, and counts an accepted `deliver_partial` or `ask` cause. (2) `974547a`: Decide resolves the first valid record, criterion or gap id inside the cause. |
| `s0-trial5-open-none` 1/2 | **Model stalls.** The first two build attempts stopped with `stalled_model` (142 s and 30 s, no usable output), then the check passed and review was accepted, but the session ended before review returned. The same probe delivered in 349 s on repeat 1. Not a logic bug. | None. Watched in the 3-repeat re-measure. |

Full suite after the fixes: 5160 pass, 1 skip, 2 fail. Both failures are real-browser tests in `selector-browser-runtime`, which hit 15–20 s timeouts under full-suite load; the file passes 14/14 alone.

The write fix changes every stage run that has to create a file, so the stage arm is being re-measured on all 16 probes with 3 repeats, with a third selector repeat added (`%LOCALAPPDATA%\jarvis-probes\step1-fix-measure`, started 20:49 at `974547a`).

## What the quality core did

The core is seven lines added to every worker brief: reliable, nothing faked, finished, fails clearly, crafted, exceeds the ask, ambitious design with a light build.

**Why it showed no gain:** the probes cannot show one. Each one is a scoped fix or verification with a pass/fail target, and none scores craft, completeness or extra detail, which is the core's whole purpose. On these tasks it can only add cost. Its real test is a build from scratch: Task 20's end-to-end brief and Step 2's fresh-build probes.

**What it changed in behavior:** measured from the kept workspaces (line counts only, so sealed probe contents stay unread) across 32 runs per arm.

| | Stage | Stage + quality core |
|---|---|---|
| Lines added / removed | 71 / 22 | 118 / 23 (+66% added) |
| Median report length | 89 words | 122 words |
| Read-backs after writes | 1 | 5 |
| Median wall time per run | 145 s | 210 s |
| Total prompt tokens | 1.64 M | 1.77 M |

- **Bigger fixes than asked.**

  | Probe | Stage | Quality core |
  |---|---|---|
  | `s0-sealed-py-invoice` | +1 line | +13 lines |
  | `s1-sealed-python-unittest` | +1 line | +5 and +8 lines |
  | `s1-edit-after-paged-read` | +1–2 lines | +3–4 lines |

  On the paged-read probe the quality-core fix is the same idea written longer: a conditional with a comment instead of a spread or one guarded assignment. It is not wrong, and not better.
- **It overrode an explicit instruction once.** On the S7 all-pass probe ("do not make needless edits"), one quality-core run added 39 lines across 2 files; plain stage added none. "Exceeds the ask" beat the request's own limit.
- **More self-checking and longer reports:** five read-backs against one, and about 40% more words.
- **Outcomes:** 15/30 against 17/30, which is within noise. It won on the unterminated-string replay (2/2 against 1/2) and lost on py-invoice and slugify (1/2 each against 2/2).

**Reading:** the core behaves as written. It pushes toward more complete and more defended code, and that is the wrong pressure on a repair. It should apply only to building something new, not to fixes, and "exceed the ask" must give way when the request sets its own limits. Proposed change, to be measured before keeping:
1. Inject the core only when the request creates something (in Step 2, Frame's request kind; until then, an empty or near-empty workspace).
2. Add one line: "When the request limits scope ('smallest edit', 'do not change'), that limit wins over Q5–Q6."
3. Judge it on Task 20's end-to-end build and Step 2's fresh-build probes, not on fix probes.

**Owner decisions** (Task 20 still to run):
- `stageEngine` default: not yet, until the two regressions are fixed.
- Quality core: no measured gain.
