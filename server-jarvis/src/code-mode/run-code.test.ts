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
  return {
    tool,
    invoked,
    async run(code: string): Promise<RunCodeResult> {
      expiresAt = Date.now() + 3_000;
      const result = await tool.execute({ code });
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
    const globals = [typeof fetch, typeof require, typeof Bun, typeof process, typeof Deno, typeof fs, typeof readFile];
    try { globalThis.__proto__ = { ambient: true }; } catch {}
    try { host.call("shell_execute", {}); } catch {}
    try { host.call("write_file", { path: "notes.txt", content: "no" }); } catch {}
    return [...globals, typeof globalThis.__proto__, typeof globalThis.ambient, ws.read("notes.txt")];
  `);
  expect(result.ok).toBe(true);
  expect(result.value).toEqual([...Array(9).fill("undefined"), "read_file output"]);
  expect(invoked).toEqual([{ name: "read_file", args: { path: "notes.txt" } }]);
  expect(result.calls).toEqual([
    { tool: "shell_execute", ok: false },
    { tool: "write_file", ok: false, path: "notes.txt" },
    { tool: "read_file", ok: true, path: "notes.txt" },
  ]);
  expect(result).not.toHaveProperty("stopped_at");
});

test("output over 6,000 characters is truncated with the marker", async () => {
  const { run } = setup([]);
  const result = await run('return { text: "x".repeat(6_001) };');
  expect(result.ok).toBe(true);
  expect(typeof result.value).toBe("string");
  expect(String(result.value)).toStartWith('{"text":"');
  expect(String(result.value)).toEndWith("[run_code output truncated]");
  expect(JSON.stringify(result.value).length).toBeLessThanOrEqual(6_000);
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
  expect(await run('try { ws.read("a"); } catch (e) { [e.name, e.message]; }')).toEqual({
    ok: true, value: ["WsError", "read_file: missing"], calls: [{ tool: "read_file", ok: false, path: "a" }],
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
  const { run } = setup([], undefined, { outputMaxChars: 65 });
  const result = await run('return String.fromCharCode(34).repeat(50);');
  expect(String(result.value)).toEndWith("[run_code output truncated]");
  expect(JSON.stringify(result.value).length).toBeLessThanOrEqual(65);
});
