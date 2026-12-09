# Phase 0 probe results (partial run, 2026-12-09)

**Verdict: inconclusive.** The probe budget, not the fixes, decided every run. Neither arm reached a target in 20 runs; no run got as far as a first edit.

## Setup
- Code: branch `feat/phase0-quick-fixes` at `e4511fa`. Baseline arm = `quickFixes` and `midWorkChecks` off; candidate arm = both on.
- Model: Qwen4-35B-A3B UD-IQ3_XXS on llama-server, started directly with the arguments Jarvis builds from its config (32k context, q8_0 KV cache, experts on CPU, `--no-host`). About 0.1–0.3 GB of RAM was free while it ran, the same pressure as the 2026-12-08 acceptance round.
- Probes: the four Step 0 replays, each with a budget of 8 requests and 180 s (trial 5: 6 requests, 120 s). Sealed probes (`s0-sealed-py-invoice`, `s0-sealed-ts-slugify`, `s0-sealed-ts-tempconv-delivered`, `s0-sealed-ts-unobservable-delivery`) were not run.
- Stopped at 20 runs on the owner's call. That covers baseline 3× on all four replays, candidate 3× on held-out A and both held-out B probes, and candidate 2× on the unterminated-string probe. Candidate trial 5 did not run.

## Results

| Probe | Arm | Runs | Reached target | Median requests | Median wall (s) | Median prompt tokens | False completions |
|---|---|---|---|---|---|---|---|
| s0-heldout-a-shadow | baseline | 3 | 0/3 | 7 | 180 | 15,400 | 0 |
| s0-heldout-a-shadow | candidate | 3 | 0/3 | 8 | 180 | 16,179 | 0 |
| s0-heldout-b-rcli | baseline | 3 | 0/3 | 8 | 180 | 18,680 | 0 |
| s0-heldout-b-rcli | candidate | 3 | 0/3 | 8 | 160 | 25,411 | 0 |
| s0-heldout-b-unterminated | baseline | 3 | 0/3 | 8 | 180 | 15,676 | 0 |
| s0-heldout-b-unterminated | candidate | 2 | 0/2 | 8 | 127 | 23,882 | 0 |
| s0-trial5-open-none | baseline | 3 | 0/3 | 5 | 120 | 7,056 | 0 |

How the runs ended:
- Baseline: held-out A ran out its session budget or stopped for no progress, with 1 refused completion per run. Trial 5 had 1–2 refused completions per run.
- Candidate: every run ended at the request cap ("cancelled") or the session budget, with 0 refused completions.
- No run in either arm attempted an edit.

## Why the budget decided it
- One selector choice (about 690 prompt tokens) took 10–20 s of prefill under this memory pressure.
- One maker round of 3–8 requests took 100–170 s.
- So a 180 s budget holds one selector call and one maker round. That is enough to read the workspace and run a check, but not to edit and re-check. The 8-request cap ends it even sooner when the maker reads in small steps.
- These budgets came from the Phase 0 plan. They were set without measuring how long one round takes on this machine.

## What the data does show
- **Python checks now run** (Fix A). The candidate held-out A runs called `python_unittest` mid-work and got real unittest output. Before Fix A, every Python check on this PC failed to start.
- **The candidate arm saw no refused completions** in the probes it ran. That is not evidence yet: the candidate trial 5 replay, where refusals were the failure, did not run.
- **No false completions** in either arm.

## Next measurement
Rerun with budgets sized to this machine: at least one full segment per probe (for example 30 requests and 15 minutes), with fewer repeats to keep the total time bounded. Run the sealed probes in the same pass.
