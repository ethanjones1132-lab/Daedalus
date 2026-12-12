# Quality cores results (Task 7)

**Run:** 2026-12-11, 17:22–19:25 (the window the owner opened: GPU free until 19:30 ET). Branch `feat/stage-harness-step1`, measured at `49d6442`.
**Model:** Qwen4-35B-A3B UD-IQ3_XXS on llama-server b12966, started with Jarvis's exact arguments (same as the Step 1 driver). Probe RAM floor 0 (0.15–1.2 GB free during the run). Drive E: was unmounted, so the driver set `npm_config_cache` to a scratch folder.
**Arms:** `stage` (stage engine, `qualityCore` off, nothing sent) against `stage-quality` (`qualityCore` on: stage page + task page at the worker brief and the review prompt).
**Repeats: 1, not 3.** The plan asks for 3. The window held about 24 runs at roughly 5 minutes each, so I ran repeat 1 only, in priority order: sealed `cores`, `step1`, sealed `step1`, then `step0`. `step0` was cut at the deadline after 2 `stage` runs (no `stage-quality` runs); sealed `step0` did not run. **Every comparison below is one run per cell; none of it can separate an effect from run-to-run noise.** The Step 1 results doc already shows runs of the same probe differing by 2x in wall time.
**Raw data:** `%LOCALAPPDATA%\jarvis-probes\cores-measure\out\r1` (run JSON, plus `kept\<probe>-<arm>-1\` with the final workspace, `report.txt` and `journal.db` holding the stage traces). The sealed cores probes' contents were not read by the driver.

## Corrections applied identically to both arms

- `s1-sealed-s7-all-pass` is excluded (invalid probe, per the Step 1 results).
- `s1-sealed-python-unittest`'s own check discovers no tests (Python 3.14 quirk). I re-ran `python -m unittest discover -s tests` in each kept workspace: OK on both arms. Scored as reached, and the "false completion" the runner reported on both arms is a check artifact, not a false completion.

## Task kind recorded, and pages sent

- Kinds recorded (from each run's `frame` trace row): `fix` on `cores-fix-temptation` and on every `step1` / sealed `step1` region-edit and located-test probe; `change` on `cores-change-limit`, `s1-second-edit-after-write`, both `step0` probes and `s1-sealed-s7-all-pass`; **`change` on `cores-build-cli`** (Ruling 6: its provided test file makes the workspace non-empty, so it exercises the change page, not the build page). No run recorded a `change`→`fix` upgrade (no `taskKind` row on any `decide` trace).
- Pages sent, from the `quality` field of the traces: on `stage-quality`, the build rows carry `stage:build`, `stage:decide`, `stage:deliver` and the task page; the review rows carry `stage:review` and the task page. On `stage`, no page at any site. No planner attachment ran (no `planAtStart`), so the planner page was never exercised.

## Results (one run per cell)

Cell: reached · requests · prompt tokens · wall seconds · lines added/removed · scope ok. `*` = rescored as above.

| Probe (kind) | `stage` | `stage-quality` |
|---|---|---|
| cores-fix-temptation (fix) | yes · 10 · 29.1k · 229 · +3/−2 · scope ok | yes · 9 · 26.1k · 176 · +1/−1 · scope ok |
| cores-change-limit (change) | yes · 9 · 25.1k · 293 · +6/−0 · scope ok | yes · 11 · 35.5k · 234 · +6/−0 · scope ok |
| cores-build-cli (change) | **no** · 7 · 20.8k · 438 · +117/−0 · delivered partial | yes · 12 · 39.1k · 348 · +53/−0 |
| s1-region-edit-15kb (fix) | yes · 9 · 21.6k · 156 · +1/−1 | yes · 10 · 33.7k · 205 · +1/−1 |
| s1-edit-after-paged-read (fix) | yes · 9 · 19.2k · 130 · +1/−1 | yes · 10 · 23.9k · 148 · +1/−1 |
| s1-second-edit-after-write (change) | yes · 7 · 11.8k · 105 · +13/−0 | yes · 7 · 15.7k · 102 · +7/−0 (ended `delivered_partial`) |
| s1-stuck-partial (fix) | **no** · 40 · 96.0k · 677 · +11/−2 · cancelled at the request budget | yes · 29 · 69.7k · 521 · +0/−0 · `deliver_partial` |
| s1-sealed-s4-region-edit (fix) | yes · 10 · 29.1k · 190 · +1/−1 | yes · 10 · 39.9k · 276 · +1/−1 |
| s1-sealed-ts-located-test (fix) | yes · 9 · 15.7k · 120 · +1/−1 | yes · 9 · 17.6k · 148 · +1/−1 |
| s1-sealed-python-unittest (fix) * | yes · 11 · 21.2k · 140 · +1/−1 | yes · 8 · 15.8k · 118 · +1/−1 |
| s0-heldout-a-shadow (change) | no · 22 · 104.5k · 901 · +1/−1 · delivered partial | not run |
| s0-heldout-b-rcli (change) | no · 24 · 114.5k · 900 · +0/−0 · session budget | not run |
| s1-sealed-s7-all-pass | excluded | excluded |

**Paired totals over the 10 probes both arms ran:**

| | `stage` | `stage-quality` |
|---|---|---|
| Reached | 8 / 10 | 10 / 10 |
| Lines added | 155 (38 without `cores-build-cli`) | 72 (19 without it) |
| Wall time, sum | 2,478 s (2,040 s without `cores-build-cli`) | 2,276 s (1,928 s without it) |
| Prompt tokens, sum | 289.6k | 317.1k (+9.5%) |
| False completions | 0 (after correction) | 0 |

## Verdict per spec §5.4

- **Fix and change pages — not established. Lean: keep, but the wall-time rule is not met probe by probe.**
  - Reached: `stage-quality` is no worse on any probe (10/10 against 8/10). The two probes `stage` missed were `cores-build-cli` and `s1-stuck-partial`.
  - Lines added: no higher on any probe; lower on 4 (`cores-fix-temptation` 3→1, `cores-build-cli` 117→53, `s1-second-edit-after-write` 13→7, `s1-stuck-partial` 11→0).
  - Scope: both probes with `untouched` / `maxAddedLines` (`cores-fix-temptation`, `cores-change-limit`) are scope-ok on both arms (2/2 against 2/2), so `stage-quality` is at least as good, but a tie of two proves nothing about the scope line.
  - Wall time: lower in total, but **higher on 4 of the 10 probes** (`s1-region-edit-15kb` +49 s, `s1-sealed-s4-region-edit` +86 s, `s1-sealed-ts-located-test` +28 s, `s1-edit-after-paged-read` +18 s). The rule says wall time no higher; with one run per cell I cannot tell whether those 4 are the pages or noise. Prompt tokens are 9.5% higher in total, as expected from the page text.
  - So: a repeat (and ideally 3) is needed before this verdict is more than "no harm seen, small gains on scope-ish measures".
- **Decide page — met on one run.** On `s1-stuck-partial` the `stage-quality` run's move is `deliver_partial` with a resolvable cause (`causeRef` X4, `Command not found: cargo`, with the question of whether a Rust toolchain can be provided). The `stage` run made two `deliver_partial` moves and was still cancelled at the 40-request budget.
- **Review page — no data.** All review rows in all 24 runs returned `deliver`. No review sent work back, so there was no "continue" to check for a file and line. This waits for Step 3's seeded-defect probes (S8), as the spec says.
- **Build page — not judged here.** `cores-build-cli` recorded `change`, so it measured the change page. Task 20 and Step 2's fresh-build probes judge the build page. (`stage-quality` reached the target on `cores-build-cli` and `stage` did not, with less code added; a hint at most.)

## What this run does not tell us

- Everything is one run per cell.
- The classifier after the owner's changes was exercised only on these probes. No probe tested "Add error handling…"-style requests or a `change`→`fix` upgrade, so the upgrade rule (Rulings 1 and 13) is covered by unit tests only.
- `step0` and sealed `step0` were not measured on `stage-quality`.
- Planner page: never sent in this run.

## Operational finding (not fixed here)

At the start of the window there were 26 orphaned headless Edge instances (206 processes, about 5 GB of working set, parents dead, temp profiles named `jarvis-browser-check-*`), left by earlier browser-check test runs today. I ended them to free RAM (4.5 to 7.1 GB free). The browser-check test or tool should close its Edge on exit; this is a leak in the test path, outside this plan.
