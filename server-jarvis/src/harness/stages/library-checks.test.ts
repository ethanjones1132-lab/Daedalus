import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { libraryCheckIds, runConsumerCheck, runReadmeCheck } from "./library-checks";

const temps: string[] = [];

/** Every fixture root contains a space: paths with spaces must survive pack/install. */
function workspace(files: Record<string, string> = {}): string {
  const temp = mkdtempSync(join(tmpdir(), "jarvis-library-checks-"));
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

function signal(): AbortSignal {
  return new AbortController().signal;
}

function libraryPackage(overrides: Record<string, unknown> = {}): Record<string, string> {
  return {
    "package.json": JSON.stringify({
      name: "jarvis-fixture-lib",
      version: "1.0.0",
      type: "module",
      main: "index.js",
      ...overrides,
    }),
    "index.js": 'export const hello = () => "hi";\n',
  };
}

afterEach(() => {
  while (temps.length > 0) {
    const temp = temps.pop();
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
});

test("a zero-dependency package with a working main gives consumer pass", async () => {
  const root = workspace(libraryPackage());
  const record = await runConsumerCheck({ root, signal: signal() });

  expect(record.kind).toBe("command");
  expect(record.checkId).toBe("consumer");
  expect(record.outcome).toBe("pass");
  expect(record.exitCode).toBe(0);
  expect(record.errors).toEqual([]);
  expect(record.errorsOmitted).toBe(0);
  expect(record.contentHash).toMatch(/^[0-9a-f]{64}$/);
  expect(record.durationMs).toBeGreaterThanOrEqual(0);
}, 60_000);

test("a main pointing at a missing dist gives consumer fail", async () => {
  const root = workspace({
    "package.json": JSON.stringify({
      name: "jarvis-fixture-lib", version: "1.0.0", type: "module", main: "dist/index.js",
    }),
  });
  const record = await runConsumerCheck({ root, signal: signal() });

  expect(record.outcome).toBe("fail");
  expect(record.exitCode).not.toBe(0);
  expect(record.tail).toContain("ERR_MODULE_NOT_FOUND");
}, 60_000);

test("an uncached dependency gives consumer missing with not runnable offline", async () => {
  const dependency = `jarvis-uncached-${Date.now()}-pkg`;
  const root = workspace(libraryPackage({ dependencies: { [dependency]: "1.0.0" } }));
  const record = await runConsumerCheck({ root, signal: signal() });

  expect(record.outcome).toBe("missing");
  expect(record.tail).toBe("not runnable offline");
  expect(record.errors).toEqual([]);
}, 60_000);

test("a README with a passing and a throwing js block gives one error at the second fence", async () => {
  const root = workspace({
    ...libraryPackage(),
    "README.md": [
      "# Demo",
      "",
      "```js",
      'import { hello } from "jarvis-fixture-lib";',
      'if (hello() !== "hi") throw new Error("wrong answer");',
      "```",
      "",
      "Let us break it:",
      "",
      "```js",
      'throw new Error("boom");',
      "```",
      "",
    ].join("\n"),
  });
  const record = await runReadmeCheck({ root, signal: signal() });

  expect(record.checkId).toBe("readme");
  expect(record.outcome).toBe("fail");
  expect(record.errors.length).toBe(1);
  expect(record.errors[0]!.file).toBe("README.md");
  expect(record.errors[0]!.line).toBe(10);
  expect(record.errors[0]!.message).toContain("boom");
}, 60_000);

test("a ts README block with a type annotation gives readme pass", async () => {
  const root = workspace({
    "package.json": JSON.stringify({
      name: "jarvis-fixture-lib", version: "1.0.0", type: "module", main: "index.js", types: "index.d.ts",
    }),
    "index.js": 'export const render = (value) => `rendered: ${value}`;\n',
    "index.d.ts": 'export declare function render(value: string): string;\n',
    "README.md": [
      "# TS demo",
      "",
      "```ts",
      'import { render } from "jarvis-fixture-lib";',
      'const html: string = render("x");',
      "if (!html) process.exit(1);",
      "```",
      "",
    ].join("\n"),
  });
  const record = await runReadmeCheck({ root, signal: signal() });

  expect(record.outcome).toBe("pass");
  expect(record.errors).toEqual([]);
}, 60_000);

test("a python README block runs from root and reports its opening fence line", async () => {
  const root = workspace({
    "pyproject.toml": '[project]\nname = "jarvis-py-fixture"\nversion = "1.0.0"\n',
    "README.md": [
      "# Python demo",
      "",
      "```python",
      "raise ValueError('kaboom')",
      "```",
      "",
    ].join("\n"),
  });

  expect(await libraryCheckIds(root)).toEqual(["readme"]);
  const record = await runReadmeCheck({ root, signal: signal() });
  expect(record.outcome).toBe("fail");
  expect(record.errors.length).toBe(1);
  expect(record.errors[0]!.file).toBe("README.md");
  expect(record.errors[0]!.line).toBe(3);
  expect(record.errors[0]!.message).toContain("kaboom");
}, 60_000);

test("libraryCheckIds offers both ids for a package with a js README block", async () => {
  const root = workspace({
    ...libraryPackage(),
    "README.md": ["# Demo", "", "```ts", "const x: number = 1;", "```", ""].join("\n"),
  });

  expect(await libraryCheckIds(root)).toEqual(["consumer", "readme"]);
});

test("libraryCheckIds gives [] for a Python-only workspace", async () => {
  const root = workspace({
    "pyproject.toml": '[project]\nname = "jarvis-py-fixture"\nversion = "1.0.0"\n',
    "main.py": "def main():\n    return 1\n",
  });

  expect(await libraryCheckIds(root)).toEqual([]);
});
