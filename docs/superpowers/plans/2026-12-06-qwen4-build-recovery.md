# Qwen4 build completion and recovery plan

**Goal** — From one ordinary workspace request, Jarvis should select the appropriate harness, carry verified progress across interruptions, and deliver an artifact the user can run. A bounded failure should tell the user exactly what exists and what remains.

**Implementation baseline** — Use the source that produced the installed December 6 package. The recorded base is `8c68ac4` **plus uncommitted changes** in `C:/Users/ethan/.codex/worktrees/daedalus-inference-recovery/home-base-recovered`. Some selector files are untracked there. Preserve and identify that full source snapshot before implementation. Paths below are relative to it. The related design is `docs/superpowers/specs/2026-12-05-local-harness-selector-design.md`.

**Architecture** — The Bun server owns routing, Tool runtime evidence, budgets, and verification. Extend its existing selector journal and task contract. The Native surface owns Session history and terminal runs. The React UI presents the same durable outcome on failure, retry, and reload. Qwen4 continues to choose the appropriate role within an eligible work request.

## Failures this plan must cover

| December 6 attempt, Eastern | Observed failure | Change that addresses it |
| --- | --- | --- |
| 12:46 PM, original build | The selector missed the request. Cold prompt processing took 89 seconds. A request timer cut off active generation. The morning attempt had also aborted at about three minutes. | Route by requested action and Session context. Give healthy local generation the remaining turn budget. |
| 12:50 PM, first continuation | Jarvis saved a task list, then aborted generation 180 seconds into the next request. | Resume the original objective and retain the plan. Distinguish time spent making progress from a stalled stream. |
| 12:53 PM, retry | Both approved writes succeeded. The next request aborted. Files survived, but the Session lacked an assistant handoff identifying the missing engine. | Journal observed effects as they happen and expose a resumable partial result. |
| 1:11 PM, retry | Nine list/read calls preceded a 4,096-token completion-limit error. | Give the worker the pending deliverable, use bounded edits, and recover from a truncated generation inside the turn. |
| 1:16 PM, engine-specific continuation | Eleven list/read calls consumed ten model rounds. Repeated CSS pages produced no engine write. | Track useful read coverage, redirect stalled work while budget remains, and verify the requested behavior before delivery. |

## 1. Route new work and continuations correctly

**Owners** — `server-jarvis/src/harness/selector-gate.ts`, `harness/chat-selector.ts` under the same source root, and the route selection in `server-jarvis/src/index.ts`.

- [ ] Add a table-driven regression using the exact three saved prompts. Include “How do I build this?”, “Explain why the build failed”, a read-only audit, an unrelated new request during unfinished work, and “continue” in a Session without unfinished work.
- [ ] Have the route decision consume the current message, existing backend and mode eligibility, and a scoped unfinished objective when available. Recognize requests to produce an artifact in ordinary language. Resolve a continuation against its original objective. Keep questions available through Direct and honor explicit mode and permission choices.
- [ ] Record the selected route and its reason at dispatch, before a model call can fail. Through the normal chat endpoint, prove that the original request enters the selector, the nudges resume the work once a checkpoint exists, and the question controls retain their intended route. Use scripted responses for this gate.

## 2. Make time limits distinguish progress, stalls, and expiry

**Owners** — `server-jarvis/src/orchestration/turn-budget.ts`, `src/stream-liveness.ts`, and the local request and body-reader paths in `src/index.ts` under `server-jarvis`. Check the selector and maker call paths for the same failure mode.

- [ ] Reproduce the incident under a virtual clock. Spend 89 seconds in prefill, then stream valid tool arguments past 180 seconds with time left on the turn. Assert that the complete tool call executes exactly once. Exercise a genuinely silent backend, repetitive reasoning, expiry between headers and body completion, and a user Stop as controls.
- [ ] Assign deadlines to distinct events. Bound connection and prefill, watch semantic progress during generation, and retain an absolute turn deadline with time reserved to record the outcome. Growing tool arguments qualify as progress. Keepalives alone do not. Preserve the existing reasoning limits and approval-wait accounting.
- [ ] Carry the cause through fetch, body reads, terminal frames, and stored runs. Assert distinct outcomes for a stalled model, a spent turn budget, and a user cancellation. Use the packaged Bun runtime for a body-stream abort regression because that was where the generic error surfaced.

## 3. Persist the handoff at each verified effect

**Owners** — `server-jarvis/src/harness/selector-checkpoints.ts`, `selector-loop.ts`, `src/index.ts`, `src-tauri/src/commands/sessions.rs`, and `src-ui/src/features/sessions/useSessionTurn.ts`. Extend the native schema through its migration path where required.

- [ ] Extend the existing journal with the original objective, workspace binding, completed requirements, observed paths and hashes, last check, next unfinished action, and stop reason. Associate retries with a stable work identity across Session turns. Persist verified effects immediately. A proposed or incomplete tool call creates no successful-write receipt.
- [ ] On resume, reconcile pending writes and revalidate changed inputs. An already-applied write must survive retry without a duplicate edit or approval. An external edit invalidates the affected evidence. A new objective, workspace rebind, or late event from an older attempt must never inherit or overwrite another task's progress.
- [ ] Persist a concise assistant handoff and the actual start/end times, model, tool count, and known token usage. Represent unavailable usage explicitly. Surface completed work, remaining work, and the reason for stopping after reload. For this incident the handoff should identify the two existing files, the missing engine, and the unverified browser behavior.
- [ ] Test interruption after the first and second writes, process restart, user Stop, and retry. Include a legacy Session with files but no journal. In that case recover only what current inspection can prove. Compare native history, the Bun journal, and the rendered Session after reload.

## 4. Recover from oversized generations and repeated reads

**Owners** — `server-jarvis/src/local-generation.ts`, `tool-result-truncation.ts`, `filesystem-bundle.ts`, the Direct tool loop, and `harness/selector-loop.ts` plus its worker handoff.

- [ ] On a length-limited response, discard incomplete tool arguments. Return the last confirmed effect and next requirement to the worker. Use remaining budget for one smaller independently valid edit, then verify its effect. If recovery repeats without progress, settle with the checkpoint. Keep the configured completion cap as the control in the regression.
- [ ] Make file reads return line ranges the model actually receives and a continuation offset derived from those ranges. Size the page to its context allowance before applying generic output truncation. A model should be able to read the next contiguous page without guessing which lines disappeared.
- [ ] Track file version, ranges already supplied, and outstanding requirements across rounds. Allow useful discovery and rereads after a file changes. When repeated inspection yields no new relevant evidence, give one targeted recovery instruction identifying the unfinished deliverable. Reserve a round for recovery or a partial handoff before exhausting the loop.
- [ ] Replay the 82-line HTML and 294-line CSS fixture with the recorded offsets. Confirm that consecutive pages cover the requested lines without gaps. Script a worker that repeatedly requests CSS while the engine is missing and another that legitimately needs several distinct pages. Only the first should trigger redirection. Exercise both Direct and selector paths.

## 5. Verify the user-visible deliverable

**Owners** — `server-jarvis/src/harness/selector-contract.ts`, `selector-checks.ts`, and `selector-verify.ts`. Use the existing requirement and check-receipt interfaces.

- [ ] Derive requirements from the requested outcome even in an empty workspace with no build manifest. For a browser application, record the entry point, its runtime dependencies, and an observable interaction. For another artifact type, select checks appropriate to that artifact. Keep unsupported requirements explicitly unverified.
- [ ] For the browser fixture, verify that the page loads, local dependencies resolve, the app starts without a fatal script error, and an input changes visible state as specified. Bind receipts to the files tested. A missing script, inert controls, or a stale pass must leave the relevant requirement open.
- [ ] Run the original routing wording in the deterministic regression. For live acceptance, use a fresh workspace and an original falling-block browser game brief with equivalent scope. Drive the installed desktop with real local Qwen4 from one request through delivery. Normal tool approvals are allowed. Require zero continuation prompts, a usable launch path, and an independently observed interaction. Run a second trial with a forced interruption after the scaffold, then resume and verify that the prior writes are reused.
- [ ] Retain the build identity, route decisions, role choices, stop causes, writes, repeated reads, and browser receipts. Rerun the prior stock fix, read-only audit, direct question, and single-file note cases. Report scripted, source, and packaged results separately. Runtime acceptance stays open until the installed application meets the live criteria.

**Implementation order** — Land routing and timer regressions first. Connect scoped continuation routing to the durable journal in step 3. Build bounded recovery on that evidence in step 4. Use step 5 as the release gate. The highest-leverage change is giving each workspace task a durable objective, verified effects, and a next action that survives role changes, retries, and restarts.
