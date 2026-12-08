import { expect, test } from "bun:test";
import { createRunCodeTool, type RunCodeOptions, type RunCodeResult, type ToolInvoker } from "./run-code";
import { CODE_MODE_TOOLS } from "./ws-api";

function setup(
  available: readonly string[],
  invoke: ToolInvoker = async (name) => ({ ok: true, output: `${name} output` }),
  options: Partial<Pick<RunCodeOptions, "outline" | "outputMaxChars">> = {},
) {
  const invoked: Array<{ name: string; args: Record<string, unknown> }> = [];
  let expiresAt = 0;
  const tool = createRunCodeTool({
    available: new Set(available),
    wallDeadlineAt: () => expiresAt,
    invoke: (name, args) => {
      invoked.push({ name, args });
      return invoke(name, args);
    },
    ...options,
  });
  async function execute(code: string) {
    expiresAt = Date.now() + 3_000;
    return tool.execute({ code });
  }
  return {
    tool,
    invoked,
    execute,
    async run(code: string): Promise<RunCodeResult> {
      const result = await execute(code);
      const parsed: RunCodeResult = JSON.parse(result.output);
      expect(result.ok).toBe(parsed.ok);
      return parsed;
    },
  };
}

test("one script does a grep and a ranged read in one call", async () => {
  const { run, invoked } = setup(["grep", "read_file"], async (name) => ({
    ok: true,
    output: name === "grep" ? "src/main.ts:12: function start" : "12 | function start() {}",
  }));
  const result = await run(`
    const match = ws.grep("function start", { path: "src", mode: "content", limit: 1 });
    const [path, line] = match.split(":");
    return ws.read(path, { offset: Number(line), limit: 2 });
  `);
  expect(invoked).toEqual([
    { name: "grep", args: { pattern: "function start", path: "src", output_mode: "content", head_limit: 1 } },
    { name: "read_file", args: { path: "src/main.ts", offset: 12, limit: 2 } },
  ]);
  expect(result).toEqual({ ok: true, value: "12 | function start() {}", calls: [
    { tool: "grep", ok: true, path: "src" },
    { tool: "read_file", ok: true, path: "src/main.ts" },
  ] });
});

test("a read-only available set exposes no write methods", async () => {
  const { run, tool } = setup(["read_file", "grep"]);
  const result = await run('return [typeof ws.write, typeof ws.edit, typeof ws.multiEdit, typeof ws.check, typeof ws.outline];');
  expect(result).toEqual({ ok: true, value: Array(5).fill("undefined"), calls: [] });
  expect(tool.definition.capability).toMatchObject({ class: "read", read_only_profile: true });
});

test("an available sensor check makes run_code ineligible for read-only execution", () => {
  const { tool } = setup(["read_file", "grep", "run_sensors"]);
  expect(tool.definition.capability).toMatchObject({ class: "write", read_only_profile: false });
});

test("outline is absent unless the caller supplies the outline callback", async () => {
  const { run, tool } = setup([...CODE_MODE_TOOLS, "outline"]);
  expect(await run("typeof ws.outline")).toEqual({ ok: true, value: "undefined", calls: [] });
  expect(tool.definition.function.description).not.toContain("ws.outline");
});

test("a throw after two edits reports both effects and stopped_at 3", async () => {
  const files = new Map([["a.ts", "a"], ["b.ts", "b"], ["c.ts", "c"]]);
  const { run, invoked, tool } = setup(["edit_file"], async (_name, args) => {
    const path = String(args.path);
    if (files.get(path) !== args.old_string) return { ok: false, output: `mismatch ${"x".repeat(1_100)}` };
    files.set(path, String(args.new_string));
    return { ok: true, output: "edited" };
  });
  const result = await run(`
    ws.edit("a.ts", "a", "A");
    ws.edit("b.ts", "b", "B");
    ws.edit("c.ts", "stale", "C");
    ws.edit("c.ts", "c", "C");
  `);
  expect([...files]).toEqual([["a.ts", "A"], ["b.ts", "B"], ["c.ts", "c"]]);
  expect(invoked).toHaveLength(3);
  expect(result).toMatchObject({ ok: false, stopped_at: 3, calls: [
    { tool: "edit_file", ok: true, path: "a.ts" },
    { tool: "edit_file", ok: true, path: "b.ts" },
    { tool: "edit_file", ok: false, path: "c.ts" },
  ] });
  expect(result.error).toStartWith("edit_file: mismatch ");
  expect(result.error!.length).toBeLessThanOrEqual(1_000);
  expect(tool.definition.capability).toMatchObject({ class: "write", read_only_profile: false });
});

test("every call goes through invoke", async () => {
  const { run, invoked } = setup(["read_file", "shell_execute"]);
  const result = await run(`
    try { host.call("shell_execute", {}); } catch {}
    try { host.call("write_file", { path: "notes.txt", content: "no" }); } catch {}
    return ws.read("notes.txt");
  `);
  expect(result.ok).toBe(true);
  expect(result.value).toBe("read_file output");
  expect(invoked).toEqual([{ name: "read_file", args: { path: "notes.txt" } }]);
  expect(result.calls).toEqual([
    { tool: "shell_execute", ok: false },
    { tool: "write_file", ok: false, path: "notes.txt" },
    { tool: "read_file", ok: true, path: "notes.txt" },
  ]);
  expect(result).not.toHaveProperty("stopped_at");
});

test("scripts see only standard JavaScript globals and the code mode bindings", async () => {
  const { run } = setup([]);
  const allowed = new Set(`
    globalThis Infinity NaN undefined eval isFinite isNaN parseFloat parseInt
    decodeURI decodeURIComponent encodeURI encodeURIComponent escape unescape
    Object Function Boolean Symbol Error AggregateError EvalError RangeError ReferenceError
    SyntaxError TypeError URIError Number BigInt Math Date String RegExp Array
    Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array
    BigInt64Array BigUint64Array Float16Array Float32Array Float64Array Map Set WeakMap WeakSet
    ArrayBuffer SharedArrayBuffer DataView Atomics JSON WeakRef FinalizationRegistry
    Promise Reflect Proxy Intl Iterator DisposableStack AsyncDisposableStack SuppressedError
    host ws WsError
  `.trim().split(/\s+/));
  const result = await run("return Reflect.ownKeys(globalThis);");
  expect(result.ok).toBe(true);
  const names = result.value as string[];
  expect(names.filter((name) => !allowed.has(name))).toEqual([]);
  expect(names).toEqual(expect.arrayContaining(["Object", "host", "ws", "WsError"]));
});

test("output over 6,000 characters is truncated with the marker", async () => {
  const { execute } = setup([]);
  const response = await execute('return { text: "x".repeat(6_001) };');
  const result = JSON.parse(response.output);
  expect(result.ok).toBe(true);
  expect(typeof result.value).toBe("string");
  expect(String(result.value)).toStartWith('{"text":"');
  expect(String(result.value)).toEndWith("[run_code output truncated]");
  expect(response.output.length).toBeLessThanOrEqual(6_000);
  expect(result.calls).toEqual([]);
});

test("the definition documents the ws methods available to this loop", () => {
  const { tool } = setup(["grep", "git_log", "run_sensors"]);
  expect(tool.definition.type).toBe("function");
  expect(tool.definition.function.name).toBe("run_code");
  expect(tool.definition.function.parameters.required).toEqual(["code"]);
  expect(tool.definition.function.description.split("\n").filter((line) => line.startsWith("ws."))).toEqual([
    'ws.grep(pattern, { path?, mode?: "files_with_matches" | "content" | "count", limit? }?)',
    "ws.gitLog({ limit?, path? }?)",
    "ws.check()",
  ]);
  const full = setup(CODE_MODE_TOOLS, undefined, { outline: () => [] }).tool.definition.function.description;
  expect(full.length).toBeLessThanOrEqual(1_200);
  expect(full).toContain("\nws.outline(path)");
});

test("the remaining methods use canonical tool arguments and the supplied outline", async () => {
  const outlinePaths: string[] = [];
  const { run, invoked } = setup(CODE_MODE_TOOLS, undefined, { outline: (path) => {
    outlinePaths.push(path);
    return [{ label: "main", from: 1, to: 3 }];
  } });
  const result = await run(`
    ws.list("src");
    ws.glob("**/*.ts");
    ws.grep("main");
    ws.write("src/main.ts", "old");
    ws.multiEdit("src/main.ts", [{ old: "old", new: "new" }, { old: "new", new: "done" }]);
    ws.gitStatus({ include: ["head", "dirty"] });
    ws.gitDiff({ mode: "names", staged: true, maxFiles: 2 });
    ws.gitLog({ limit: 3, path: "src/main.ts" });
    ws.gitStatus(); ws.gitDiff(); ws.gitLog(); ws.check();
    return ws.outline("src/main.ts");
  `);
  expect(invoked).toEqual([
    { name: "list_directory", args: { path: "src" } },
    { name: "glob", args: { pattern: "**/*.ts" } },
    { name: "grep", args: { pattern: "main" } },
    { name: "write_file", args: { path: "src/main.ts", content: "old" } },
    { name: "multi_edit", args: { path: "src/main.ts", edits: [
      { old_string: "old", new_string: "new" }, { old_string: "new", new_string: "done" },
    ] } },
    { name: "git_metadata", args: { include: ["head", "dirty"] } },
    { name: "git_diff", args: { mode: "names", staged: true, max_files: 2 } },
    { name: "git_log", args: { limit: 3, path: "src/main.ts" } },
    { name: "git_metadata", args: {} },
    { name: "git_diff", args: {} },
    { name: "git_log", args: {} },
    { name: "run_sensors", args: {} },
  ]);
  expect(outlinePaths).toEqual(["src/main.ts"]);
  expect(result).toMatchObject({ ok: true, value: [{ label: "main", from: 1, to: 3 }] });
  expect(result.calls).toHaveLength(invoked.length + 1);
  expect(result.calls.at(-1)).toEqual({ tool: "outline", ok: true, path: "src/main.ts" });
});

test("a caught WsError exposes its name and a later script error has no stopped_at", async () => {
  const { run } = setup(["read_file"], async () => ({ ok: false, output: "missing" }));
  expect(await run('try { ws.read("a"); } catch (e) { [e instanceof WsError, e.name, e.message]; }')).toEqual({
    ok: true, value: [true, "WsError", "read_file: missing"], calls: [{ tool: "read_file", ok: false, path: "a" }],
  });
  expect(await run('try { ws.read("a"); } catch (e) { throw new Error(e.message); }')).toEqual({
    ok: false, error: "read_file: missing", calls: [{ tool: "read_file", ok: false, path: "a" }],
  });
});

test("rethrowing the first of two identical tool failures reports the first call", async () => {
  const { run } = setup(["read_file"], async () => ({ ok: false, output: "out of memory in the tool" }));
  expect(await run(`
    let first;
    try { ws.read("a"); } catch (error) { first = error; }
    try { ws.read("b"); } catch {}
    throw first;
  `)).toEqual({
    ok: false,
    error: "read_file: out of memory in the tool",
    calls: [{ tool: "read_file", ok: false, path: "a" }, { tool: "read_file", ok: false, path: "b" }],
    stopped_at: 1,
  });
});

test("a custom output cap accounts for JSON escaping", async () => {
  const { execute } = setup([], undefined, { outputMaxChars: 65 });
  const response = await execute('return String.fromCharCode(34).repeat(50);');
  const result = JSON.parse(response.output);
  expect(String(result.value)).toEndWith("[run_code output truncated]");
  expect(response.output.length).toBeLessThanOrEqual(65);
});

test("a 5,000-read script fits its whole result and keeps both ends of the call log", async () => {
  const { execute, invoked } = setup(["read_file"], undefined, { outputMaxChars: 1_000 });
  const response = await execute(`
    for (let i = 0; i < 5_000; i++) ws.read(i + ":" + "x".repeat(201));
    return "done";
  `);
  expect(response.ok).toBe(true);
  expect(invoked).toHaveLength(5_000);
  expect(invoked.at(-1)?.args.path).toBe("4999:" + "x".repeat(201));
  expect(response.output.length).toBeLessThanOrEqual(1_000);
  const result: RunCodeResult = JSON.parse(response.output);
  const retained = result.calls.filter((entry) => "path" in entry);
  expect(result.value).toBe("done");
  expect(retained.every(({ path }) => typeof path === "string" && path.length <= 200)).toBe(true);
  expect(result.calls[0]).toEqual({ tool: "read_file", ok: true, path: "0:" + "x".repeat(198) });
  expect(result.calls.at(-1)).toEqual({ tool: "read_file", ok: true, path: "4999:" + "x".repeat(195) });
  expect(result.calls.filter((entry) => "omitted" in entry)).toEqual([{ omitted: 5_000 - retained.length }]);
});

test("ordinary script errors are capped within the whole result budget", async () => {
  const script = 'throw new Error("x".repeat(2_000));';
  const ordinary = await setup([]).run(script);
  expect(ordinary.error).toBe("x".repeat(999) + "…");
  const response = await setup([], undefined, { outputMaxChars: 65 }).execute(script);
  expect(response.ok).toBe(false);
  expect(response.output.length).toBeLessThanOrEqual(65);
  expect(JSON.parse(response.output).error).toMatch(/^x+…$/);
});

test("a budget smaller than the marker emits a clipped marker within the cap", async () => {
  const { execute } = setup([], undefined, { outputMaxChars: 16 });
  const response = await execute('return "x".repeat(100);');
  expect(response.ok).toBe(true);
  expect(response.output.length).toBeLessThanOrEqual(16);
  expect(JSON.parse(response.output)).toBe("[run_code outp");
});

test("a cap that can hold the result but only part of the marker clips the marker in place", async () => {
  const { execute } = setup([], undefined, { outputMaxChars: 37 });
  const response = await execute('return "x".repeat(100);');
  expect(response.output.length).toBeLessThanOrEqual(37);
  expect(JSON.parse(response.output)).toEqual({ ok: true, calls: [], value: "[run" });
});

const crowdedCallLog = 'for (let i = 0; i < 400; i++) ws.read("notes/summary.json");';

test("400 short calls leave room for a short returned value at the default cap", async () => {
  const { execute, invoked } = setup(["read_file"]);
  const response = await execute(`${crowdedCallLog}\nreturn "done";`);
  expect(response.ok).toBe(true);
  expect(invoked).toHaveLength(400);
  expect(response.output.length).toBeLessThanOrEqual(6_000);
  const result: RunCodeResult = JSON.parse(response.output);
  expect(result.value).toBe("done");
  expect(result.calls.some((call) => "omitted" in call)).toBe(true);
});

test("a large answer reserves 40 percent of the default cap ahead of the call log", async () => {
  const { execute } = setup(["read_file"]);
  const response = await execute(`${crowdedCallLog}\nreturn "x".repeat(6_000);`);
  expect(response.ok).toBe(true);
  expect(response.output.length).toBeLessThanOrEqual(6_000);
  const result: RunCodeResult = JSON.parse(response.output);
  expect(String(result.value)).toEndWith("[run_code output truncated]");
  expect(JSON.stringify(result.value).length).toBe(2_400);
  expect(result.calls.length).toBeGreaterThan(1);
  expect(result.calls.some((call) => "omitted" in call)).toBe(true);
});

test("a large answer reserves at least 200 characters when the cap allows it", async () => {
  const { execute } = setup(["read_file"], undefined, { outputMaxChars: 450 });
  const response = await execute(`${crowdedCallLog}\nreturn "🐾".repeat(300);`);
  expect(response.ok).toBe(true);
  expect(response.output.length).toBeLessThanOrEqual(450);
  const result: RunCodeResult = JSON.parse(response.output);
  expect(String(result.value)).toMatch(/^"(?:🐾)+\[run_code output truncated\]$/u);
  expect(JSON.stringify(result.value).length).toBeGreaterThanOrEqual(199);
  expect(JSON.stringify(result.value).length).toBeLessThanOrEqual(200);
  expect(result.calls.length).toBeGreaterThan(1);
});

test("a crowded failure keeps stopped_at and at least 200 error characters plus an ellipsis", async () => {
  const { execute } = setup(["read_file"], async (_name, args) => args.path === "fail"
    ? { ok: false, output: "x".repeat(2_000) }
    : { ok: true, output: "read" }, { outputMaxChars: 255 });
  const response = await execute(`${crowdedCallLog}\nws.read("fail");`);
  expect(response.ok).toBe(false);
  expect(response.output.length).toBeLessThanOrEqual(255);
  const result: RunCodeResult = JSON.parse(response.output);
  expect(result.stopped_at).toBe(401);
  expect(result.error).toStartWith(("read_file: " + "x".repeat(200)).slice(0, 200));
  expect(result.error).toEndWith("…");
});

test("a tiny failure result keeps stopped_at and signals the clipped error", async () => {
  const { execute } = setup(["read_file"], async () => ({ ok: false, output: "missing file" }), { outputMaxChars: 32 });
  const response = await execute('ws.read("missing");');
  expect(response.ok).toBe(false);
  expect(response.output.length).toBeLessThanOrEqual(32);
  expect(JSON.parse(response.output)).toMatchObject({ stopped_at: 1, error: expect.stringMatching(/^r.*…$/) });
});
