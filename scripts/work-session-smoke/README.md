# Packaged long-stream smoke

This fixture gives the packaged Jarvis app a local OpenAI-compatible endpoint that sends an SSE heartbeat and token delta every ten seconds. The first streamed completion stays open for the configured duration; later completions return immediately. The default duration is 3,900 seconds (65 minutes).

The active Session UI sends `/chat/stream` requests directly to the Bun server. It does not use the Rust `jarvis_send_message` relay for ordinary chat. Follow the Session UI path below to test the shipped route. The Rust relay is a separate fallback path.

Keep Jarvis's SSE heartbeat enabled at its default 15-second interval. Setting `JARVIS_SSE_HEARTBEAT_ENABLED=0` would let a review or other quiet period with more than 90 seconds between frames trip the Session UI inactivity watchdog. The fixture's upstream heartbeat does not replace Jarvis's heartbeat to the webview.

## Run the packaged smoke

1. Build the current worktree as a packaged release and install the generated NSIS artifact:

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\release-build.ps1 -AllowDirty
   ```

   Keep the generated `dist\release\<version>\jarvis-release.json` beside the test record so the tested binary is identifiable.

2. Start the fixture from the repository root:

   ```powershell
   bun scripts\work-session-smoke\stub-llama-server.ts --port 8080 --duration-seconds 3900 --heartbeat-ms 10000 --model work-session-smoke --long-requests 1
   ```

   Leave this terminal open. It prints the endpoint and reports when its first long request is active.

3. In the installed Jarvis app, open **Settings** and configure the llama.cpp backend:

   - Active backend: `llama_cpp`
   - Base URL: `http://127.0.0.1:8080/v1`
   - Model: `work-session-smoke`

   Save the settings, then restart the packaged app so its Bun server loads them.

4. Open a Session and send: `Tell me a short story and keep streaming the response.` Keep Jarvis open until the first fixture request completes. The stub emits visible text deltas and upstream SSE comments throughout the 65-minute interval.

5. Verify the Session shows one terminal result and one assistant answer, with no error, cancellation, or inactivity timeout. Save the app/server logs and the release manifest with the result.

6. Record the outcome under `D:\jarvis-lab\work-session-smoke\`, including the release manifest, stub command and logs, start/end timestamps, terminal frame, assistant answer count, and any timeout/error evidence. Stop the fixture with Ctrl+C after the run.

## Fixture options

```text
--port                 Listen port (default 8080)
--duration-seconds     Duration of each designated long response (default 3900)
--heartbeat-ms         Heartbeat/token interval (default 10000; minimum 250)
--model                Model alias returned by /v1/models (default work-session-smoke)
--response             Final text for an unstructured response
--long-requests        Number of initial streamed responses to hold open (default 1)
```

The fixture does not emulate model quality or tool behavior. It tests whether the packaged Session stream remains open while the local inference endpoint continues sending heartbeats and tokens.
