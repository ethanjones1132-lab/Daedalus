# Live worker transcript and single-request delivery

Ethan wants the existing Jarvis transcript to show model activity, tools, messages, role choices and changes, and a real single-prompt desktop build that looks good and plays. The December 6 resumed run logged 5,482 generated tokens and seven valid calls, saved zero tokens and calls in the native run, hid its findings behind “Finished worker”, and delivered no engine. Work from the deployed recovery source, df099ed. Preserve consent, scoped workspaces, existing app architecture, and the user's earlier projects. The operator requested the actual text exposed by their local Qwen API. Stream its returned reasoning and response fields into separate, bounded, in-place transcript rows. Keep model text out of diagnostic logs.

## Luna briefs

1. **Maker telemetry.** Stream the local maker response, aggregate structured output faithfully across chunks, and report safe progress, tools, effects, messages and real usage through an optional typed callback. Own inkling-maker.ts, maker-tools.ts as needed, and focused tests. Keep structured JSON, cancellation, recovery and existing callers working. Share the interface promptly with integration.
2. **Transcript.** Repair the existing Sessions UI so status text cannot suppress the terminal report. Integrate compact chronological, collapsible activity using existing components and colors. Handle multiple harness changes, reasoning status, tools, writes, partials, real usage, reload and duplicate events. Own src-ui. Coordinate with integration on existing SSE types.
3. **Worker quality.** Trace why a worker used its budget to inspect and then honestly reported the game was never implemented. Improve role instructions and execution control to reach the first runnable slice, act on the missing deliverable, recover from invalid replies and avoid exhaustive inspection. Own maker-profile, selector-loop, engine, role prompts and related tests. Avoid game-specific shortcuts and preserve audit-only authority.
4. **Durable outcomes.** Fix selector handoff and run metrics so actual usage and calls, verified effects, missing work, last check and next action survive. Reuse existing journal and native session schema where suitable. Own selector-checkpoints, handoff and backend/native persistence helpers. Coordinate chat-selector integration with lead. Add the seven reads, zero changes, partial result regression.
5. **Browser verification.** Audit real check selection for a fresh browser project with no manifest. Wire existing checks so missing engine and inert controls fail, and present runnable user-visible output with proof for an independently interacting game. Own selector-checks, selector-contract, selector-verify and tests. Exercise both a valid original fixture and a broken one. Keep permissions and source freshness intact.
6. **Live acceptance.** Operate the actual desktop after the integrated build is deployed. Use one prompt in a fresh project for a polished original falling-block browser game. Observe its transcript, validate the game in a browser, capture visual and interaction evidence and diagnose blockers. Never write the game's implementation on Qwen's behalf. Handle ordinary existing app approvals, recording any friction. Preserve the earlier game.

Lead owns server event wiring, integration, deployment and replay through the actual app. Acceptance requires a single request, no continuation nudges, usable transcript throughout, truthful durable result and a visually inspected playable artifact. Track approval interactions explicitly.

## Incident and implementation

The screenshot shows two different terminal states. The first turn was explicitly stopped. Its successor ended at the turn deadline. In Session 98705520-bc7b-44e9-972e-5125aca9dc04 the resumed maker reported 12 requests, 5,482 completion tokens, seven valid tool calls, and four invalid replies. It inspected HTML and CSS that already existed and reported the missing engine. The desktop recorded zero tokens and calls. “Finished worker” was a harness status rendered as assistant output. It displaced the substantive partial report.

| Observed failure | Change on the normal application path |
| --- | --- |
| The model worked for minutes behind an empty chat | Decode local SSE, reassemble structured actions and forward actual local model text, timestamped progress, usage and tool receipts through the existing Sessions stream. |
| Harness status displaced the final answer | Give selection, switches, checks and usage their own activity frames. Keep the terminal answer in the assistant message. |
| History lost the transcript and usage | Use the existing message activity column, native Session run and selector journal. Correlate events and tool results by stable ID. |
| The maker inspected an incomplete build until timeout | Budget for code-sized actions, prioritize the first runnable slice, recover once from inspection-only work and reserve time for checks. |
| An empty browser project had no applicable check | Detect a browser deliverable without requiring a package manifest. Check the actual entry and its dependencies and exercise visible interaction in an isolated browser. |
| The user could not locate the result | After browser verification, publish the relative entry in the assistant turn and open it through the Session's native workspace binding. |

The workspace's explicit write-approval policy applies in live acceptance. Each requested tool decision and each continuation prompt is counted separately. The local model authors the game in an empty directory. The reviewer operates it independently and leaves the generated source as produced.

The first desktop integration run (813a780d-8a53-4138-97de-0920d705951f) exposed a further gap. Real activity appeared, but labels replaced the local model's words. It spent 51 seconds selecting its initial worker, created a package manifest and HTML shell, and finished partial after 8 minutes. The entry referenced six missing CSS and JavaScript files. The follow-up adds incremental text from the configured local API, skips the redundant role-selection call for a newly verified empty project, and gives the worker the direct-open entry as its first concrete action.

## Desktop verification

On December 6, 2026, Session `c063d16f-3549-4da8-b075-652e73cb8414` ran the unchanged Night Shift prompt in an empty bound directory on desktop build `cd06a1e`. Its thinking panel changed 73 seconds into the turn and its response panel at 87 seconds. Both panels initially grew below the visible viewport. The follow-up follows activity while pinned, respects upward scrolling, keeps the active channel expanded, and keeps interim token counts in the composer. The last 8,192 characters of each local output channel are retained per request subject to the Session ledger's bounds.

That run finished partial at 15 minutes. SQLite recorded 21,124 input and output tokens, three calls and one user message. Five local output panels were restored after reloading the desktop. The first 8,192-token reply was truncated before it formed a valid tool call. The retry wrote a 9,967-byte HTML file whose inline script ended inside a function. The isolated browser loaded the page and failed the interaction check. The fixture and captures are under `D:/jarvis-lab/Night-Shift`.

The follow-up gives the initial selector write the larger output allowance previously available only after truncation, asks for a compact but complete runnable slice, and requires the browser's own load receipt for the entry. A source read-back alone cannot certify browser loading.
