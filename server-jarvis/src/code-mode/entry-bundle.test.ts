import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

let outputDir = "";
let entryHasWorkerReference = false;
let runCodeModule: { createRunCodeTool?: (options: any) => { execute(args: Record<string, unknown>): Promise<{ ok: boolean; output: string }> } };

beforeAll(async () => {
  outputDir = await mkdtemp(path.join(tmpdir(), "jarvis-code-mode-entry-"));
  const root = path.resolve(import.meta.dir, "../../..");
  const server = await Bun.build({
    entrypoints: [path.join(root, "server-jarvis/src/index.ts")],
    outdir: outputDir,
    target: "bun",
    naming: { entry: "index.js", chunk: "[name]-[hash].[ext]", asset: "[name].[ext]" },
  });
  expect(server.success).toBe(true);
  const entry = server.outputs.find(({ path: outputPath }) => path.basename(outputPath) === "index.js");
  expect(entry).toBeDefined();
  entryHasWorkerReference = /new URL\(["']\.\/sandbox-worker\.ts["'],\s*import\.meta\.url\)/.test(await entry!.text());

  const smokeDir = path.join(outputDir, "smoke");
  await mkdir(smokeDir, { recursive: true });
  const runCodeBundle = await Bun.build({
    entrypoints: [path.join(root, "server-jarvis/src/code-mode/run-code.ts")],
    outdir: smokeDir,
    target: "bun",
    naming: { entry: "run-code.js", asset: "[name].[ext]" },
  });
  expect(runCodeBundle.success).toBe(true);

  const worker = await Bun.build({
    entrypoints: [path.join(root, "server-jarvis/src/code-mode/sandbox-worker.ts")],
    outdir: smokeDir,
    target: "bun",
    naming: { entry: "sandbox-worker.ts", asset: "[name].[ext]" },
  });
  expect(worker.success).toBe(true);
  const runCodeOutput = runCodeBundle.outputs.find(({ path: outputPath }) => path.basename(outputPath) === "run-code.js");
  expect(runCodeOutput).toBeDefined();
  runCodeModule = await import(pathToFileURL(runCodeOutput!.path).href) as typeof runCodeModule;
});

afterAll(async () => {
  if (outputDir) await rm(outputDir, { recursive: true, force: true });
});

test("the server entry bundle resolves run_code's worker beside itself", () => {
  expect(entryHasWorkerReference).toBe(true);
});

test("the built server executes run_code with its adjacent worker and QuickJS WASM", async () => {
  const runCode = runCodeModule.createRunCodeTool!({
    available: new Set(),
    invoke: async () => ({ ok: true, output: "" }),
    wallDeadlineAt: () => Date.now() + 20_000,
  });
  const result = await runCode.execute({ code: "40 + 2" });
  expect(result.ok).toBe(true);
  expect(result.output).toContain('"value":42');
});
