import { Console } from "node:console";
import { createWriteStream, readFileSync, realpathSync, writeSync } from "node:fs";
import { devNull } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { CallExample } from "../types";

type Example = Omit<CallExample, "kind" | "runtime">;
type Result = { pass: boolean; detail: string };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function run(root: string, example: Example): Promise<Result> {
  let fn: (...args: unknown[]) => unknown;
  try {
    const path = realpathSync(resolve(root, example.module));
    const fromRoot = relative(root, path);
    if (!fromRoot || isAbsolute(fromRoot) || fromRoot === ".." || fromRoot.startsWith(`..${sep}`)) {
      return { pass: false, detail: "module is outside the acceptance copy" };
    }
    if (/^__.*__$/.test(example.exportName)) {
      return { pass: false, detail: "refused dunder export" };
    }
    const exports = await import(pathToFileURL(path).href);
    if (!Object.hasOwn(exports, example.exportName) || typeof exports[example.exportName] !== "function") {
      return { pass: false, detail: `export ${example.exportName} is not a function` };
    }
    fn = exports[example.exportName];
  } catch (error) {
    return { pass: false, detail: `could not import ${example.module}: ${message(error)}` };
  }

  let value: unknown;
  try {
    value = await fn(...JSON.parse(example.argsJson));
  } catch (error) {
    const detail = message(error);
    const pass = example.outcome === "throws" && detail.toLowerCase().includes(example.messageHas.toLowerCase());
    return { pass, detail: `threw: ${detail}` };
  }
  if (example.outcome === "throws") return { pass: false, detail: "returned instead of throwing" };
  const pass = Bun.deepEquals(value, JSON.parse(example.valueJson));
  return { pass, detail: pass ? "returned the expected value" : "returned a different value" };
}

const root = realpathSync(process.argv[2]!);
const examples: Example[] = JSON.parse(readFileSync(process.argv[3]!, "utf8"));
const marker = process.argv[4]!;
// Keep ordinary module logging off the fixed runner's result stream.
const sink = createWriteStream(devNull);
globalThis.console = Object.assign(new Console({ stdout: sink, stderr: sink }), {
  write: (...data: Parameters<typeof console.write>) => data.reduce(
    (total, item) => total + (typeof item === "string" ? Buffer.byteLength(item) : item.byteLength),
    0,
  ),
});
for (const example of examples) {
  let result: Result;
  try {
    result = await run(root, example);
  } catch (error) {
    result = { pass: false, detail: message(error) };
  }
  // The leading newline terminates any partial line the module left on
  // stdout, so this record always starts a fresh line for the reader. The
  // per-spawn marker prefix separates fixed-runner records from module
  // output written to the same stdout.
  writeSync(1, `\n${marker}:${JSON.stringify({ id: example.id, pass: result.pass, detail: result.detail.slice(0, 300) })}\n`);
}
sink.end();
