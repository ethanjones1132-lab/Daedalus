import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { noNetworkEnv, runExperiment, spawnBounded } from "./experiment";
import type { ContractCommand } from "./types";
import { workspaceContentHash } from "./workspace-hash";

const temps: string[] = [];
const possibleSurvivors: number[] = [];

/** Every fixture root contains a space: review focus 1. */
function workspace(files: Record<string, string> = {}): string {
  const temp = mkdtempSync(join(tmpdir(), "jarvis-stage-experiment-"));
  const root = join(temp, "root with space");
  mkdirSync(root, { recursive: true });
  for (const [relative, contents] of Object.entries(files)) {
    const target = join(root, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  temps.push(temp);
  return root;
}

function command(argv: string[], overrides: Partial<ContractCommand> = {}): ContractCommand {
  return {
    id: "test",
    label: argv.join(" "),
    timeoutMs: 10_000,
    family: "typescript",
    ...overrides,
    argv,
  };
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

function tasklistHasPid(pid: number): boolean {
  if (process.platform !== "win32") {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
  const listed = spawnSync("tasklist", ["/FI", `PID eq ${pid}`], {
    encoding: "utf8",
    windowsHide: true,
  });
  return new RegExp(`\\b${pid}\\b`).test(String(listed.stdout ?? ""));
}

afterEach(() => {
  for (const pid of possibleSurvivors.splice(0)) {
    if (!tasklistHasPid(pid)) continue;
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
  while (temps.length > 0) {
    const temp = temps.pop();
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
});

test("noNetworkEnv keeps the base env and sets every offline proxy value", () => {
  const env = noNetworkEnv({ PATH: "x", KEEP_ME: "yes" });

  expect(env.PATH).toBe("x");
  expect(env.KEEP_ME).toBe("yes");
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    expect(env[key]).toBe("http://127.0.0.1:9");
  }
  expect(env.NO_PROXY).toBe("");
  expect(env.npm_config_offline).toBe("true");
  expect(env.PIP_NO_INDEX).toBe("1");
});

test("a passing bun test in a workspace with a space gives pass with exit 0", async () => {
  const root = workspace({
    "passing.test.ts": 'import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n',
  });
  const argv = ["bun", "test", join(root, "passing.test.ts")];
  const record = await runExperiment({
    root,
    command: command(argv, { id: "bun_test", label: "bun test", family: "typescript" }),
    signal: signal(),
  });

  expect(record.kind).toBe("command");
  expect(record.checkId).toBe("bun_test");
  expect(record.label).toBe("bun test");
  expect(record.outcome).toBe("pass");
  expect(record.exitCode).toBe(0);
  expect(record.errors).toEqual([]);
  expect(record.errorsOmitted).toBe(0);
  expect(record.contentHash).toBe(await workspaceContentHash(root));
  expect(record.durationMs).toBeGreaterThanOrEqual(0);
});

test("a failing bun test gives fail with a workspace-relative located file and line", async () => {
  const root = workspace({
    "failing.test.ts": 'import { test } from "bun:test";\ntest("fails", () => { throw new Error("boom"); });\n',
  });
  const record = await runExperiment({
    root,
    command: command(["bun", "test", join(root, "failing.test.ts")]),
    signal: signal(),
  });

  expect(record.outcome).toBe("fail");
  expect(record.exitCode).not.toBe(0);
  expect(record.errors.length).toBeGreaterThan(0);
  expect(record.errors[0]!.file).toBe("failing.test.ts");
  expect(record.errors[0]!.line).toBe(2);
  expect(record.errors[0]!.file).not.toContain("\\");
  expect(record.tail.length).toBeLessThanOrEqual(800);
});

test("a missing executable gives error with Command not found as the tail", async () => {
  const root = workspace();
  const argv = ["definitely-not-a-command"];
  const record = await runExperiment({ root, command: command(argv), signal: signal() });

  expect(record.outcome).toBe("error");
  expect(record.exitCode).toBeNull();
  expect(record.tail).toBe("Command not found: definitely-not-a-command");

  const spawned = await spawnBounded({
    argv,
    cwd: root,
    env: noNetworkEnv(process.env),
    timeoutMs: 5_000,
    signal: signal(),
  });
  expect(spawned.spawnError).toBe("ENOENT");
  expect(spawned.timedOut).toBe(false);
  expect(spawned.exitCode).toBeNull();
});

test("a never-ending command times out and leaves no surviving process", async () => {
  const root = workspace();
  const marker = join(root, "pids.json");
  const hang = join(root, "hang.mjs");
  writeFileSync(hang, [
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    'const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],',
    '  { stdio: "ignore", detached: true, windowsHide: true });',
    'grandchild.unref();',
    'writeFileSync(process.argv[2], JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));',
    'setInterval(() => {}, 1000);',
    "",
  ].join("\n"));

  const started = Date.now();
  const record = await runExperiment({
    root,
    command: command(["bun", hang, marker], { timeoutMs: 1_500 }),
    signal: signal(),
  });
  const elapsed = Date.now() - started;

  expect(record.outcome).toBe("timeout");
  expect(record.exitCode).toBeNull();
  expect(elapsed).toBeLessThan(3_500);

  const pids = JSON.parse(readFileSync(marker, "utf8")) as { child: number; grandchild: number };
  possibleSurvivors.push(pids.child, pids.grandchild);
  // Give a failed kill a chance to show up rather than asserting on a race.
  await Bun.sleep(250);
  expect(tasklistHasPid(pids.child)).toBe(false);
  expect(tasklistHasPid(pids.grandchild)).toBe(false);
});

test("a script printing 6 MiB is captured up to 4 MiB and tails at 800 chars", async () => {
  const root = workspace();
  const loud = join(root, "loud.mjs");
  writeFileSync(loud, [
    'import { writeSync } from "node:fs";',
    "const chunk = Buffer.alloc(1024 * 1024, 0x78);",
    "for (let i = 0; i < 6; i += 1) writeSync(1, chunk);",
    "",
  ].join("\n"));
  const argv = ["bun", loud];
  const record = await runExperiment({ root, command: command(argv), signal: signal() });

  expect(record.outcome).toBe("pass");
  expect(record.tail.length).toBeLessThanOrEqual(800);
  expect(record.tail.length).toBeGreaterThan(0);

  const spawned = await spawnBounded({
    argv,
    cwd: root,
    env: noNetworkEnv(process.env),
    timeoutMs: 20_000,
    signal: signal(),
  });
  expect(Buffer.byteLength(spawned.output, "utf8")).toBe(4 * 1024 * 1024);
  expect(spawned.output.length).toBe(4 * 1024 * 1024);
});

test("spawnBounded runs in a cwd containing a space without a shell", async () => {
  const root = workspace();
  const spawned = await spawnBounded({
    argv: ["bun", "-e", "process.stdout.write(process.cwd())"],
    cwd: root,
    env: noNetworkEnv(process.env),
    timeoutMs: 10_000,
    signal: signal(),
  });

  expect(spawned.spawnError).toBeNull();
  expect(spawned.timedOut).toBe(false);
  expect(spawned.exitCode).toBe(0);
  expect(spawned.output.toLowerCase()).toContain("root with space");
});

test("spawnBounded passes stdin to the child", async () => {
  const root = workspace();
  const echo = join(root, "echo-stdin.mjs");
  writeFileSync(echo, [
    'let data = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (chunk) => { data += chunk; });',
    'process.stdin.on("end", () => { process.stdout.write(data); });',
    "",
  ].join("\n"));

  const spawned = await spawnBounded({
    argv: ["bun", echo],
    cwd: root,
    env: noNetworkEnv(process.env),
    timeoutMs: 10_000,
    signal: signal(),
    stdin: "hello from stdin",
  });

  expect(spawned.spawnError).toBeNull();
  expect(spawned.timedOut).toBe(false);
  expect(spawned.exitCode).toBe(0);
  expect(spawned.output).toBe("hello from stdin");
});

test("an injected contentHash is called once, before the command changes the workspace", async () => {
  const root = workspace();
  const sentinel = join(root, "written-by-command");
  const argv = ["bun", "-e", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "done")`];
  let existedWhenHashed: boolean | null = null;
  let calls = 0;
  const record = await runExperiment({
    root,
    command: command(argv),
    signal: signal(),
    contentHash: async () => {
      calls += 1;
      existedWhenHashed = existsSync(sentinel);
      return "before-the-run";
    },
  });

  expect(calls).toBe(1);
  expect(existedWhenHashed).toBe(false);
  expect(existsSync(sentinel)).toBe(true);
  expect(record.contentHash).toBe("before-the-run");
  expect(record.outcome).toBe("pass");
});
