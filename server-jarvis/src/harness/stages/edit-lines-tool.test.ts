import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { contentSha256 } from "../../orchestration/content-fingerprint";
import { createEditLinesTool } from "./edit-lines-tool";

async function fixture(text: string, name = "file.txt") {
  const root = await mkdtemp(join(tmpdir(), "jarvis edit lines "));
  const path = join(root, name);
  await writeFile(path, text);
  return { root, path, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function setup(root: string, options: {
  seen?: (path: string, from: number, to: number, sha256: string) => boolean;
  ask?: (req: Parameters<Parameters<typeof createEditLinesTool>[0]["ask"]>[0]) => Promise<boolean>;
  onEdited?: Parameters<typeof createEditLinesTool>[0]["onEdited"];
} = {}) {
  const asks: unknown[] = [];
  const edits: unknown[] = [];
  const tool = createEditLinesTool({
    root,
    seen: options.seen ?? (() => true),
    ask: async (request) => { asks.push(request); return options.ask ? options.ask(request) : true; },
    onEdited: (event) => { edits.push(event); options.onEdited?.(event); },
    signal: new AbortController().signal,
  });
  return { tool, asks, edits };
}

test("replaces anchored lines and returns a numbered post-edit window and delta", async () => {
  const source = Array.from({ length:  10 }, (_, i) => `line ${i + 1}`).join("\n");
  const f = await fixture(source, "a file.txt");
  try {
    const { tool, asks, edits } = setup(f.root);
    const result = await tool.execute({ path: "a file.txt", sha8: contentSha256(source).slice(0, 8), edits: [{ from: 3, to: 4, replacement: "new 3\nnew 4\nnew 5" }] });
    expect(result.ok).toBe(true);
    expect(result.output).toContain(`Edited a file.txt · 1 edits · 11 lines · sha8 ${contentSha256((await readFile(f.path, "utf8"))).slice(0, 8)}`);
    expect(result.output).toContain("     1 | line 1\n     2 | line 2\n     3 | new 3\n     4 | new 4\n     5 | new 5\n     6 | line 5\n     7 | line 6");
    expect(asks).toHaveLength(1);
    expect(edits[0]).toEqual({ path: "a file.txt", oldSha256: contentSha256(source), newSha256: contentSha256(await readFile(f.path)), edits: [{ from: 3, to: 4, newLineCount: 3 }], shown: [{ from: 1, to: 7 }] });
  } finally { await f.cleanup(); }
});

test("inserts before a line and deletes a line range", async () => {
  const source = "one\ntwo\nthree";
  const f = await fixture(source);
  try {
    const { tool } = setup(f.root);
    let result = await tool.execute({ path: f.path, sha8: contentSha256(source).slice(0, 8), edits: [{ from: 2, to: 1, replacement: "inserted" }] });
    expect(result.ok).toBe(true);
    expect(await readFile(f.path, "utf8")).toBe("one\ninserted\ntwo\nthree");
    const updated = await readFile(f.path, "utf8");
    result = await tool.execute({ path: f.path, sha8: contentSha256(updated).slice(0, 8), edits: [{ from: 2, to: 3, replacement: "" }] });
    expect(result.ok).toBe(true);
    expect(await readFile(f.path, "utf8")).toBe("one\nthree");
  } finally { await f.cleanup(); }
});

test("rejects stale hashes and unseen ranges before approval without changing the file", async () => {
  const source = "one\ntwo\nthree";
  const f = await fixture(source);
  try {
    const { tool, asks } = setup(f.root, { seen: () => false });
    const stale = await tool.execute({ path: f.path, sha8: "00000000", edits: [{ from: 2, to: 2, replacement: "changed" }] });
    expect(stale).toMatchObject({ ok: false, errorCode: "edit_precondition" });
    expect(stale.output).toContain(`${f.path} changed since you read it (now ${contentSha256(source).slice(0, 8)}). Re-read lines 2-2 and retry.`);
    const unseen = await tool.execute({ path: f.path, sha8: contentSha256(source).slice(0, 8), edits: [{ from: 2, to: 2, replacement: "changed" }] });
    expect(unseen).toMatchObject({ ok: false, errorCode: "edit_precondition" });
    expect(unseen.output).toContain("Read lines 2-2 of file.txt before editing them.");
    expect(asks).toHaveLength(0);
    expect(await readFile(f.path, "utf8")).toBe(source);
  } finally { await f.cleanup(); }
});

test("rejects a nonexistent path before asking for approval", async () => {
  const root = await mkdtemp(join(tmpdir(), "jarvis missing edit "));
  try {
    const { tool, asks } = setup(root);
    const result = await tool.execute({ path: "missing.txt", sha8: "12345678", edits: [{ from: 1, to: 1, replacement: "created?" }] });
    expect(result).toMatchObject({ ok: false, errorCode: "edit_precondition" });
    expect(asks).toHaveLength(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("refuses overlapping edits and duplicate insert points atomically", async () => {
  const source = "one\ntwo\nthree\nfour";
  const f = await fixture(source);
  try {
    const { tool, asks } = setup(f.root);
    for (const edits of [
      [{ from: 1, to: 2, replacement: "x" }, { from: 2, to: 3, replacement: "y" }],
      [{ from: 2, to: 1, replacement: "x" }, { from: 2, to: 1, replacement: "y" }],
      [{ from: 2, to: 1, replacement: "x" }, { from: 2, to: 2, replacement: "y" }],
    ]) {
      const result = await tool.execute({ path: f.path, sha8: contentSha256(source).slice(0, 8), edits });
      expect(result).toMatchObject({ ok: false, errorCode: "edit_precondition" });
      expect(await readFile(f.path, "utf8")).toBe(source);
    }
    expect(asks).toHaveLength(0);
  } finally { await f.cleanup(); }
});

test("preserves CRLF and asks before editing outside the root", async () => {
  const source = "one\r\ntwo\r\nthree";
  const f = await fixture(source);
  try {
    const outside = join(await mkdtemp(join(tmpdir(), "outside ")), "external.txt");
    await writeFile(outside, source);
    const { tool, asks } = setup(f.root);
    const result = await tool.execute({ path: outside, sha8: contentSha256(source).slice(0, 8), edits: [{ from: 2, to: 2, replacement: "updated" }] });
    expect(result.ok).toBe(true);
    expect(result.path).toBe(outside);
    expect(await readFile(outside, "utf8")).toBe("one\r\nupdated\r\nthree");
    expect(asks).toHaveLength(1);
    await rm(resolve(outside, ".."), { recursive: true, force: true });
  } finally { await f.cleanup(); }
});

test("uses canonical workspace-relative paths for seen ranges and edit events", async () => {
  const root = await mkdtemp(join(tmpdir(), "jarvis relative edit "));
  const file = join(root, "src", "a.ts");
  await mkdir(join(root, "src"));
  await writeFile(file, "one\ntwo\nthree");
  try {
    const seenPaths: string[] = [];
    const editedPaths: string[] = [];
    const { tool, asks } = setup(root, {
      seen: (path) => { seenPaths.push(path); return true; },
      onEdited: (event) => { editedPaths.push(event.path); },
    });
    for (const path of ["./src/a.ts", "src\\a.ts", file]) {
      const current = await readFile(file, "utf8");
      const result = await tool.execute({ path, sha8: contentSha256(current).slice(0, 8), edits: [{ from: 1, to: 1, replacement: "one" }] });
      expect(result.ok).toBe(true);
      expect(result.path).toBe("src/a.ts");
    }
    expect(seenPaths).toEqual(["src/a.ts", "src/a.ts", "src/a.ts"]);
    expect(editedPaths).toEqual(["src/a.ts", "src/a.ts", "src/a.ts"]);
    expect(asks.map((request) => (request as { arguments: { path: string } }).arguments.path)).toEqual(["src/a.ts", "src/a.ts", "src/a.ts"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a wrong sha8 outside the workspace does not reveal the file hash or ask", async () => {
  const source = "one\ntwo\nthree";
  const f = await fixture(source);
  const outsideDir = await mkdtemp(join(tmpdir(), "jarvis outside hash "));
  const outside = join(outsideDir, "external.txt");
  await writeFile(outside, source);
  try {
    const { tool, asks } = setup(f.root);
    const result = await tool.execute({ path: outside, sha8: "00000000", edits: [{ from: 1, to: 1, replacement: "x" }] });
    expect(result).toMatchObject({ ok: false, errorCode: "edit_precondition" });
    expect(result.output).not.toContain(contentSha256(source).slice(0, 8));
    expect(asks).toHaveLength(0);
    expect(await readFile(outside, "utf8")).toBe(source);
  } finally {
    await f.cleanup();
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test("an edit approved after the file changed is not applied", async () => {
  const source = "one\ntwo\nthree";
  const f = await fixture(source);
  try {
    const { tool } = setup(f.root, {
      ask: async () => {
        await writeFile(f.path, "external\n");
        return true;
      },
    });
    const result = await tool.execute({
      path: "file.txt", sha8: contentSha256(source).slice(0, 8), edits: [{ from: 1, to: 1, replacement: "agent" }],
    });
    expect(result).toMatchObject({ ok: false, errorCode: "edit_precondition" });
    expect(result.output).toContain(`(now ${contentSha256("external\n").slice(0, 8)})`);
    expect(await readFile(f.path, "utf8")).toBe("external\n");
  } finally { await f.cleanup(); }
});

test("a directory junction to outside the workspace is approved at its real path", async () => {
  const root = await mkdtemp(join(tmpdir(), "jarvis junction edit "));
  const outsideDir = await mkdtemp(join(tmpdir(), "jarvis junction target "));
  const outside = join(outsideDir, "secret.txt");
  await writeFile(outside, "secret\n");
  try {
    await symlink(outsideDir, join(root, "link"), "junction");
    const { tool, asks } = setup(root);
    const result = await tool.execute({
      path: "link/secret.txt", sha8: contentSha256("secret\n").slice(0, 8), edits: [{ from: 1, to: 1, replacement: "edited" }],
    });
    expect(result.ok).toBe(true);
    expect(asks).toHaveLength(1);
    expect((asks[0] as { arguments: { path: string } }).arguments.path).toBe(realpathSync(outside));
    expect(await readFile(outside, "utf8")).toBe("edited\n");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});
