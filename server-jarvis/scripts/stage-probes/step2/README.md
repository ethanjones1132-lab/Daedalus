# Step 2 front probes

Front probes measure the Frame, Survey and Plan stages in isolation: what
contract criteria and commands a run derives, and what steps it plans,
without running any build or edit. Sealed probe folders are written by a
separate author and copied in only for a measurement campaign; implementers
do not read them.

## Folder layout

Each probe is one folder under this directory:

```
step2/
  <probe-id>/
    probe.json
    workspace/          optional initial workspace files
```

`probe.json` is a `FrontProbeSpec` (`../front-spec.ts`):

```json
{
  "id": "front-example",
  "step": 2,
  "source": "replay",
  "catalogue": ["A1"],
  "request": "Fix the failing check in main.ts.",
  "hideTools": ["cargo"],
  "expect": {
    "minCriteria": 2,
    "methodsInclude": ["command"],
    "commandIncludes": ["bun test"],
    "stepOneObservation": "file",
    "maxSteps": 4
  }
}
```

- `id` must match the folder name.
- `step` is always `2`; `source` is `replay` or `sealed`.
- `catalogue` lists the failure-mode catalogue ids the probe targets.
- `request` is the user message handed to the classifier and the front stages.
- `workspace` (optional) names the subfolder holding the initial files,
  replacing the default `workspace/`. A probe with no workspace folder
  starts from an empty folder.
- `hideTools` (optional) lists tools the survey must report as missing
  (`bun`, `node`, `python`, `cargo`), for probes about unrunnable checks.
- `expect` states what a good contract and plan for this request must
  satisfy. Every key is optional: `minCriteria` (at least this many
  criteria), `methodsInclude` (each listed observation method occurs at
  least once), `commandIncludes` (each string is a substring of some
  joined command argv), `stepOneObservation` (`command`, `browser_probe`
  or `file` — the kind of step 1's observation), and `maxSteps`.
  `commandIncludes` is matched against the final contract commands in
  both arms: the baseline arm's detected commands after the survey
  downgrades unrunnable ones, and the front arm's `runFront` commands
  after frame validation, survey downgrade and the grant addendum.
  The step-based keys (`stepOneObservation`, `maxSteps`) apply only to
  the front arm; the baseline arm plans no steps, so they are excluded
  from its checks.

Scoring gate (`scoreFrontRun`): a run passes only with at least one
executable criterion, every check holding, `commandsRunnable` true (every
surveyed contract command was runnable) in both arms, and — front arm
only — `stepOneRunnable` true and a prediction on every step. A baseline
run can therefore pass on contract-only checks. A repeat that errors
still writes its run JSON (`passed: false`, an `error` string) and a
contract-review entry, and the runner exits 1. Failed repeats now count
in the pass-rate denominators: an errored repeat is a recorded
`passed: false` run, so it lowers its arm's pass rate instead of dropping
out of the summary.

## Run

From `server-jarvis/`:

```sh
bun scripts/stage-probes/run-front-probes.ts \
  --dir scripts/stage-probes/step2 \
  --arm front \
  --repeats 3 \
  --out <results dir> \
  [--min-free-ram-gb 4] [--fake-model]
```

- `--arm baseline` uses no model: the task classifier, the `deriveContract`
  floor, `detectContractCommands`, a survey for command runnability (whose
  unrunnable commands are downgraded from the final contract), and no
  steps.
- `--arm front` calls `runFront` against the live llama.cpp backend from
  `loadConfig()`. Drafted commands join the probe grant whenever one
  exists; `hideTools` are reported unavailable by the survey probe.
- `--fake-model` answers Frame and Plan with fixed valid JSON so the
  runner can be smoke-tested without the GPU. It never contacts the
  configured llama.cpp server.

Before every run the runner compares available RAM with
`--min-free-ram-gb` (default 4) and exits with code 2 below the floor.
Each probe/repeat gets a fresh temp copy of its workspace folder; nothing
is written to the probe folders.

## Output

Results go to `<out>/<probe>-<arm>-<n>.json` (a scored `FrontRun`, see
`../score-front.ts`) plus `<out>/contract-review.md`. Per probe the review
shows the source, catalogue, `expect` block, `hideTools`, workspace file
paths (paths only, at most 60), then the baseline run and the front runs
side by side under the probe heading, each with the criteria and their
observation methods, the final contract commands, the survey facts line
and the steps. Mechanical pass/check labels stay in the JSON only, not in
the reviewer-facing text. After each invocation the review is rebuilt
from that invocation's runs for its own arm alone (never read back from
disk) plus the other arm's latest `<probe>-<arm>-<n>.json` files already
in `--out` for probes in the current `--dir`, so running `baseline` and
then `front` into the same `--out` leaves a review showing both arms side
by side per probe. Use a fresh `--out` per run set: the other arm's
latest files in `--out` are what the review shows for that arm, so stale
files from an earlier run set would be mixed in. The local model never
judges; quality verdicts
come from a frontier reviewer reading `contract-review.md`.

## Smoke test

```sh
bun scripts/stage-probes/run-front-probes.ts \
  --dir scripts/stage-probes/step2 --arm front --repeats 1 \
  --out <scratch> --fake-model --min-free-ram-gb 0
```

Expected: one run JSON per probe plus `contract-review.md`, and a clean
exit. Reaching the probe expectations is not expected under the fake
model. The smoke-test output is deliberately not committed.
