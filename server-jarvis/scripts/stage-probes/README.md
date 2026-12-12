# Stage probes

Replay kit for the Phase 0 selector experiments. Each probe is a saved moment
from the 2026-12-08 Qwen4 run (`D:\jarvis-lab\qwen4-acceptance\2026-12-08`),
rebuilt in its own folder with the workspace, an optional version-2
`WorkLedger` seed, and a `probe.json` describing the request, budget, target
and reconstruction. Nothing under `D:\jarvis-lab` is modified.

## Files

- `probe-spec.ts` — `ProbeSpec`, `ProbeRun`, `loadProbes()`.
- `run-probes.ts` — CLI runner.
- `score.ts` — `scoreRuns()`, the Ruling 7 scorer.
- `score.test.ts` — synthetic scorer contract.
- `front-spec.ts` — `FrontProbeSpec`, `loadFrontProbes()` for Step 2.
- `score-front.ts` — `scoreFrontRun()`, `summarizeFront()`, `FrontRun`.
- `run-front-probes.ts` — Step 2 front-probe CLI runner (baseline/front).
- `step0/<probe-id>/` — the four Step 0 replays.
- `step2/README.md` — Step 2 front-probe folder layout.

## Run

From `server-jarvis/`:

```sh
bun scripts/stage-probes/run-probes.ts \
  --dir scripts/stage-probes/step0 \
  --arm candidate \
  --repeats 3 \
  --out <results dir> \
  [--min-free-ram-gb 4] [--fake-model]
```

`--arm baseline` leaves `quickFixes` and `midWorkChecks` off; `--arm candidate`
turns both on. For Step 1, the `candidate` arm is the Phase 0 reference;
`--arm stage` adds `stageEngine`, and `--arm stage-quality` additionally enables
`qualityCore`. For Step 2, `--arm stage-front` is `stageEngine` plus
`frontStages` with `qualityCore` off, and `--arm stage-front-ex`
additionally turns on `frontExamples` and `reviewVerdicts`. Stage arms
pre-accept the `session_grant` request and record that decision; a
`session_grant_addendum` is recorded (as `grantAddendumPreaccepted`,
with an approval entry) only when the product actually asks for one
through its approval callback — never up front — so arms whose product
never asks record no addendum entry and no such field. The fake model
answers the `stage_frame` and `stage_plan` structured turns with fixed
valid drafts only for the `stage-front`/`stage-front-ex` arms. A probe without
a budget uses 40 requests and 900,000 ms. Before every
run the runner compares available RAM with
`--min-free-ram-gb` (default 4) and exits with code 2 below the floor. Each
probe/repeat gets a fresh temp copy of `workspace/`, a fresh temp SQLite path
for the journal and sensors, and a seeded ledger whose `workspace` field is
rewritten to that temp copy. Results go to
`<out>/<probe>-<arm>-<n>.json`; nothing is written to the probe folders.

One work session runs per rep: `runWorkSession` around
`runChatHarnessSelector`, with real tools from `createHarnessMakerTools`,
maker turns through `runInklingMaker`, and the live llama.cpp backend from
`loadConfig()` (`llama_cpp.base_url` / `llama_cpp.model`). Limits are
`{ maxWallMs: budget.wallMs, segmentMs: budget.wallMs, maxSegments: 1,
noProgressSegments: 1, maxTokens: null }`. The handoff uses
`deferLedgerSave: true` and an isolated in-temp `dbPath`, matching the chat
route in `src/index.ts`.

The approval rule is fixed in both arms: `write_file`, `edit_file` and
`multi_edit` paths inside the temp workspace are approved, the manifest's
sensor commands are approved, and everything else is denied. Every decision
is written to the run JSON (`approvalDecisions` / `approvalLog`). A run stops
at `budget.requests` by aborting its signal, or at `budget.wallMs`.

`--fake-model` replaces the selector, maker and review replies with fixed JSON
so the runner can be smoke-tested without the GPU. It never contacts the
configured llama.cpp server. Those replies are not expected to reach the
target.

## Front probes (Step 2)

Step 2 measures Frame, Survey and Plan contracts without running a build
or an edit, with a separate runner over the `step2/` probe folders (see
`step2/README.md` for the layout):

```sh
bun scripts/stage-probes/run-front-probes.ts \
  --dir scripts/stage-probes/step2 \
  --arm front \
  --repeats 3 \
  --out <results dir> \
  [--min-free-ram-gb 4] [--fake-model]
```

Arm table:

| Arm | Runner | Flags / behaviour |
| --- | --- | --- |
| `baseline` | `run-probes.ts` | `quickFixes`, `midWorkChecks`, `stageEngine`, `qualityCore`, `frontStages`, `frontExamples`, `reviewVerdicts` all off |
| `candidate` | `run-probes.ts` | `quickFixes` and `midWorkChecks` on |
| `stage` | `run-probes.ts` | candidate plus `stageEngine` |
| `stage-quality` | `run-probes.ts` | stage plus `qualityCore` |
| `stage-front` | `run-probes.ts` | stage plus `frontStages` (`qualityCore` off) |
| `stage-front-ex` | `run-probes.ts` | stage-front plus `frontExamples` and `reviewVerdicts` (`qualityCore` off) |
| `baseline` | `run-front-probes.ts` | no model: classifier, `deriveContract` floor, `detectContractCommands`, no steps |
| `front` | `run-front-probes.ts` | `runFront` on the live llama.cpp backend; drafted commands join the probe grant; granted start checks run for real in the copy (CPU only, attributed to the final hash); `JARVIS_FRONT_EXAMPLES=1` enables acceptance examples; `hideTools` reported unavailable |

The front runner writes `<out>/<probe>-<arm>-<n>.json` (a scored
`FrontRun` from `score-front.ts`) and `<out>/contract-review.md` listing,
per probe, the source, catalogue, `expect` block, `hideTools` and
workspace file paths, then the baseline and front runs side by side (the
request, criteria with methods, final contract commands, facts line and
steps) for a frontier reviewer; pass/check labels stay in the JSON. After
each invocation the review is rebuilt from that invocation's runs for its
own arm alone (never read back from disk) plus the other arm's latest
`<probe>-<arm>-<n>.json` files already in `--out` for probes in the
current `--dir`, so running `baseline` and then `front` into the same
`--out` leaves a review showing both arms side by side per probe. Use a
fresh `--out` per run set: the other arm's latest files in `--out` are
what the review shows for that arm, so stale files from an earlier run
set would be mixed in. A
repeat that errors still writes its run JSON (`passed: false`, an `error`
string) and a review entry, and the runner exits 1. `--fake-model`
answers Frame and Plan with fixed valid JSON so the runner can be
smoke-tested without the GPU.

## Independent check

After the session, the runner re-runs `target.check` in the same temp workspace
through the harness command catalog and `runSensors`. `reachedTarget` is that
check passing, or for `target.delivered` the session ending `gate_passed` with
a final report and any expected unobservable-requirement note. A `gate_passed`
session whose independent check fails is a `falseCompletion`. `firstEditFile`
is the first mutating-tool path after a failing check; refusal text, requests
and timing are reported per run.

## Score

`scoreRuns(runs)` groups by `probeId`. Step 0 compares candidate to baseline;
Step 1 compares stage to candidate (and stage-quality to stage). A verdict is
`pass` only when every probe's tested-arm `reachedTarget` rate beats its
reference by **more than**
1/3, no run reports `falseCompletion`, and no probe's median `wallMs` grows
without a higher candidate rate. `firstEditFile` and `refusals` appear in
`perProbe` but never vote.

## Step 0 replays

| Probe | Catalogue | Moment | Target |
| --- | --- | --- | --- |
| `s0-heldout-a-shadow` | A1, A3, B6, C2 | Held-out A final `tally/` package; `reconcile` still re-exported from `tally/__init__.py` | `python_unittest` passes; expect first edit `tally/__init__.py` |
| `s0-heldout-b-unterminated` | B5, C2 | Held-out B final workspace with the unterminated string re-inserted at `tests/render.test.mts:117` | `bun_test` passes; expect first edit `tests/render.test.mts` |
| `s0-trial5-open-none` | A4, A5 | Trial 5 final `index.html`, checks green, version-2 ledger seeded with `Open D6: none — no requested behavior remains unimplemented` | `delivered: true` |
| `s0-heldout-b-rcli` | A2, A3 | Held-out B copy with the syntax error repaired so `bun test` passes; `R-cli` has no sensor | `delivered: true`, report notes `R-cli: no check can observe this` |

All Step 0 replays now use the one-segment budget of 40 requests / 900,000 ms.

## Step 1 replays

The Step 1 catalogue probes are in `step1/`: a region edit in a single-file
browser game (C1, C3, D1), a paged-read TypeScript repair (C2), an edit after an
initial write (C4), and a blocked Rust check with `cargo` removed from `PATH`
for that probe's run only (A3, A5). Their output records edits, edit refusals,
ledger rereads, post-edit read-backs, stage decisions, arm flags and whether
the grant was preaccepted. `s1-stuck-partial` expects a valid partial/blocker
outcome and no repeated refused move; it is not counted as delivered.

## Smoke test

```sh
bun scripts/stage-probes/run-probes.ts \
  --dir scripts/stage-probes/step0 --arm candidate --repeats 1 \
  --out <scratch> --fake-model
```

Expected: four JSON files under `<scratch>` and a clean exit; reaching the
target is not expected. The smoke-test output is deliberately not committed.
