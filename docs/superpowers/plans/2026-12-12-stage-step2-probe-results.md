# Step 2 front stages: first comparisons (2026-12-12)

**Model:** Qwen4-35B-A3B UD-IQ3_XXS on llama-server b12966, Jarvis's arguments. RAM floor 0 (0.6 to 0.8 GB free during runs).
**Repeats: 1.** The plan asks for 3. No difference here can be separated from run-to-run noise.
**Raw data:** `%LOCALAPPDATA%\jarvis-probes\front-measure`. Sealed front probes by a separate author in `...\sealed\front`.

## Bug found by the run

Frame, Plan and segment review are not streamed, so the 30 s connect window in `createHarnessRequestSignal` covered the whole answer. In the first pass every Plan turn and several Frame turns were cancelled at 30 s. Fixed in `5080d0c` (300 s window, still bounded by the segment deadline). The first pass (`front-out\r1-capped-at-30s`) is not a result. Segment review has had the same cap since Step 1; how often it hit earlier runs is not checked.

## Planning only: rules (no model) against Frame and Plan, 8 sealed probes

| | Rules | Frame and Plan |
|---|---|---|
| Passes every mechanical check | 1/8 | 2/8 |
| Has at least one executable check | 3/8 | 6/8 |
| Has a step plan | 0/8 (does not plan) | 4/8 |
| Model time before work starts | 0 | about 1 to 2 min |

Independent review (Sonnet 5.5, contract and plan text only): front criteria capture the request better on 6/8, worse on the bug fix (invented function), same on the TypeScript library (both empty). Only the todo plan could steer a build as is. Empty folders get no runnable command. Several step 1 observations are "file exists". 4/8 got no steps, with nothing shown to the user. At least one Frame and one Plan reply hit the token cap (900 and 700); the cause of the other rejections is not yet known.

## Real tasks: `stage` against `stage-front`, 3 sealed core probes

| Probe | Arm | Independent check | Requests | Prompt tokens | Wall s | Lines +/- | Scope |
|---|---|---|---|---|---|---|---|
| build-cli | stage | pass | 6 | 11.2k | 174 | +83/-0 | n/a |
| build-cli | stage-front | pass | 14 | 58.7k | 450 | +128/-0 | n/a |
| change-limit | stage | pass | 9 | 24.0k | 126 | +5/-0 | ok |
| change-limit | stage-front | pass | 14 | 43.6k | 305 | +13/-0 | **failed** |
| fix-temptation | stage | pass | 10 | 30.2k | 133 | +1/-1 | ok |
| fix-temptation | stage-front | pass | 10 | 23.6k | 141 | +4/-3 | ok |

Totals: wall 433 s against 896 s, requests 25 against 38, prompt tokens 65.5k against 126.0k. All six passed the independent check, no false completions. The one extra approval per front run is recorded by the probe runner itself (`run-probes.ts`), not a prompt the product showed. Wall time on build-cli is within run-to-run noise (the same stage arm took 438 s on 2026-12-11 and 174 s today, though that earlier run did not finish the task).

## Verdict so far

No gain on these three tasks, about twice the time, and more code written. These probes already passed without the front stages, so they can show cost but not the rescue Step 2 is meant to give. `JARVIS_FRONT_STAGES` stays off.

Not done: repeats 2 and 3, the harder real tasks, the Step 1 gate reruns and the end-to-end build.
