import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { render, escapeHtml } from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cli = join(root, "src", "cli.ts");
const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
// Run the CLI exactly as a user would: Bun runs TS natively, Node needs type stripping.
const cliArgs = (extra: string[]): string[] =>
  isBun ? [cli, ...extra] : ["--experimental-strip-types", cli, ...extra];

function html(md: string): string {
  return render(md);
}

// --- headings -------------------------------------------------------------

test("# renders an <h1>", () => {
  assert.equal(html("# Title"), "<h1>Title</h1>\n");
});

test("## and ### render <h2> and <h3>", () => {
  assert.equal(html("## Two"), "<h2>Two</h2>\n");
  assert.equal(html("### Three"), "<h3>Three</h3>\n");
});

test("inline markup inside headings is parsed", () => {
  assert.equal(html("# A **bold** one"), "<h1>A <strong>bold</strong> one</h1>\n");
});

// --- paragraphs -----------------------------------------------------------

test("blank lines separate paragraphs", () => {
  assert.equal(html("one\n\ntwo\n"), "<p>one</p>\n\n<p>two</p>\n");
});

test("soft-wrapped lines join into one paragraph", () => {
  assert.equal(html("one\ntwo"), "<p>one two</p>\n");
});

// --- inline emphasis, code, links ----------------------------------------

test("**bold** becomes <strong>", () => {
  assert.equal(html("a **b** c"), "<p>a <strong>b</strong> c</p>\n");
});

test("*italic* becomes <em>", () => {
  assert.equal(html("a *b* c"), "<p>a <em>b</em> c</p>\n");
});

test("`code` becomes <code>", () => {
  assert.equal(html("use `x=1` now"), "<p>use <code>x=1</code> now</p>\n");
});

test("code spans are literal: no emphasis inside them", () => {
  assert.equal(html("`a *b*`"), "<p><code>a *b*</code></p>\n");
});

test("[text](url) becomes an anchor", () => {
  assert.equal(html("[docs](https://example.com)"), '<p><a href="https://example.com">docs</a></p>\n');
});

test("inline markup inside link labels is parsed", () => {
  assert.equal(html("[**docs**](https://e.com)"), '<p><a href="https://e.com"><strong>docs</strong></a></p>\n');
});

// --- lists ----------------------------------------------------------------

test("consecutive '- ' items become one <ul>", () => {
  assert.equal(html("- a\n- b\n"), "<ul>\n  <li>a</li>\n  <li>b</li>\n</ul>\n");
});

test("list items split from their paragraph", () => {
  assert.equal(html("lead\n- a\n\nafter"), "<p>lead</p>\n\n<ul>\n  <li>a</li>\n</ul>\n\n<p>after</p>\n");
});

test("list items support inline markup", () => {
  assert.equal(html("- **a**"), "<ul>\n  <li><strong>a</strong></li>\n</ul>\n");
});

// --- escaping -------------------------------------------------------------

test("<, > and & are escaped in text", () => {
  assert.equal(
    html("5 < 6 & 7 > 3"),
    "<p>5 &lt; 6 &amp; 7 &gt; 3</p>\n",
  );
});

test("raw HTML in the source is escaped, not passed through", () => {
  const out = html("<img src=x onerror=alert(1)> & <script>bad()</script>");
  assert.ok(!out.includes("<script"), "script tag leaked through");
  assert.ok(!out.includes("<img"), "img tag leaked through");
  assert.ok(out.includes("&lt;script&gt;"));
  assert.ok(out.includes("&amp;"));
});

test("escapeHtml() covers & < >", () => {
  assert.equal(escapeHtml("&<>"), "&amp;&lt;&gt;");
});

test("escaping happens inside code spans and link URLs too", () => {
  assert.equal(html("`<b>`"), "<p><code>&lt;b&gt;</code></p>\n");
  assert.equal(html("[a](http://x.com/?a=1&b=2)"), '<p><a href="http://x.com/?a=1&amp;b=2">a</a></p>\n');
});

// --- javascript: URLs -----------------------------------------------------

test("a javascript: link is rendered as plain text, not an anchor", () => {
  const out = html("[click](javascript:alert(1))");
  assert.ok(!out.includes("<a"), "javascript: link produced an anchor");
  assert.ok(!out.includes("javascript:alert(1))".slice(0, 5) === false, "literal text missing"));
  assert.equal(out, "<p>[click](javascript:alert(1))</p>\n");
});

test("a whitespace-padded javascript: URL is still blocked", () => {
  const out = html("[click](  javascript:alert(1))");
  assert.ok(!out.includes("<a"));
  assert.ok(out.includes("&lt;") === false);
});

test("safe schemes still link", () => {
  assert.equal(
    html("[m](mailto:a@b.c)"),
    '<p><a href="mailto:a@b.c">m</a></p>\n',
  );
});

// --- CLI ------------------------------------------------------------------

test("the CLI prints the HTML of a Markdown file to stdout", () => {
  const out = execFileSync(
    process.execPath,
    ["--experimental-strip-types", cli, join(root, "fixtures", "sample.md")],
    { encoding: "utf8" },
  );
  assert.ok(out.startsWith("<h1>"), `unexpected first bytes: ${out.slice(0, 40)}`);
  assert.ok(out.includes("<strong>bold</strong>"));
  assert.ok(out.includes("<ul>"));
  assert.ok(out.includes("<li>"));
  assert.ok(out.includes("&lt;div&gt;"), "CLI output was not escaped");
  assert.ok(!out.includes("<a href=\"javascript:"), "CLI emitted a javascript: anchor");
});

test("the CLI exits non-zero for a missing file", () => {
  try {
    execFileSync(
      process.execPath,
      ["--experimental-strip-types", cli, join(root, "does-not-exist.md")],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    assert.fail("expected a non-zero exit");
  } catch (err) {
    assert.equal((err as { status: number | null }).status, 2);
  }
});

test("the CLI prints usage without an argument", () => {
  try {
    execFileSync(process.execPath, ["--experimental-strip-types", cli], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.fail("expected a non-zero exit");
  } catch (err) {
    assert.equal((err as { status: number | null }).status, 2);
    assert.match(
      (err as { stdout: string }).stdout,
      /Usage: mini-md <file\.md>/,
    );
  }
});
