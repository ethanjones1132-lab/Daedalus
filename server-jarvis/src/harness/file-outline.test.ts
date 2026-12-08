import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { outlineFile } from "./file-outline";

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
  for (const path of ["notes.md", "Makefile", ".js"]) {
    expect(outlineFile(path, text)).toEqual(windows);
  }
});
