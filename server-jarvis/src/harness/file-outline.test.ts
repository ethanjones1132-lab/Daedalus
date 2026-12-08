import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { OUTLINE_LANGUAGES, outlineFile } from "./file-outline";

const tetrisIndex = readFileSync(resolve(import.meta.dir, "fixtures/outline/tetris-index.html"), "utf8");
const tetrisStyle = readFileSync(resolve(import.meta.dir, "fixtures/outline/tetris-style.css"), "utf8");
const nightShift = readFileSync(resolve(import.meta.dir, "fixtures/outline/night-shift-single-file.html"), "utf8");

test("outlines an html game", () => {
  const index = outlineFile("index.html", tetrisIndex);
  expect(index).toEqual([
    { label: "<head>", from: 3, to: 8 },
    { label: "<body>", from: 9, to: 79 },
    { label: "<script>", from: 80, to: 82 },
  ]);
  expect(index.some(({ label }) => label === "<style>")).toBe(false);

  const singleFile = outlineFile("night-shift-single-file.html", nightShift);
  expect(singleFile).toEqual([
    { label: "<head>", from: 3, to: 6 },
    { label: "<style>", from: 7, to: 98 },
    { label: "<script>", from: 99, to: 109 },
    { label: "function beep", from: 110, to: 120 },
    { label: "function toast", from: 121, to: 121 },
    { label: "function shake", from: 122, to: 123 },
    { label: "function empty", from: 124, to: 124 },
    { label: "function refill", from: 125, to: 125 },
    { label: "function take", from: 126, to: 126 },
    { label: "function spawn", from: 127, to: 131 },
    { label: "function collides", from: 132, to: 139 },
    { label: "function rotate", from: 140, to: 149 },
    { label: "function merge", from: 150, to: 170 },
    { label: "function step", from: 171, to: 171 },
    { label: "function hardDrop", from: 172, to: 176 },
    { label: "function ghostY", from: 177, to: 177 },
    { label: "function cell", from: 178, to: 185 },
    { label: "function draw", from: 186, to: 215 },
    { label: "function hud", from: 216, to: 223 },
    { label: "function showOver", from: 224, to: 224 },
    { label: "function togglePause", from: 225, to: 230 },
    { label: "function reset", from: 231, to: 235 },
    { label: "function loop", from: 236, to: 255 },
    { label: "function act", from: 256, to: 290 },
  ]);
});

test("keeps valid ranges for HTML anchors on the same line", () => {
  const html = "<html><head><style>a{color:red}</style></head><body><script>function f(){}</script></body></html>";
  const outline = outlineFile("index.html", html);
  expect(outline).toContainEqual({ label: "function f", from: 1, to: 1 });
  expect(outline.every(({ from, to }) => from === 1 && to === 1)).toBe(true);
});

test("outlines js, ts, css, py and rs", () => {
  const js = "function x() {\n  return 1;\n}\nclass Y {}\nconst z = (n) => n + 1;\n";
  expect(outlineFile("sample.js", js)).toEqual([
    { label: "function x", from: 1, to: 3 },
    { label: "class Y", from: 4, to: 4 },
    { label: "const z = (...) =>", from: 5, to: 5 },
  ]);

  const ts = "export function x(): number { return 1; }\nexport class Y {}\nconst z = (n: number) => n + 1;\n";
  expect(outlineFile("sample.ts", ts)).toEqual([
    { label: "function x", from: 1, to: 1 },
    { label: "class Y", from: 2, to: 2 },
    { label: "const z = (...) =>", from: 3, to: 3 },
  ]);

  expect(outlineFile("sample.css", ":root, body {\n  color: red;\n}\n")).toEqual([
    { label: ":root, body", from: 1, to: 3 },
  ]);
  const groupedSelectors = outlineFile("tetris-style.css", tetrisStyle);
  expect(groupedSelectors).toContainEqual({ label: "html, body", from: 17, to: 26 });

  const py = "def x():\n    return 1\n\nclass Y:\n    pass\n";
  expect(outlineFile("sample.py", py)).toEqual([
    { label: "def x", from: 1, to: 3 },
    { label: "class Y", from: 4, to: 5 },
  ]);

  const rs = "fn x() {}\nstruct Y;\nimpl Y {}\n";
  expect(outlineFile("sample.rs", rs)).toEqual([
    { label: "fn x", from: 1, to: 1 },
    { label: "struct Y", from: 2, to: 2 },
    { label: "impl Y", from: 3, to: 3 },
  ]);
});

test("outlines a CSS rule that starts on the previous rule's closing line", () => {
  expect(outlineFile("sample.css", ".a {\n color: red;\n} .b {\n color: blue;\n}")).toEqual([
    { label: ".a", from: 1, to: 2 },
    { label: ".b", from: 3, to: 5 },
  ]);
});

test("outlines both top-level rules in minified CSS", () => {
  expect(outlineFile("sample.css", ".a{color:red}.b{color:blue}")).toEqual([
    { label: ".a", from: 1, to: 1 },
    { label: ".b", from: 1, to: 1 },
  ]);
});

test("ignores CSS delimiters inside strings", () => {
  const css = '@charset "UTF-8"; .a[data-value="x;y"]{content:"}"}.b{color:blue}';
  expect(outlineFile("sample.css", css)).toEqual([
    { label: '.a[data-value="x;y"]', from: 1, to: 1 },
    { label: ".b", from: 1, to: 1 },
  ]);
});

test("outlines Rust functions with visibility and qualifiers", () => {
  const rs = [
    "pub unsafe fn public_unsafe() {}",
    "unsafe fn private_unsafe() {}",
    "const fn private_const() {}",
    "pub const fn public_const() {}",
    "pub(crate) fn crate_visible() {}",
    "async fn asynchronous() {}",
  ].join("\n");
  expect(outlineFile("sample.RS", rs)).toEqual([
    { label: "fn public_unsafe", from: 1, to: 1 },
    { label: "fn private_unsafe", from: 2, to: 2 },
    { label: "fn private_const", from: 3, to: 3 },
    { label: "fn public_const", from: 4, to: 4 },
    { label: "fn crate_visible", from: 5, to: 5 },
    { label: "fn asynchronous", from: 6, to: 6 },
  ]);
});

test("counts CRLF lines without adding a line after the final terminator", () => {
  const html = "<head></head>\r\n<script>\r\nfunction f() {}\r\n</script>\r\n";
  expect(outlineFile("index.html", html)).toEqual([
    { label: "<head>", from: 1, to: 1 },
    { label: "<script>", from: 2, to: 2 },
    { label: "function f", from: 3, to: 4 },
  ]);
});

test("includes the final line without a trailing newline", () => {
  expect(outlineFile("sample.ts", "function f() {\n  return 1;\n}")).toEqual([
    { label: "function f", from: 1, to: 3 },
  ]);
});

test("returns no entries for an empty file", () => {
  expect(outlineFile("empty.html", "")).toEqual([]);
  expect(outlineFile("Makefile", "")).toEqual([]);
});

test("caps a 5,000-line file at 24 entries", () => {
  const lines = Array.from({ length: 5_000 }, () => "");
  for (let index = 0; index < 30; index += 1) {
    lines[index * 100] = `function f${index}() {}`;
  }
  lines[4_999] = "// eof";

  const outline = outlineFile("large.ts", lines.join("\n"));
  expect(outline).toHaveLength(24);
  expect(outline.map(({ label }) => label)).toEqual([
    ...Array.from({ length: 23 }, (_, index) => `function f${index}`),
    "function f29",
  ]);
  expect(outline[0]).toEqual({ label: "function f0", from: 1, to: 100 });
  expect(outline.at(-1)).toEqual({ label: "function f29", from: 2901, to: 5000 });
});

test("falls back to 50-line windows for unknown types", () => {
  const text = Array.from({ length: 121 }, (_, index) => `line ${index + 1}`).join("\n");
  const windows = [
    { label: "Lines 1-50", from: 1, to: 50 },
    { label: "Lines 51-100", from: 51, to: 100 },
    { label: "Lines 101-121", from: 101, to: 121 },
  ];
  for (const path of ["notes.txt", "Makefile", ".js"]) {
    expect(outlineFile(path, text)).toEqual(windows);
  }
});

const outlineFixture = (name: string) =>
  readFileSync(resolve(import.meta.dir, "fixtures/outline", name), "utf8");

const repositoryFixtures = [
  {
    path: "selector-loop.ts",
    text: outlineFixture("repo/selector-loop.ts"),
    labels: ["interface AttachmentEvidence", "interface SelectorLoopInput", "interface SelectorLoopResult", "function runSelectorLoop"],
  },
  {
    path: "activity-feed.tsx",
    text: outlineFixture("repo/activity-feed.tsx"),
    labels: ["function prettyArgs", "function eventTime", "function ModelOutputPanel", "function ToolCallCard", "function ActivityFeed"],
  },
  {
    path: "memory-age.rs",
    text: outlineFixture("repo/memory-age.rs"),
    labels: ["fn memory_age_score", "fn combined_score", "fn is_stale", "fn current_time_ms"],
  },
  {
    path: "test-exclude.py",
    text: outlineFixture("repo/test-exclude.py"),
    labels: ["class ExcludeTest", "ExcludeTest.test_lab_terms_hit", "ExcludeTest.test_phrase_hit"],
  },
  {
    path: "local-api.ps1",
    text: outlineFixture("repo/local-api.ps1"),
    labels: ["function Get-JarvisLocalHeaders", "function New-JarvisLocalHttpClient", "function Start-JarvisPrivateLaunch"],
  },
  {
    path: "bridge-ownership.md",
    text: outlineFixture("repo/bridge-ownership.md"),
    labels: [
      "# ADR: Jarvis device bridge ownership",
      "## Decision",
      "## Consequences",
    ],
  },
  {
    path: "server-package.json",
    text: outlineFixture("repo/server-package.json"),
    labels: ["name", "private", "version", "scripts"],
  },
  {
    path: "tauri-cargo.toml",
    text: outlineFixture("repo/tauri-cargo.toml"),
    labels: ["[package]", "[lib]", "[build-dependencies]", "[dependencies]"],
  },
];

const syntheticFixtures = [
  { path: "queue.go", text: outlineFixture("langs/queue.go") },
  { path: "queue.java", text: outlineFixture("langs/queue.java") },
  { path: "queue.kt", text: outlineFixture("langs/queue.kt") },
  { path: "cache.cs", text: outlineFixture("langs/cache.cs") },
  { path: "counter.swift", text: outlineFixture("langs/counter.swift") },
  { path: "math.c", text: outlineFixture("langs/math.c") },
  { path: "vector.hpp", text: outlineFixture("langs/vector.hpp") },
  { path: "queue.rb", text: outlineFixture("langs/queue.rb") },
  { path: "job.php", text: outlineFixture("langs/job.php") },
  { path: "schema.sql", text: outlineFixture("langs/schema.sql") },
  { path: "panel.vue", text: outlineFixture("langs/panel.vue") },
  { path: "settings.yaml", text: outlineFixture("langs/settings.yaml") },
  { path: "settings.toml", text: outlineFixture("langs/settings.toml") },
];

const allFixtures = [
  { path: "tetris-index.html", text: tetrisIndex },
  { path: "tetris-style.css", text: tetrisStyle },
  { path: "night-shift-single-file.html", text: nightShift },
  ...repositoryFixtures,
  ...syntheticFixtures,
];

function expectOutlineInvariants(path: string, text: string): void {
  const lineCount = text.length === 0 ? 0 : text.split(/\r?\n/).length - (text.endsWith("\n") ? 1 : 0);
  const outline = outlineFile(path, text);
  if (text.length > 0) expect(outline.length, `${path} should have an outline`).toBeGreaterThan(0);
  expect(outline.length, `${path} should stay under the entry cap`).toBeLessThanOrEqual(24);
  expect(outline.every(({ from, to }) => from >= 1 && from <= to && to <= lineCount), `${path} ranges`).toBe(true);
  expect(outline.every(({ label }) => label.length <= 120), `${path} labels`).toBe(true);
  expect(outline.every(({ from }, index) => index === 0 || outline[index - 1].from <= from), `${path} ordering`).toBe(true);
}

test("outlines real files from this repository", () => {
  for (const fixture of repositoryFixtures) {
    const labels = outlineFile(fixture.path, fixture.text).map(({ label }) => label);
    for (const expected of fixture.labels) expect(labels, fixture.path).toContain(expected);
    expectOutlineInvariants(fixture.path, fixture.text);
  }
});

test("outlines one synthetic sample per remaining language", () => {
  expect(outlineFile("queue.go", syntheticFixtures[0].text)).toEqual([
    { label: "type Queue", from: 3, to: 6 },
    { label: "Queue.Push", from: 7, to: 10 },
    { label: "type Resettable", from: 11, to: 11 },
    { label: "Resettable.Reset", from: 12, to: 14 },
    { label: "func NewQueue", from: 15, to: 15 },
  ]);
  expect(outlineFile("queue.java", syntheticFixtures[1].text)).toEqual([
    { label: "class Queue", from: 1, to: 1 },
    { label: "Queue.size", from: 2, to: 2 },
    { label: "Queue.reset", from: 3, to: 5 },
    { label: "interface Resettable", from: 6, to: 6 },
    { label: "Resettable.reset", from: 7, to: 9 },
    { label: "enum State", from: 10, to: 10 },
  ]);
  expect(outlineFile("queue.kt", syntheticFixtures[2].text)).toEqual([
    { label: "class KotlinQueue", from: 1, to: 1 },
    { label: "KotlinQueue.size", from: 2, to: 2 },
    { label: "KotlinQueue.reset", from: 3, to: 5 },
    { label: "fun buildQueue", from: 6, to: 6 },
  ]);
  expect(outlineFile("cache.cs", syntheticFixtures[3].text)).toEqual([
    { label: "class Cache", from: 1, to: 1 },
    { label: "Cache.Size", from: 2, to: 2 },
    { label: "Cache.Clear", from: 3, to: 5 },
    { label: "interface Clearable", from: 6, to: 6 },
    { label: "Clearable.Clear", from: 7, to: 9 },
    { label: "record CacheEntry", from: 10, to: 10 },
  ]);
  expect(outlineFile("counter.swift", syntheticFixtures[4].text)).toEqual([
    { label: "struct Counter", from: 1, to: 1 },
    { label: "Counter.increment", from: 2, to: 2 },
    { label: "Counter.reset", from: 3, to: 5 },
    { label: "protocol Resettable", from: 6, to: 6 },
    { label: "Resettable.reset", from: 7, to: 9 },
    { label: "enum State", from: 10, to: 11 },
    { label: "func makeCounter", from: 12, to: 12 },
  ]);
  expect(outlineFile("math.c", syntheticFixtures[5].text)).toEqual([
    { label: "function add", from: 1, to: 4 },
    { label: "function clamp", from: 5, to: 7 },
  ]);
  expect(outlineFile("vector.hpp", syntheticFixtures[6].text)).toEqual([
    { label: "namespace geometry", from: 2, to: 2 },
    { label: "class Vector", from: 3, to: 3 },
    { label: "Vector.length", from: 4, to: 4 },
    { label: "Vector.normalize", from: 5, to: 6 },
    { label: "struct Point", from: 7, to: 7 },
    { label: "Point.distance", from: 8, to: 10 },
    { label: "#pragma region Utilities", from: 11, to: 12 },
  ]);
  expect(outlineFile("queue.rb", syntheticFixtures[7].text)).toEqual([
    { label: "class Queue", from: 1, to: 1 },
    { label: "Queue.push", from: 2, to: 7 },
    { label: "Queue.clear", from: 8, to: 11 },
    { label: "def build_queue", from: 12, to: 15 },
    { label: "module Helpers", from: 16, to: 16 },
    { label: "Helpers.lookup", from: 17, to: 20 },
  ]);
  expect(outlineFile("job.php", syntheticFixtures[8].text)).toEqual([
    { label: "function normalize", from: 2, to: 5 },
    { label: "class WorkItem", from: 6, to: 6 },
    { label: "WorkItem.save", from: 7, to: 7 },
    { label: "WorkItem.reset", from: 8, to: 10 },
    { label: "interface Resettable", from: 11, to: 11 },
    { label: "Resettable.reset", from: 12, to: 14 },
    { label: "trait Timestamped", from: 15, to: 15 },
    { label: "Timestamped.stamp", from: 16, to: 17 },
  ]);
  expect(outlineFile("schema.sql", syntheticFixtures[9].text)).toEqual([
    { label: "CREATE TABLE tasks", from: 1, to: 5 },
    { label: "CREATE VIEW open_tasks", from: 6, to: 7 },
    { label: "CREATE FUNCTION task_count", from: 8, to: 11 },
    { label: "CREATE INDEX tasks_title_idx", from: 12, to: 12 },
  ]);
  expect(outlineFile("panel.vue", syntheticFixtures[10].text)).toEqual([
    { label: "<template>", from: 1, to: 3 },
    { label: "<script>", from: 4, to: 4 },
    { label: "interface Props", from: 5, to: 8 },
    { label: "function useTitle", from: 9, to: 12 },
    { label: "<style>", from: 13, to: 15 },
  ]);

  for (const fixture of syntheticFixtures) expectOutlineInvariants(fixture.path, fixture.text);
});

test("data outlines JSON keys and YAML or TOML top-level entries", () => {
  expect(outlineFile("settings.yaml", syntheticFixtures[11].text)).toEqual([
    { label: "name", from: 1, to: 1 },
    { label: "steps", from: 2, to: 4 },
    { label: "enabled", from: 5, to: 5 },
  ]);
  expect(outlineFile("settings.toml", syntheticFixtures[12].text)).toEqual([
    { label: "name", from: 1, to: 1 },
    { label: "version", from: 2, to: 3 },
    { label: "[worker]", from: 4, to: 6 },
    { label: "[storage.cache]", from: 7, to: 8 },
  ]);
  const json = '{\n  "root": { "nested": true },\n  "enabled": true\n}';
  expect(outlineFile("settings.json", json)).toEqual([
    { label: "root", from: 2, to: 2 },
    { label: "enabled", from: 3, to: 4 },
  ]);
});

test("every outline language has a fixture", () => {
  const fixtures = allFixtures.map(({ path }) => extname(path).toLowerCase());
  const missing = OUTLINE_LANGUAGES.filter(({ extensions }) => !extensions.some((extension) => fixtures.includes(extension)));
  expect(missing).toEqual([]);
});

test("outline invariants hold for every game, repository, and language fixture", () => {
  for (const fixture of allFixtures) expectOutlineInvariants(fixture.path, fixture.text);
});

test("known source types with no declarations use 50-line windows", () => {
  const text = Array.from({ length: 51 }, () => "// no declarations").join("\n");
  expect(outlineFile("empty-module.ts", text)).toEqual([
    { label: "Lines 1-50", from: 1, to: 50 },
    { label: "Lines 51-51", from: 51, to: 51 },
  ]);
});

test("JS declarations include type forms and only direct class members", () => {
  const source = [
    "export interface Runner {",
    "  run(): void;",
    "}",
    "type Task = string;",
    "enum Phase { Ready }",
    "export default function DefaultPage() {}",
    "export async function* stream() {}",
    "const handler = function () {};",
    "let make = function create() {};",
    "let select = (value: string) => value;",
    "class Controller {",
    "  async refresh() {}",
    "  runTask = () => {};",
    "  nested = {",
    "    ignored() {}",
    "  };",
    "}",
  ].join("\n");
  expect(outlineFile("component.tsx", source)).toEqual([
    { label: "interface Runner", from: 1, to: 1 },
    { label: "Runner.run", from: 2, to: 3 },
    { label: "type Task", from: 4, to: 4 },
    { label: "enum Phase", from: 5, to: 5 },
    { label: "export default", from: 6, to: 6 },
    { label: "function DefaultPage", from: 6, to: 6 },
    { label: "function stream", from: 7, to: 7 },
    { label: "const handler = function", from: 8, to: 8 },
    { label: "let make = function", from: 9, to: 9 },
    { label: "let select = (...) =>", from: 10, to: 10 },
    { label: "class Controller", from: 11, to: 11 },
    { label: "Controller.refresh", from: 12, to: 12 },
    { label: "Controller.runTask", from: 13, to: 17 },
  ]);
});

test("Python decorators attach to declarations and nested methods are skipped", () => {
  const source = [
    "@cache",
    "def fetch(key):",
    "    return key",
    "class Cache:",
    "    @property",
    "    def size(self):",
    "        return 1",
    "    @classmethod",
    "    async def create(cls):",
    "        def nested():",
    "            return None",
    "        return cls()",
  ].join("\n");
  expect(outlineFile("cache.py", source)).toEqual([
    { label: "def fetch", from: 1, to: 3 },
    { label: "class Cache", from: 4, to: 4 },
    { label: "Cache.size", from: 5, to: 7 },
    { label: "Cache.create", from: 8, to: 12 },
  ]);
});

test("Rust impl members use their type name", () => {
  const source = [
    "impl<'a> Runner {",
    "    pub async fn run(&self) {}",
    "    fn stop(&self) {}",
    "}",
  ].join("\n");
  expect(outlineFile("runner.rs", source)).toEqual([
    { label: "impl Runner", from: 1, to: 1 },
    { label: "Runner.run", from: 2, to: 2 },
    { label: "Runner.stop", from: 3, to: 4 },
  ]);
});

test("invalid JSON uses line windows and long labels are capped", () => {
  expect(outlineFile("broken.json", '{\n  "key": }\n')).toEqual([
    { label: "Lines 1-2", from: 1, to: 2 },
  ]);
  expect(outlineFile("long.md", `# ${"x".repeat(140)}`)[0].label).toHaveLength(120);
});

test.each([
  ["prompt.ts", ['const prompt = `', 'Use {x', 'function fake() {}', '`;', 'export function after() {}', 'class K {}'], ["function after", "class K"]],
  ["prompt.rs", ['const PROMPT: &str = r##"', 'Use {x and "#', 'fn fake() {}', '"##;', 'pub fn after() {}', 'struct K;'], ["fn after", "struct K"]],
  ["prompt.go", ['var prompt = `', 'Use {x\\', 'func fake() {}', '`', 'func after() {}', 'type K struct {}'], ["func after", "type K"]],
  ["Prompt.java", ['class Prompt {', '  String text = """', '    Use }x', '    void fake() {}', '    """;', '  void after() {}', '}', 'class K {}'], ["class Prompt", "Prompt.after", "class K"]],
  ["prompt.kt", ['val prompt = """', 'Use {x', 'fun fake() {}', '"""', 'fun after() {}', 'class K {}'], ["fun after", "class K"]],
  ["prompt.py", ['prompt = """', 'def fake():', '    pass', '"""', "other = '''", 'class Fake:', '    pass', "'''", 'def after():', '    pass', 'class K:', '    pass'], ["def after", "class K"]],
])("I1 ignores declarations and braces inside multiline strings in %s", (path, lines, labels) => {
  expect(outlineFile(path, lines.join("\n")).map(({ label }) => label)).toEqual(labels);
});

test("I1 stays inside a template across nested interpolation", () => {
  const source = [
    "const prompt = \x60outer", "  \x24{\x60inner", "function fake() {}", "Use {x", "\x60}", "\x60;",
    "export function after() {}",
  ].join("\n");
  expect(outlineFile("prompt.ts", source)).toEqual([{ label: "function after", from: 7, to: 7 }]);
});

test("I2 recognizes typed JS bindings with arrow or function initializers", () => {
  const source = [
    "export const Card: React.FC<Props> = ({ title }) => {",
    "  return title;",
    "};",
    "const handler: Handler = async (req) => req;",
    "const map: MapHandler<(n: number) => string> = function (n) { return n; };",
  ].join("\n");
  expect(outlineFile("card.tsx", source)).toEqual([
    { label: "const Card = (...) =>", from: 1, to: 3 },
    { label: "const handler = (...) =>", from: 4, to: 4 },
    { label: "const map = function", from: 5, to: 5 },
  ]);
});

test("I3 ignores Markdown headings inside matching fences", () => {
  const source = ["# Start", "````md", "```", "## Fake", "````", "~~~", "### Also fake", "~~~", "## End"].join("\n");
  expect(outlineFile("guide.mdx", source)).toEqual([
    { label: "# Start", from: 1, to: 8 },
    { label: "## End", from: 9, to: 9 },
  ]);
});

test("I4 Ruby modifiers leave subsequent methods with the correct class", () => {
  const source = [
    "class A", "  def foo", "    x = 1 if y", "    x = 2 unless y", "    x += 1 while y", "    x += 1 until y",
    "    if x", "      x += 1", "    end", "  end", "end", "class B", "  def bar", "  end", "end",
  ].join("\n");
  expect(outlineFile("classes.rb", source).map(({ label }) => label)).toEqual(["class A", "A.foo", "class B", "B.bar"]);
});

test.each([
  ["data.json", '{\n  "first": true,\n  "second": false\n}', [["first", 2], ["second", 3]]],
  ["data.yaml", "first: true\nsecond: false", [["first", 1], ["second", 2]]],
  ["data.toml", 'first = true\n[second]\nvalue = false', [["first", 1], ["[second]", 2]]],
])("I5 strips the BOM without moving data anchors in %s", (path, source, anchors) => {
  expect(outlineFile(path, `\uFEFF${source}`).map(({ label, from }) => [label, from])).toEqual(anchors);
});

test("P1 outlines JS value exports and skips nested declarations", () => {
  const source = [
    "export const profile = {", "  nested: true,", "};", "export let active = true;", "export var X = [1];",
    "export default { active };", "module.exports = { profile };", "function wrapper() {", "  const local = () => {};", "}",
  ].join("\n");
  expect(outlineFile("profile.js", source).map(({ label, from }) => [label, from])).toEqual([
    ["const profile", 1], ["let active", 4], ["var X", 5], ["export default", 6], ["module.exports", 7], ["function wrapper", 8],
  ]);
});

test("P2 outlines ambient declarations in .d.ts files", () => {
  const source = [
    'declare module "example" {', '  export function nested(): void;', '}', 'export declare namespace Queue {}',
    'declare function push(value: string): void;', 'export declare const size: number;', 'declare class Buffer {}',
    'export declare interface Options {}', 'declare type Handler<T> = (value: T) => void;', 'export declare const enum Mode {}',
  ].join("\n");
  expect(outlineFile("queue.d.ts", source).map(({ label }) => label)).toEqual([
    'module "example"', "namespace Queue", "function push", "const size", "class Buffer", "interface Options", "type Handler", "enum Mode",
  ]);
});

test("P3 outlines named top-level JS tests and suites", () => {
  const source = [
    'describe.skip("queue", () => {', '  test("nested", () => {});', '});',
    "test.only('waits', () => {});", 'it("drains", () => {});', 'test.each([', '  [1],', '])("retries %s", () => {});',
    'describe.each("cases", () => {});', 'test(variable, "not the first argument");',
    "it(\x60static name\x60, () => {});",
    "test.each\x60", "  value", "  \x24{1}", '\x60("table result", () => {});',
  ].join("\n");
  expect(outlineFile("queue.test.ts", source).map(({ label, from }) => [label, from])).toEqual([
    ['describe "queue"', 1], ['test "waits"', 4], ['test "drains"', 5], ['test "retries %s"', 6], ['describe "cases"', 9],
    ['test "static name"', 11], ['test "table result"', 12],
  ]);
  const longName = 'test("' + "n".repeat(200) + '", () => {});';
  expect(outlineFile("queue.test.ts", longName)[0].label).toBe('test "' + "n".repeat(113) + '"');
});

test("P4 outlines C++ definitions, namespace functions, test macros and typedef structs", () => {
  const source = [
    "int Engine::size() const { return 0; }", "bool", "Engine::ready() const", "{", "  return true;", "}",
    "namespace api {", "  int freeFunction()", "  {", "    return 1;", "  }", "  int prototype();", "}",
    "namespace {", "  static void helper() {}", "}", "TEST(Engine, Starts) {}", "TEST_F(EngineTest, Stops)", "{}",
    "TEST_P(EngineModes, Switches) {}", "struct EngineCheck : public juce::UnitTest {", "  void runTest() override {}", "};",
    "class QueueCheck : public juce::UnitTest {};", "typedef struct Named {", "  int value;", "} Named;",
    "typedef struct {", "  int count;", "} Anonymous;",
  ].join("\n");
  expect(outlineFile("engine.cpp", source).map(({ label, from }) => [label, from])).toEqual([
    ["Engine.size", 1], ["Engine.ready", 2], ["namespace api", 7], ["function freeFunction", 8],
    ["namespace (anonymous)", 14], ["function helper", 15], ["TEST(Engine, Starts)", 17],
    ["TEST_F(EngineTest, Stops)", 18], ["TEST_P(EngineModes, Switches)", 20], ["struct EngineCheck", 21],
    ["EngineCheck.runTest", 22], ["class QueueCheck", 24], ["struct Named", 25], ["struct Anonymous", 28],
  ]);
});

test("P5 outlines direct CSS rules within media and supports blocks", () => {
  const source = [
    "@media (max-width: 500px) {", "  .small { color: red; }", "  @supports (display: grid) { .deep { display: grid; } }",
    "  .other { color: green; }", "}", "@supports (display: grid) { .grid { display: grid; } }", ".plain { color: blue; }",
  ].join("\n");
  expect(outlineFile("layout.css", source).map(({ label, from }) => [label, from])).toEqual([
    ["@media (max-width: 500px) › .small", 2], ["@media (max-width: 500px) › .other", 4],
    ["@supports (display: grid) › .grid", 6], [".plain", 7],
  ]);
});

test("M2 bounds regex input and keeps brace depth after long lines", () => {
  const padding = " ".repeat(20_000);
  const source = `${padding}\nexport${padding}const value = {\n  key: true // ${"x".repeat(4_000)}\n};\nfunction after() {}`;
  const start = performance.now();
  const outline = outlineFile("wide.ts", source);
  expect(performance.now() - start).toBeLessThan(10);
  expect(outline.map(({ label }) => label)).toEqual(["const value", "function after"]);
  const longHeader = `function wide(${"x".repeat(4_000)}) {\nconst ignored = () => {};\n}\nfunction after() {}`;
  expect(outlineFile("wide.ts", longHeader).map(({ label }) => label)).toEqual(["function wide", "function after"]);
});

test("M5 every repository and language fixture has a structural anchor", () => {
  for (const { path, text } of [...repositoryFixtures, ...syntheticFixtures]) {
    expect(outlineFile(path, text).some(({ label }) => !/^Lines \d+-\d+$/.test(label)), path).toBe(true);
  }
});

test("M7 HTML scripts share JS string handling and retain IIFE anchors", () => {
  const source = [
    "<body>", "<script>", "(function () {", "const text = `", "function fake() {}", "`;", "function real() {}", "})();", "</script>", "</body>",
  ].join("\n");
  expect(outlineFile("index.html", source)).toEqual([
    { label: "<script>", from: 2, to: 6 }, { label: "function real", from: 7, to: 10 },
  ]);
});

test.each([
  ["value = if ready", "end"],
  ["kind = case value", "end"],
  ["result = begin", "end"],
  ["memo ||= unless ready", "end"],
  ["publish(if ready", "end)"],
  ["return begin", "end"],
  ["return if ready", "end"],
  ["value = while ready", "end"],
  ["value = until ready", "end"],
])("round 2 Ruby keeps the following method after %s", (opener, closer) => {
  const branch = opener.includes("case") ? ["    when :ready", "      :result"] : ["      :result"];
  const source = [
    "class A", "  def foo", "    " + opener, ...branch, "    " + closer, "  end", "  def baz", "  end", "end",
    "class B", "  def bar", "  end", "end",
  ].join("\n");
  expect(outlineFile("classes.rb", source).map(({ label }) => label)).toEqual(["class A", "A.foo", "A.baz", "class B", "B.bar"]);
});

test("round 2 Ruby keeps return guards and shift assignments as modifiers", () => {
  const source = [
    "class A", "  def foo", "    return if ready", "    return :value unless usable", "    flags <<= 1 if selected",
    "  end", "end", "class B", "  def bar", "  end", "end",
  ].join("\n");
  expect(outlineFile("guard.rb", source).map(({ label }) => label)).toEqual(["class A", "A.foo", "class B", "B.bar"]);
});

test.each([
  "x = if a then 1 else 2 end",
  "if a then 1 else 2 end",
  "items.each do |x| p x end",
  "items.each do |x| p x; end",
])("round 3 Ruby closes an inline block in a method: %s", (statement) => {
  const source = [
    "class A", "  def foo", "    " + statement, "  end", "  def baz", "  end", "end",
    "class B", "  def bar", "  end", "end",
  ].join("\n");
  expect(outlineFile("inline.rb", source).map(({ label }) => label)).toEqual([
    "class A", "A.foo", "A.baz", "class B", "B.bar",
  ]);
});

test("round 3 Ruby counts the semicolon before an inline method's end once", () => {
  const source = [
    "class A", "  def f; 1; end", "  def baz", "  end", "end",
    "class B", "  def bar", "  end", "end",
  ].join("\n");
  expect(outlineFile("methods.rb", source).map(({ label }) => label)).toEqual([
    "class A", "A.f", "A.baz", "class B", "B.bar",
  ]);
});

test.each(["class", "module"])("round 3 Ruby closes an inline %s before the next class", (keyword) => {
  const source = [keyword + " A; end", "  preload", "class B", "  def bar", "  end", "end"].join("\n");
  expect(outlineFile("containers.rb", source).map(({ label }) => label)).toEqual([keyword + " A", "class B", "B.bar"]);
});

test("round 3 Ruby leaves strings, comments, symbols and method names outside the end count", () => {
  const source = [
    "class A", "  def foo",
    '    if a then p("end", \'end\', \x60echo end\x60, :end, item.end) # end',
    "    end", "  end", "  def baz", "  end", "end",
    "class B", "  def bar", "  end", "end",
  ].join("\n");
  expect(outlineFile("inline.rb", source).map(({ label }) => label)).toEqual([
    "class A", "A.foo", "A.baz", "class B", "B.bar",
  ]);
});

test("round 2 JS recovers from a backtick in a regular expression", () => {
  const source = ["const re = /\x60/;", "function first() {}", "export function second() {}"].join("\n");
  expect(outlineFile("regex.ts", source)).toEqual([
    { label: "function first", from: 2, to: 2 },
    { label: "function second", from: 3, to: 3 },
  ]);
});

test.each([
  ["raw.rs", 'const TEXT: &str = r#"broken', "fn real() {}", "fn real"],
  ["raw.go", "var text = \x60broken", "func real() {}", "func real"],
  ["Raw.java", 'String text = """', "class Real {}", "class Real"],
  ["raw.kt", 'val text = """broken', "fun real() {}", "fun real"],
  ["raw.py", 'text = """broken', "def real():\n    pass", "def real"],
  ["raw.swift", 'let text = """', "func real() {}", "func real"],
  ["Raw.cs", 'var text = @"broken', "class Real {}", "class Real"],
  ["Raw.cs", 'var text = """', "class Real {}", "class Real"],
])("round 2 %s keeps declarations after an unmatched multiline opener %s", (path, opener, declaration, label) => {
  const source = [opener, declaration].join("\n");
  expect(outlineFile(path, source)).toEqual([{ label, from: 2, to: source.split("\n").length }]);
});

test("round 2 JS still treats an opener as ordinary text once its string crosses 2,000 lines", () => {
  const source = (padding: number) => [
    "const text = \x60", "function hidden() {}", ...Array.from({ length: padding }, () => ""),
    "\x60;", "function after() {}",
  ].join("\n");
  expect(outlineFile("limit.js", source(1_997))).toEqual([{ label: "function after", from: 2_001, to: 2_001 }]);
  expect(outlineFile("limit.js", source(1_998))).toEqual([
    { label: "function hidden", from: 2, to: 2_001 },
    { label: "function after", from: 2_002, to: 2_002 },
  ]);
});

test("round 2 Markdown scans headings after an unclosed fence", () => {
  const source = ["# A", "\x60\x60\x60", "## B", "# C"].join("\n");
  expect(outlineFile("unclosed.md", source)).toEqual([
    { label: "# A", from: 1, to: 2 },
    { label: "## B", from: 3, to: 3 },
    { label: "# C", from: 4, to: 4 },
  ]);
});

test("round 2 Markdown still recognizes a closed fence after an unclosed opener", () => {
  const source = ["# A", "~~~~", "## B", "~~~text", "# Hidden", "~~~", "# C"].join("\n");
  expect(outlineFile("unclosed.md", source)).toEqual([
    { label: "# A", from: 1, to: 2 },
    { label: "## B", from: 3, to: 6 },
    { label: "# C", from: 7, to: 7 },
  ]);
});

test("round 2 Swift ignores functions inside multiline strings", () => {
  const source = ['let text = """', "func fake() {}", "Use { here", '"""', "func real() {}"].join("\n");
  expect(outlineFile("note.swift", source)).toEqual([{ label: "func real", from: 5, to: 5 }]);
});

test.each([
  ['var text = @"', 'A doubled quote "" leaves this string open {', '";'],
  ['var text = """', 'Quotes "" leave this raw string open {', '""";'],
])("round 2 C# ignores classes inside multiline strings starting with %s", (opener, body, closer) => {
  const source = [opener, body, "class Fake {}", closer, "class Real {}"].join("\n");
  expect(outlineFile("Note.cs", source)).toEqual([{ label: "class Real", from: 5, to: 5 }]);
});

test("round 2 strips a source BOM before scanning without shifting ranges", () => {
  expect(outlineFile("queue.py", "\uFEFFclass A:\n    def foo(self):\n        pass")).toEqual([
    { label: "class A", from: 1, to: 1 },
    { label: "A.foo", from: 2, to: 3 },
  ]);
  expect(outlineFile("sample.c", "\uFEFFint first() { return 1; }")).toEqual([
    { label: "function first", from: 1, to: 1 },
  ]);
  expect(outlineFile("empty.txt", "\uFEFF")).toEqual([{ label: "Lines 1-1", from: 1, to: 1 }]);
});
