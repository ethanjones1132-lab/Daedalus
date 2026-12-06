# Local harness selector

**Status** Follow-up for the uncommitted selector on `fix/dd-live-m7`. The run below is the baseline. The three runtime fixes passed a scripted replay through the real chat stream, including a 52-second prefill, actual file tools, and the Python test suite. Live Qwen4 acceptance remains open.

## Fix these three regressions first

| Qwen4 run, reported by Ethan | Cause in the inspected source | Required outcome |
| --- | --- | --- |
| “What does `stock.py` do?” Prefill took 52 seconds. The direct loop aborted at 30 seconds. | `streamJarvis` routes the question correctly, then the direct body reader applies the global first-token fallback. The orchestrated local-only path already lets prefill use the bounded request budget. | Let the existing direct path answer from the file after a slow but healthy prefill. |
| Stock fix. Both changes landed and 3 unmodified tests passed on rerun. The app repeated the worker four times, then hit the turn deadline. | `engine.ts` requires legacy mode or an `onControl` callback for its green stop. The chat selector supplies neither and disables no-progress stops. A stubbed real selector/engine run reproduced five maker rounds and five passing batches. | Detach the worker on its first full pass. Finish from current check evidence and a complete deliverable report. |
| Reorder note. Qwen wrote and verified the correct two lines, then a reasoning-only choice ended the turn as partial. | `selector-model.ts` throws on empty content before the loop's correction path. Separately, `decideCompletion` has no evidence path for artifact writes without a command suite. The current router also misses the bare “Write reorder.txt…” wording. Verify routing against the exact replay prompt. | Route explicit artifact writes into the selector. Credit verified file content and finish without asking for an extra model choice. |

## Outcome

Give Qwen4 the working habits of a stronger coding agent within one chat request. It should inspect the right code, plan when useful, implement the full request, recover from concrete failures, and verify the result. Qwen4 chooses the first harness and any further harness needed to finish the work. A small job can go straight to implementation. A larger job can use several roles. Every role uses the same local model.

The app owns workspace authority, budgets, and check evidence. Qwen4 decides what to do within those boundaries. A green command is evidence for the behavior it checked. Closing the request also requires evidence for the user's actual deliverables.

## Entry and loop

Enter through `streamJarvis` when the backend is `llama_cpp`, cloud helpers are disabled, orchestration is enabled, and the Session has an active workspace. Keep the existing Direct mode, other backend routes, and Harness-page behavior. Eligible plain questions use the direct single-model loop.

Use a conservative intent cue. Explicit workspace actions enter the selector, including “fix the tests,” “audit this diff,” “run the tests,” and “write `reorder.txt` for items at 5 or under.” A path or a word such as “test” alone never establishes work intent. “What does `foo.py` do?” and “How do I write a test?” take the plain-question path. For ambiguous requests with a plausible workspace action, offer `answer` on the first choice so Qwen4 can take the direct path. Lock explicit read-only requests to read-only tool access for the turn.

1. Give Qwen4 the request, eligible harnesses, and remaining budget. Accept one JSON choice. Allow `answer` before execution only.
2. Run that harness to its boundary. Merge the report and actual tool and check evidence, then evaluate completion immediately. Finalize success in the app when the gate passes. A full worker pass ends the attachment even if the request has an open deliverable.
3. Ask Qwen4 for another role only if work remains. Give it the exact blocker and the compact handoff. Switch suggestions remain advisory. A premature `request_complete`, if retained for compatibility after the first attachment, uses the same gate and receives a specific refusal. End with the evidence and remaining work when blocked or out of budget.

Keep the original cap of four attachments and the 60-second minimum to start another. Evaluate completion after every attachment, including the fourth and when less than 60 seconds remain. A terminal decision requires no attachment budget. Pass the remaining turn deadline and cancel signal to all requests, tools, and checks. Register the existing local-slot busy guard for the whole turn and serialize selector and maker inference. The guard suppresses keep-warm and is a busy counter, so reuse the existing foreground admission contract where applicable. Keep the model and endpoint fixed for the turn. Stop on cancellation, deadline, or abandoned work. Use the existing stream finalizer to emit one terminal outcome and release the busy guard.

### Local prefill and role choice

Use the direct attempt's existing bounded request budget for prefill on selector-eligible llama.cpp turns, including the first-choice `answer` fallback. Start the allowance at request dispatch and respect the absolute turn deadline across headers and body. Keep the inter-token watchdog after semantic output starts. Heartbeats and empty deltas never extend the deadline. Keep cancellation distinct from no-progress expiry and leave the cloud first-token policy alone. Use the existing workspace read path for questions about a file.

Keep role choice cheap. Use one fixed prefix, one short state snapshot, and a closed enum such as `{"choice":"worker"}`. Request no thinking where the configured backend supports it, or use a small reasoning allowance with room for the JSON. Verify the effective settings against the pinned Qwen4 server before relying on them. The higher-effort compatibility retry in the current code should not be the default for role choice. Treat empty or truncated replies, including `finish_reason: "length"`, as invalid choices eligible for one bounded correction when work remains. Keep transport errors distinct. A terminal result derived from current evidence never depends on this request.

## Roles Qwen4 can select

| Harness | Choose it when | Guide given to the maker | Boundary |
| --- | --- | --- | --- |
| `planner` | The entry point, scope, or implementation order is uncertain. | Read the repo instructions and relevant code or tests. Leave an ordered plan with concrete paths and how to prove each deliverable. | One read-only round. Return the plan and any worker suggestion without spending a command batch on planning. A plan alone completes only an explicit planning request. |
| `worker` | The request is straightforward or the next implementation step is clear. | Follow the normal entry point. Complete the requested behavior and exercise the key success and failure cases. Report concrete changes and remaining gaps. | Scoped edits and app-owned checks. Return after the first full green batch. A failed or incomplete batch may use another round only when there is an actionable next step and budget. |
| `retry` | A named check has failed and the failure is actionable. | Use the actual failure excerpt. Find the cause, fix it narrowly, and check it again. Preserve the intended assertion and test coverage. | Seed the prior failure into the first round. A focused result cannot certify the whole request. Return to selection once the target clears or the round stops. |
| `verify` | The edits need a read-back, the request is a review, or earlier work lacks a current full check. | Read back the changed paths, trace the normal entry point, and inspect the tests against the user's requirements. Report missing behavior or weakened tests with a concrete file or check reference. | One read-only round with a full app-owned check when fresh evidence is needed. Current full evidence can be reused when scope and files are unchanged. |

Pass short role guides through the maker's existing round instruction field. The selector catalogue needs only ID, authority, when to choose it, and the round cap. Filter out `retry` until an actionable failure exists and mutating roles when writes are outside the turn's authority. The selector's `verify` harness is read-only. It uses the same local model and can return defects to the worker. It is optional when the worker already produced sufficient evidence. There is no mandatory checker, cloud escalation, or synthesis stage.

## Compact handoff

The app keeps a turn-scoped record. Each new attachment and each new maker round gets the original request and the latest relevant snapshot, even if it starts a fresh model conversation.

| Keep | Evidence source |
| --- | --- |
| Ordered plan, requested deliverables, unresolved items, next action | Short maker report. Update the existing handoff as work advances, retaining unresolved items across roles. |
| Touched paths, read-back evidence, and current change generation | Scoped tool runtime. Record successful writes and relevant reads at dispatch time, including writes before a maker failure. Bind receipts to the canonical path and content version and deduplicate paths. |
| Check scope and results | App-run sensor batch. Keep sensor ID, status, exit code, coverage of the manifest, and a small failure excerpt with the assertion or file and line when available. |
| Last harness, stop reason, advisory switch, remaining attachments and time | Engine and turn state. |

Keep the selector snapshot to about 1,500 input tokens in addition to the request and catalogue. Give the maker up to about 2,500 tokens of handoff when it needs diagnostic detail. Prioritize unresolved requirements, the latest relevant failure, and where to resume. Collapse older green results to one line and summarize path overflow. Evaluate completion from the full app-side state. Keep tool history and raw command output out of selection prompts. Mark reports and diagnostics as data. A maker claim cannot change sensor status, tool permissions, or the turn budget.

Example handoff after a failing implementation round:

```text
Worker changed src/loader.py and tests/test_loader.py.
Done: empty input returns the documented default.
Open: malformed input must return a validation error.
unittest failed, exit 1. test_malformed_input expected ValueError, got None.
Next: inspect the error branch in src/loader.py. Two attachments remain.
```

## Workspace checks and completion

Build the initial check plan on the app side before execution. Use the requested output and actual touched paths to distinguish source work from a standalone artifact. Nearby source files alone do not make a command suite relevant to a standalone artifact. A read-only review or planning request with no requested command checks can use an empty plan. A request to run checks keeps the applicable required sensors and read-only file tools. Use the nearest recognized project root for every named source path, and use the active workspace's root markers when the request names none. Include every implicated family. Validate canonical paths against the workspace, including any nested command working directories. Before accepting completion, resolve every path written during the turn and confirm that the checked inputs still match the checked workspace state. If an edit expanded the check scope, extend coverage and rerun against the expanded plan. If a written source area lacks a supported check, report that gap and leave the write turn incomplete.

| Project evidence | Required catalog checks |
| --- | --- |
| Cargo manifest or Rust source | `cargo_fmt_check`, `cargo_check`, `cargo_test` |
| JS/TS package or source | `bun_typecheck` where the package defines it. Prefer `vitest_run` when the repo uses Vitest and `bun_test` for confirmed Bun tests. The presence of a `test` script alone does not identify the runner. Missing or unsupported expected checks are gaps. |
| Python markers or source | Add `python_unittest` for unittest projects. Use fixed argv `py -3 -m unittest discover` on Windows and `python3 -m unittest discover` elsewhere. If that discovery mode does not exercise the repo's suite, show it as a coverage gap. |

The Python parser reads the runner's terminal summary from stdout or stderr. Require exit 0, an `OK` summary, and at least one executed test. `FAILED (...)`, including errors or unexpected successes, is failure. Zero tests, all tests skipped, unrecognized output, timeout, and missing executable cannot certify a pass. Apply the same meaningful-execution rule to test check results from the JS/TS and Rust runners, scoped to the whole requested suite.

Keep commands catalog-owned and apply the current tool, workspace, and sensor approval rules. The Harness-page maker assumes explicit run authorization and sets `skip_approval_gate`. Chat must use its own authority, including for read/write dispatch and locally executed project scripts. Honor sensor approvals and denials with their existing command/root/manifest binding. Surface actionable approval or unsupported-tool blockers instead of trying another role against the same denied operation.

### Completion gate

First require a finished substantive report that accounts for every deliverable. Keep stable IDs and merge by ID, so a later “read it back” report supplements earlier work and cannot erase an open item. Qwen4 assesses whether the evidence addresses the request. The app verifies the evidence pointers, workspace authority, and freshness before marking success.

Apply the evidence required by the work.

- **Source change or requested checks.** Every required sensor must pass in one full engine batch on the current change generation and scope. Failed, missing, denied, timed-out, focused, and zero-execution results cannot certify. A later mutation invalidates earlier evidence. A missing suite for a source change is still an explicit coverage gap.
- **Standalone artifact.** If the request calls for a non-executable file such as a note and the turn touched only authorized artifact paths, a command suite may be unnecessary. Require a successful write and subsequent read of the same current file content, plus a maker or `verify` report that checks the requested content against the inputs and constraints. For the reorder note, that means checking the threshold and vendor names against the stock data and accounting for the untouched `note.txt`. A write receipt, file existence, or a report of having read the file without a matching tool receipt is insufficient. Any source or config edit, required command check, or coverage gap keeps its own verification requirement.
- **Read-only deliverable.** Require the requested plan, review, or findings with the reads that support it. Command checks explicitly requested by the user still apply.

Revalidate scoped evidence before closing the turn. Preserve the existing cancellation and abandonment outcomes. Report command results and artifact read-back independently, so a verified note can finish with “Command checks: none required” and a short description of what was verified.

Assemble the final answer from the retained report and trusted check results. Show what changed or was found, what actually ran, and what remains open. A later verification report supplements earlier implementation output. On cap, cancellation, failed verification, or backend failure while work remains, show the partial result and the blocker through the existing chat stream.

## Builder map

| Area | Existing seam and required change |
| --- | --- |
| Turn routing and visibility | `server-jarvis/src/index.ts` (`streamJarvis`) and `harness/selector-gate.ts`. Fix explicit write intent and direct prefill. Reuse the normal finalizer for exactly one terminal event and one persisted answer. |
| Role selection and finish | `harness/selector-loop.ts`, `selector-gate.ts`, and `selector-model.ts`. Evaluate the completion gate after ingesting attachment evidence and before another choice. Merge reports by deliverable ID. Handle empty and length-limited results as bounded invalid choices when the work is still open. |
| Engine and evidence | `harness/engine.ts`, `execution.ts`, and `maker-tools.ts`. Give `singleAttachment` its own green stop with the same pass predicate as the selector. Preserve the narrated report and bridge trusted read receipts alongside the existing write capture. Seed retry state explicitly and distinguish a focused observation from an eligible full batch. |
| Checks and authority | `harness/manifest.ts`, `commands.ts`, and `sensors.ts`. Keep one validated check plan per generation of the scope. Today sensors run in `manifest.project_root`. If supporting nested projects, bind each command to its validated root through the existing spawn and approval boundary. Until that path is supported, show the uncovered project rather than checking the wrong directory. |

## Acceptance

- **Question.** Through the real direct chat route with a fake clock and local SSE, emit the first semantic token at 52 seconds. Require a file-grounded answer and one successful terminal event. Also exercise a genuinely stalled request, cancellation, and unchanged cloud timeout behavior.
- **Stock fix.** Through the real chat selector and engine, model one worker round that fixes `receive` and the `low` boundary. Let the three-test suite pass. Assert one maker round, one final check batch, zero subsequent choice calls, unchanged tests, and one successful terminal event. A green batch with an open requirement must still detach and return to role selection.
- **Reorder note.** Route the exact write prompt through chat. Check both expected lines in `reorder.txt` and unchanged `note.txt`. Model a successful tool-backed read-back and make any subsequent choice call fail the test. Also test empty `length` while work is open, stale or missing reads, a wrong artifact, and a source edit with no suite.
- **Role continuity.** A planner's ordered plan reaches the worker. A concrete failure reaches retry on its first round. Verify cannot mutate. A later role retains earlier deliverables and changes, including a write followed by maker failure. A large transcript never leaks into the next selection prompt.
- **Verification integrity.** Start with a failing unittest and refuse completion. After repair, require a fresh full green batch. Cover focused retry, stale evidence after a later edit or workspace change, zero and skipped tests, nonzero exit with an `OK` line, timeout, denied commands, and a green batch with an unresolved requirement. Cover mixed roots, new source areas, runner identification, and the separate gates for a no-command review, a verified artifact, and a source edit with missing checks.
- **User-visible outcome.** Follow the real chat path through a refusal and successful completion. Assert one terminal event and a final response that distinguishes the delivered work, real check results, and unresolved items.

### Qwen4 outcome check

Replay the three reported turns through Jarvis against the pinned Qwen4 server before closing this follow-up. Independently check the answer and files, and record outcome, prefill time, maker rounds, check batches, and selector calls. Then compare the previous local route with the repaired selector using the same Qwen4 checkpoint, starting workspaces, tool access, permissions, and turn deadline. Include a small feature, a multi-file feature with acceptance criteria, a regression with a failing unittest, and a read-only review. Start each arm from a clean copy of each fixture. Score independently checked deliverables, regressions, and false completion, alongside wall time, model calls, and tokens. Require more correctly completed editing tasks, zero false completion in the selector fixtures, and no write in the read-only review. Report counts and budget use. Implementation tests show the contract works. This comparison is what establishes whether Qwen4 produces better builds.
