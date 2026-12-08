import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "../config";
import { createHarnessMakerTools } from "./maker-tools";

function makerTools(projectRoot: string, overrides: Partial<Parameters<typeof createHarnessMakerTools>[0]> = {}) {
  return createHarnessMakerTools({
    config: defaultConfig(projectRoot),
    projectRoot,
    signal: new AbortController().signal,
    runSensors: async () => ({ sensors: [] }),
    codeMode: true,
    ...overrides,
  });
}

test("a maker run_code write asks approval and records the write intent exactly like write_file", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "jarvis-maker-code-mode-"));
  const approvals: Array<{ name: string; arguments: Record<string, unknown>; policy_source: string }> = [];
  const intents: Array<{ path: string }> = [];
  const settled: Array<{ path: string; changed: boolean }> = [];
  const writtenPaths: string[] = [];
  try {
    const config = defaultConfig(projectRoot);
    config.tools.require_approval = [...config.tools.require_approval, "write_file"];
    const tools = makerTools(projectRoot, {
      config,
      chat_authority: true,
      requestApproval: async (request) => { approvals.push(request); return true; },
      onWriteIntent: (intent) => { intents.push({ path: path.relative(projectRoot, intent.path) }); },
      onWriteSettled: (effect) => { settled.push({ path: path.relative(projectRoot, effect.path), changed: effect.changed }); },
      onMutation: (written) => { writtenPaths.push(written); },
    });
    const write = tools.find(({ definition }) => definition.name === "write_file");
    const runCode = tools.find(({ definition }) => definition.name === "run_code");
    expect(write).toBeDefined();
    expect(runCode).toBeDefined();
    expect(runCode!.definition.description).not.toContain("ws.check()");

    const direct = await write!.execute({ path: "direct.txt", content: "direct" }, "direct-call");
    const scripted = await runCode!.execute({ code: 'ws.write("scripted.txt", "scripted")' }, "script-call");

    expect(direct.ok).toBe(true);
    expect(scripted.ok).toBe(true);
    expect(scripted.changed).toBe(true);
    expect(approvals.map(({ name }) => name)).toEqual(["write_file", "write_file"]);
    expect(approvals.map(({ policy_source }) => policy_source)).toEqual(["tool_requires_approval", "tool_requires_approval"]);
    expect(approvals.map(({ arguments: args }) => args.path)).toEqual(["direct.txt", "scripted.txt"]);
    expect(intents.map(({ path: target }) => target)).toEqual(["direct.txt", "scripted.txt"]);
    expect(settled.map(({ path: target, changed }) => ({ path: target, changed }))).toEqual([
      { path: "direct.txt", changed: true },
      { path: "scripted.txt", changed: true },
    ]);
    expect(writtenPaths).toEqual(["direct.txt", "scripted.txt"]);
    expect(await readFile(path.join(projectRoot, "scripted.txt"), "utf8")).toBe("scripted");
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("a read-only harness round's run_code cannot write", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "jarvis-maker-readonly-code-"));
  try {
    const tools = makerTools(projectRoot, { read_only: true });
    const runCode = tools.find(({ definition }) => definition.name === "run_code");
    expect(runCode).toBeDefined();
    expect(runCode!.definition.description).not.toContain("ws.write(");
    expect(runCode!.definition.description).not.toContain("ws.check()");
    const result = await runCode!.execute({ code: 'ws.write("blocked.txt", "no")' });
    expect(result.ok).toBe(false);
    expect(await Bun.file(path.join(projectRoot, "blocked.txt")).exists()).toBe(false);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("a scratch probe path written from run_code is refused", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "jarvis-maker-scratch-code-"));
  try {
    const tools = makerTools(projectRoot);
    const runCode = tools.find(({ definition }) => definition.name === "run_code");
    expect(runCode).toBeDefined();
    expect(runCode!.definition.description).toContain("ws.check()");
    const result = await runCode!.execute({ code: 'ws.write("_probe.ts", "probe")' });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("Scratch probe files are not part of the project");
    expect(await Bun.file(path.join(projectRoot, "_probe.ts")).exists()).toBe(false);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("a maker run_code deadline advances while its write approval is pending", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "jarvis-maker-approval-deadline-"));
  let approvalStartedAt: number | undefined;
  let pausedForMs = 0;
  let deadlineReads = 0;
  const deadlineAt = Date.now() + 1_500;
  try {
    const config = defaultConfig(projectRoot);
    config.tools.require_approval = [...config.tools.require_approval, "write_file"];
    const tools = makerTools(projectRoot, {
      config,
      chat_authority: true,
      wallDeadlineAt: () => {
        deadlineReads++;
        return deadlineAt + pausedForMs + (approvalStartedAt === undefined ? 0 : Date.now() - approvalStartedAt);
      },
      requestApproval: async () => {
        approvalStartedAt = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 1_800));
        pausedForMs += Date.now() - approvalStartedAt;
        approvalStartedAt = undefined;
        return true;
      },
    });
    const runCode = tools.find(({ definition }) => definition.name === "run_code");
    expect(runCode).toBeDefined();
    const result = await runCode!.execute({ code: 'ws.write("approved-late.txt", "ok")' });
    expect(result.ok).toBe(true);
    expect(deadlineReads).toBeGreaterThan(2);
    expect(await readFile(path.join(projectRoot, "approved-late.txt"), "utf8")).toBe("ok");
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});
