# Qwen4 work-session acceptance

This folder runs Task 25 of `docs/superpowers/plans/2026-12-06-qwen4-build-recovery.md`. The scripted gate runs from the repo. The live trials run in the **installed** Jarvis desktop app with local Qwen4, and a person drives them.

## 1. Scripted gate

```powershell
cd server-jarvis; bun run typecheck; bun test; cd ..
cd src-ui; .\node_modules\.bin\vitest run src/features/sessions src/domain; .\node_modules\.bin\tsc --noEmit -p .; cd ..
cd server-jarvis; bun run build; cd ..
```

Expected: all pass. `dist/` contains `index.js`, `sandbox-worker.ts` and `quickjs.wasm`.

## 2. Preconditions

`run.ps1` refuses to prepare a trial when C: has less than 10% free or the machine has less than 4 GB of free RAM. It records both in `preconditions.json`. Close other GPU and memory-heavy apps first.

## 3. Live single-prompt build (5 fresh trials)

For trials 1 to 5:

```powershell
.\scripts\qwen4-acceptance\run.ps1 -Brief tuning-night-shift -Trial 1
```

Then follow the printed operator steps.

- Open a new Session bound to the empty `workspace` folder.
- Paste `brief.md` as one message.
- Approve normal tool prompts.
- Send no continuation messages.

When the session ends, collect the ledger:

```powershell
.\scripts\qwen4-acceptance\run.ps1 -Collect -RunDir "<trial folder>"
```

The collector writes `ledger.json` with the following, read-only from the app's `server-state.db`:
- terminal state, segments and requirement states;
- written files;
- reads and rereads, writes, checks, `run_code` calls, requests, tool calls and tokens.

**Pass:** at least 4 of 5 trials end `Stop: gate_passed` with the "Open in browser" launcher shown. Independent offline play must confirm all of these:
- movement and rotation;
- soft and hard drop;
- a line clear and scoring;
- pause, resume and restart;
- the touch controls;
- no sideways scrolling at 390 px wide (browser DevTools device mode).

## 4. Interruption trial

Prepare `-Trial 6`. Start the build, then close the app right after the first file write is approved. Reopen the app and send `continue` in the same Session.

**Pass:**
- no duplicate write and no second approval for that write;
- the state card shows the earlier file;
- the session ends `gate_passed`.

## 5. Two held-out one-shot builds (non-games, run once each)

```powershell
.\scripts\qwen4-acceptance\run.ps1 -Brief held-out-a-python-cli -Trial 1
.\scripts\qwen4-acceptance\run.ps1 -Brief held-out-b-typescript-lib -Trial 1
```

These briefs were written by the controller and are not used for tuning.

**Pass:**
- each ends `gate_passed`;
- its own test suite passes under the app's checks;
- an independent run of the delivered CLI behaves as the brief asks.

Report these separately from the falling-block trials.

## 6. A/B comparisons

Use the same briefs, the same Qwen4 checkpoint and clean copies, with 3 runs per arm. Restart the app between arms with the environment variable set:

| Arm | Setting |
| --- | --- |
| Code Mode off / on | `JARVIS_CODE_MODE=0` / `1` |
| One conversation per attachment off / on | `JARVIS_MAKER_CONTINUE_CONVERSATION=0` / `1` |

Report for each arm:
- completed deliverables and false completions;
- model requests per deliverable and tool calls per request;
- prefill and decode tokens;
- rereads and wall time.

Flip a default only when completed deliverables do not drop, false completions stay at zero, and requests per deliverable fall.

## 7. Long-stream smoke (Task 15 carry-over)

Use `scripts/work-session-smoke/` with the stub llama server for a 65-minute stream through the installed app.

- Keep the SSE heartbeat enabled.
- **Pass:** one terminal event, and no proxy or client timeout.

## 8. Regression set

Rerun each of these once and check it keeps its previous outcome:
- the stock fix;
- a read-only audit (no write allowed);
- a direct question;
- a single-file note.

## 9. Record

Write `docs/superpowers/plans/<date>-qwen4-acceptance-results.md`. It must include the build SHA (from each trial's `trial.json`), report scripted, source and packaged results separately, and list each trial's metrics from `ledger.json`.
