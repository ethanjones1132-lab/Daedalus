import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { SERVER_PORT } from "./server-guards";
import { defaultConfig } from "./config";
import { createToolRuntime, makeExecutionContext } from "./tool-runtime";
import { registerWebBundle } from "./web-bundle";

// Real owned Bun children, with a deterministic loopback HTTP fixture in place
// of a model. This proves dispatch/attribution, not model quality or latency.
const alias = "direct-route-live-fixture";
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("isolated real Bun turns disclose Direct success/failure/cancellation and Orchestrated answers", async () => {
  let behavior = "success";
  let requests = 0;
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname.endsWith("/models")) {
      return Response.json({ data: [{ id: alias }] });
    }
    if (req.method !== "POST") return Response.json({ status: "ok" });
    const body = await req.json() as { model: string; max_tokens: number; temperature: number; top_p: number };
    expect(body.model).toBe(alias);
    expect(body.max_tokens).toBe(16);
    expect(body.temperature).toBe(0);
    expect(body.top_p).toBe(1);
    requests++;
    if (behavior === "failure") return new Response("controlled fixture failure", { status: 500 });
    if (behavior === "stall") {
      await new Promise<void>((done) => {
        if (req.signal.aborted) done();
        else req.signal.addEventListener("abort", () => done(), { once: true });
      });
      return new Response(null, { status: 499 });
    }
    return new Response([
      { model: alias, choices: [{ delta: { content: "42" }, finish_reason: null }] },
      { model: alias, choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 8, completion_tokens: 1, total_tokens: 9 } },
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } });
  } });
  try {
    for (const orchestrated of [false, true]) {
      behavior = "success";
      const requestsBeforeStartup = requests;
      const home = mkdtempSync(join(tmpdir(), "jarvis-direct-route-live-"));
      const token = crypto.randomUUID();
      const auth = { Authorization: `Bearer ${token}` };
      const configDir = join(home, ".openclaw", "jarvis");
      mkdirSync(configDir, { recursive: true });
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      // DD-064: the server binds the fixed SERVER_PORT and ignores this env var.
      // Hand it a free port to prove the override is dead, then connect to the
      // fixed port the native probe uses.
      const ignoredPort = probe.port!;
      probe.stop(true);
      writeFileSync(join(configDir, "config.json"), JSON.stringify({
        active_backend: "llama_cpp", jarvis_path: home,
        comparison_generation: { max_tokens: 16, temperature: 0, top_p: 1 },
        llama_cpp: { base_url: `http://127.0.0.1:${model.port}/v1`, model: alias },
        claude_cli: { enabled: false }, tools: { enabled: false },
        orchestrator: { enabled: orchestrated, allow_cloud_helpers: false, agents: [],
          conductor: { enabled: true, keep_warm: false, kv_backend: "llama_cpp",
            base_url: `http://127.0.0.1:${model.port}/v1`, model: alias,
            persist_sessions: false, kv_persist: false },
          conductor_learning: { enabled: false, trajectory_export: false },
          skill_distillation: { enabled: false }, session_memory: { enabled: false } },
      }));
      const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "index.ts")], {
        cwd: resolve(import.meta.dir, ".."), stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true,
        env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "",
          HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"),
          LOCALAPPDATA: join(home, "AppData", "Local"), TEMP: home, TMP: home,
          JARVIS_SERVER_PORT: String(ignoredPort), JARVIS_SERVER_HOST: "127.0.0.1",
          JARVIS_SERVER_TOKEN: token },
      });
      const output = new Response(child.stdout).text();
      const errors = new Response(child.stderr).text();
      const base = `http://127.0.0.1:${SERVER_PORT}`;
      try {
        let ready = false;
        for (let tries = 0; tries < 120; tries++) {
          if (child.exitCode !== null) throw new Error(`owned Bun exited: ${await errors}`);
          try {
            const health = await (await fetch(`${base}/health`, { headers: auth, signal: AbortSignal.timeout(500) })).json() as any;
            expect(health.bind_host).toBe("127.0.0.1");
            expect(health.bind_port).toBe(SERVER_PORT);
            ready = health.ok === true;
            if (ready) break;
          } catch { /* startup only */ }
          await pause(50);
        }
        expect(ready).toBe(true);
        if (!orchestrated) {
          const liveness = await fetch(`${base}/livez`);
          expect(liveness.status).toBe(200);
          expect(await liveness.json()).toEqual({ ok: true });
          for (const path of ["/config", "/health", "/health/readiness", "/internal/memory/preparations"]) {
            expect((await fetch(`${base}${path}`)).status).toBe(401);
          }
          expect((await fetch(`${base}/chat/stream`, { method: "POST" })).status).toBe(401);
          const runtime = createToolRuntime();
          registerWebBundle(runtime);
          const selfFetch = await runtime.execute(
            { id: "web-fetch-self", name: "web_fetch", arguments: { url: `${base}/config` } },
            makeExecutionContext("chat", defaultConfig()),
          );
          expect(selfFetch.is_error).toBe(true);
          expect(selfFetch.output).toContain("401");
          expect((await fetch(`${base}/config`, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
          const wrongOrigin = await fetch(`${base}/config`, { headers: { ...auth, Origin: "http://localhost:5174" } });
          expect(wrongOrigin.status).toBe(403);
          expect(wrongOrigin.headers.get("Access-Control-Allow-Origin")).toBeNull();
          for (const origin of ["http://localhost:5173", "http://tauri.localhost"]) {
            const preflight = await fetch(`${base}/chat/stream`, {
              method: "OPTIONS",
              headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization, content-type" },
            });
            expect(preflight.status).toBe(204);
            expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(origin);
            const allowed = await fetch(`${base}/health`, { headers: { ...auth, Origin: origin } });
            expect(allowed.status).toBe(200);
            expect(allowed.headers.get("Access-Control-Allow-Origin")).toBe(origin);
          }
        }
        const config = await (await fetch(`${base}/config`, { headers: auth })).json() as any;
        expect(config.orchestrator.enabled).toBe(orchestrated);
        expect(config.llama_cpp.model).toBe(alias);
        await pause(100);
        expect(requests).toBe(requestsBeforeStartup);
        const start = (session: string) => fetch(`${base}/chat/stream`, {
          method: "POST", headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Hi", session_id: session, history: [],
            config: { ...config, max_tokens: 16, temperature: 0, top_p: 1 } }), signal: AbortSignal.timeout(12_000),
        });
        const frames = async (response: Response) => (await response.text()).split("\n")
          .filter((line) => line.startsWith("data: {"))
          .map((line) => JSON.parse(line.slice(6)));
        const success = await frames(await start(crypto.randomUUID()));
        const terminal = success.find((frame) => frame.type === "result");
        expect(terminal?.subtype).toBe("success");
        expect(terminal?.route?.answered_by).toMatchObject({ provider: "llama_cpp", model: alias });
        expect(terminal?.route?.left_machine).toBe(false);
        expect(terminal?.route?.attempts.length).toBeGreaterThan(0);
        if (orchestrated) continue;

        behavior = "failure";
        const failure = await frames(await start(crypto.randomUUID()));
        const failed = failure.find((frame) => frame.type === "error");
        expect(failed?.route?.attempts).toEqual(expect.arrayContaining([
          expect.objectContaining({ provider: "llama_cpp", model: alias, outcome: "http_error", answered: false }),
        ]));
        expect(failed?.route?.answered_by).toBeUndefined();

        behavior = "stall";
        const session = crypto.randomUUID();
        const before = requests;
        const response = start(session);
        for (let tries = 0; requests === before && tries < 100; tries++) await pause(20);
        expect(requests).toBeGreaterThan(before);
        await fetch(`${base}/chat/cancel`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ session_id: session }) });
        const cancelled = (await frames(await response)).find((frame) => frame.type === "cancelled");
        expect(cancelled?.route?.attempts).toEqual(expect.arrayContaining([
          expect.objectContaining({ provider: "llama_cpp", model: alias, answered: false }),
        ]));
        expect(cancelled?.route?.answered_by).toBeUndefined();
      } finally {
        child.kill();
        await child.exited;
        await Promise.all([output, errors]);
        // Only the unique test-owned directory can be recursively removed.
        if (dirname(resolve(home)) !== resolve(tmpdir()) || !basename(home).startsWith("jarvis-direct-route-live-")) throw new Error("unexpected test directory");
        rmSync(home, { recursive: true, force: true });
      }
    }
  } finally { model.stop(true); }
}, 60_000);

const TETRIS = "Hey bud, I want you to try and build me a remake of tetris that is fully comprehensive and plays in the browser. Be sure to include everything needed for the game to run completely, style it out with colors, contrast, and animated effects from CSS, then deliver it please";
const AUDIT = 'Audit "D:/lab/stock.py" and say which changes to make later. Do not edit it.';

test("the chat endpoint records the route before a scripted model failure and resumes from the checkpoint", async () => {
  const seen: Array<{ schema?: string; user: string }> = [];
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "route-fixture" }] });
    if (req.method !== "POST") return Response.json({ status: "ok" });
    const body = await req.json() as {
      response_format?: { json_schema?: { name?: string } };
      messages?: Array<{ role: string; content: string }>;
    };
    const user = (body.messages ?? []).filter((item) => item.role === "user").map((item) => item.content).join("\n");
    const schema = body.response_format?.json_schema?.name;
    seen.push({ ...(schema ? { schema } : {}), user });
    if (schema === "harness_choice") return new Response("choice failed", { status: 500 });
    return new Response([
      { choices: [{ delta: { content: "ok" }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } });
  } });
  const home = mkdtempSync(join(tmpdir(), "jarvis-route-live-"));
  const token = crypto.randomUUID();
  const auth = { Authorization: `Bearer ${token}` };
  const configDir = join(home, ".openclaw", "jarvis");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({
    active_backend: "llama_cpp", jarvis_path: home,
    llama_cpp: { base_url: `http://127.0.0.1:${model.port}/v1`, model: "route-fixture" },
    claude_cli: { enabled: false }, tools: { enabled: true },
    orchestrator: { enabled: true, allow_cloud_helpers: false, agents: [],
      conductor: { enabled: true, keep_warm: false, kv_backend: "llama_cpp",
        base_url: `http://127.0.0.1:${model.port}/v1`, model: "route-fixture",
        persist_sessions: false, kv_persist: false },
      conductor_learning: { enabled: false, trajectory_export: false },
      skill_distillation: { enabled: false }, session_memory: { enabled: false } },
  }));
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "index.ts")], {
    cwd: resolve(import.meta.dir, ".."), stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true,
    env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "",
      HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"), TEMP: home, TMP: home,
      JARVIS_SERVER_HOST: "127.0.0.1", JARVIS_SERVER_TOKEN: token },
  });
  const output = new Response(child.stdout).text();
  const errors = new Response(child.stderr).text();
  const base = `http://127.0.0.1:${SERVER_PORT}`;
  try {
    let ready = false;
    for (let tries = 0; tries < 120; tries++) {
      if (child.exitCode !== null) throw new Error(`owned Bun exited: ${await errors}`);
      try {
        const health = await (await fetch(`${base}/health`, { headers: auth, signal: AbortSignal.timeout(500) })).json() as { ok?: boolean };
        ready = health.ok === true;
        if (ready) break;
      } catch { /* startup only */ }
      await pause(50);
    }
    expect(ready).toBe(true);
    const config = await (await fetch(`${base}/config`, { headers: auth })).json() as Record<string, unknown>;
    const session = "795c2271-4558-4fb6-a24e-b0cf6a52df57";
    const framesOf = async (message: string, sessionId: string, override?: Record<string, unknown>) => {
      const before = seen.length;
      const response = await fetch(`${base}/chat/stream`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({
          message, session_id: sessionId, history: [],
          ...(override ? { config: { ...config, ...override } } : {}),
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const frames = (await response.text()).split("\n")
        .filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice(6)) as { type?: string; route?: string; reason?: string; read_only?: boolean });
      return { frames, calls: seen.slice(before) };
    };
    const route = (frames: Array<{ type?: string; route?: string; reason?: string; read_only?: boolean }>) =>
      frames.find((frame) => frame.type === "route_decision");

    const original = await framesOf(TETRIS, session);
    expect(route(original.frames)).toMatchObject({ route: "selector", reason: "artifact_request", read_only: false });
    expect(original.calls[0]?.schema).toBe("harness_choice");
    expect(original.calls[0]?.user).toContain(TETRIS);
    expect(original.frames.some((frame) => frame.type === "route_decision")).toBe(true);

    const how = await framesOf("How do I build this?", session);
    expect(route(how.frames)).toMatchObject({ route: "direct", reason: "question" });
    expect(how.calls.some((call) => call.schema === "harness_choice")).toBe(false);

    const explain = await framesOf("Explain why the build failed", session);
    expect(route(explain.frames)).toMatchObject({ route: "direct", reason: "question" });
    expect(explain.calls.some((call) => call.schema === "harness_choice")).toBe(false);

    const nudge = await framesOf("Continue through the build please", session);
    expect(route(nudge.frames)).toMatchObject({ route: "selector", reason: "resume_unfinished" });
    expect(nudge.calls[0]?.user).toContain(TETRIS);
    expect(nudge.calls[0]?.user).toContain("Resume note: Continue through the build please");

    const engine = await framesOf("Continue through the build please, youre on the game engine", session);
    expect(route(engine.frames)).toMatchObject({ route: "selector", reason: "resume_unfinished" });
    expect(engine.calls[0]?.user).toContain("youre on the game engine");
    expect(engine.calls[0]?.user).toContain(TETRIS);

    const audit = await framesOf(AUDIT, session);
    expect(route(audit.frames)).toMatchObject({ route: "selector", reason: "read_only_work", read_only: true });
    expect(audit.calls[0]?.user).toContain("Do not edit it.");
    expect(audit.calls[0]?.user).not.toContain("remake of tetris");
    expect(audit.calls[0]?.user).toContain("Eligible choices:");
    expect(audit.calls[0]?.user).not.toContain("worker");

    const fresh = await framesOf("continue", crypto.randomUUID());
    expect(route(fresh.frames)).toMatchObject({ route: "direct", reason: "continuation_without_work" });
    expect(fresh.calls.some((call) => call.schema === "harness_choice")).toBe(false);

    const directMode = await framesOf(TETRIS, crypto.randomUUID(), {
      orchestrator: { ...(config.orchestrator as object), enabled: false },
    });
    expect(route(directMode.frames)).toMatchObject({ route: "direct", reason: "explicit_direct_mode" });
    expect(directMode.calls.some((call) => call.schema === "harness_choice")).toBe(false);

    const locked = await framesOf(TETRIS, crypto.randomUUID(), {
      tools: { ...(config.tools as object), enabled: false },
    });
    expect(route(locked.frames)).toMatchObject({ route: "selector", reason: "permission_read_only", read_only: true });
    expect(locked.calls[0]?.user).not.toContain("worker");
  } finally {
    child.kill();
    await child.exited;
    await Promise.all([output, errors]);
    model.stop(true);
    if (dirname(resolve(home)) !== resolve(tmpdir()) || !basename(home).startsWith("jarvis-route-live-")) throw new Error("unexpected test directory");
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
