import { describe, test, expect, afterEach, spyOn } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, promises as fs, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createTwoFilesPatch } from "diff";
import { createToolRuntime, makeExecutionContext } from "./tool-runtime";
import type { ToolRuntime, ExecutionContext } from "./tool-runtime";
import { registerFilesystemBundle, registerSearchBundle, MAX_TOOL_FILE_BYTES, READ_FILE_MAX_LINE_CHARS, GREP_FILE_MAX_BYTES, readFileContext, readFilePageMetadata } from "./filesystem-bundle";
import { defaultConfig } from "./config";
import { hasFileBeenRead, markFileRead } from "./fs-read-cache";
import { fingerprintBytes, type ContentFingerprint } from "./orchestration/content-fingerprint";
import { compressToolOutput } from "./orchestration/tool-output-compression";
import { prepareToolResultForContext } from "./tool-result-truncation";
import { resolve } from "path";

// These tests run against a real workspace and use WORKSPACE-RELATIVE paths so
// that fs-scope's Windows->WSL translation is a passthrough — making them valid
// on both the Windows test host and the WSL production target.

const cleanups: string[] = [];

function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-fs-test-"));
  cleanups.push(dir);
  return dir;
}

function linkDirectory(target: string, link: string): void {
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

afterEach(() => {
  while (cleanups.length) {
    const dir = cleanups.pop()!;
    try { rmSyncRetry(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } catch {}
  }
});

function makeRuntime(): ToolRuntime {
  const rt = createToolRuntime();
  registerFilesystemBundle(rt);
  return rt;
}

function makePagedReadRuntime(): ToolRuntime {
  const rt = createToolRuntime();
  registerFilesystemBundle(rt, { pagedReadUnlock: true });
  return rt;
}

function makeOverwriteGuardRuntime(): ToolRuntime {
  const rt = createToolRuntime();
  registerFilesystemBundle(rt, { writeOverwriteGuard: true });
  return rt;
}

function makeCtx(workspace: string, surface: ExecutionContext["surface"] = "chat"): ExecutionContext {
  const cfg = defaultConfig();
  cfg.jarvis_path = workspace;
  cfg.tools.enabled = true;
  cfg.tools.sandbox_mode = "workspace";
  // Auto-approving hook: these tests exercise the tool HANDLERS, so they stand
  // in for a real interactive surface where the user approved the call. Without
  // a hook, approval-gated tools (write/edit/patch) are now correctly DENIED.
  return makeExecutionContext(surface, cfg, {
    workspace_path: workspace,
    requestApproval: async () => true,
  });
}

function makeCtxWithRoots(
  configWorkspace: string,
  invocationWorkspace: string,
  surface: ExecutionContext["surface"] = "chat",
): ExecutionContext {
  const cfg = defaultConfig();
  cfg.jarvis_path = configWorkspace;
  cfg.tools.enabled = true;
  cfg.tools.sandbox_mode = "workspace";
  return makeExecutionContext(surface, cfg, {
    workspace_path: invocationWorkspace,
    requestApproval: async () => true,
  });
}

function call(name: string, args: Record<string, unknown>) {
  return { id: `test-${name}`, name, arguments: args };
}

describe("FilesystemBundle registration", () => {
  test("registers all 8 filesystem tools", () => {
    const names = makeRuntime().listTools().map((t) => t.function.name);
    for (const n of ["read_file", "write_file", "edit_file", "multi_edit", "apply_patch", "glob", "grep", "list_directory"]) {
      expect(names).toContain(n);
    }
  });

  test("mutating tools are dangerous + approval-required; read tools are not", () => {
    const defs = Object.fromEntries(makeRuntime().listTools().map((d) => [d.function.name, d]));
    for (const n of ["write_file", "edit_file", "multi_edit"]) {
      expect(defs[n].dangerous).toBe(true);
      expect(defs[n].requires_approval).toBe(true);
    }
    for (const n of ["read_file", "glob", "grep", "list_directory"]) {
      expect(defs[n].dangerous).toBe(false);
      expect(defs[n].requires_approval).toBe(false);
    }
  });
});

describe("FilesystemBundle > read_file", () => {
  test("returns content with line numbers", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "hello.txt"), "line one\nline two\nline three\n");
    const result = await makeRuntime().execute(call("read_file", { path: "hello.txt" }), makeCtx(ws));
    expect(result.is_error).toBe(false);
    expect(result.output).toContain("line one");
    expect(result.output).toMatch(/2 \| line two/);
  });

  test.each([
    { name: "empty", source: "", rows: ["     1 | "] },
    { name: "single line", source: "alpha", rows: ["     1 | alpha"] },
    { name: "CRLF", source: "alpha\r\nbeta\r\n", rows: ["     1 | alpha\r", "     2 | beta\r", "     3 | "] },
    { name: "line over the character cap", source: "x".repeat(READ_FILE_MAX_LINE_CHARS) + "end", rows: [
      `     1 | ${"x".repeat(READ_FILE_MAX_LINE_CHARS)} …[+3 chars truncated on this line]`,
    ] },
  ])("reports the exact maker page for a $name file", async ({ source, rows }) => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "edge.txt"), source);
    const result = await makeRuntime().execute(call("read_file", { path: "edge.txt" }), makeCtx(ws));
    const sha8 = fingerprintBytes(source, "edge.txt").sha256!.slice(0, 8);
    const expected = [...rows, `[lines 1-${rows.length} of ${rows.length} · sha ${sha8} · next offset none]`].join("\n");
    expect(result.is_error).toBe(false);
    expect(result.output).toBe(expected);
    expect(readFileContext(result.output, 6_000)).toBe(expected);
  });

  test("offset and limit window the output", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "big.txt"), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"));
    const result = await makeRuntime().execute(call("read_file", { path: "big.txt", offset: 3, limit: 2 }), makeCtx(ws));
    expect(result.output).toContain("line 3");
    expect(result.output).toContain("line 4");
    expect(result.output).not.toContain("line 5");
  });

  test("consecutive pages of the recorded fixtures cover every line without a gap", async () => {
    const ws = makeTempWorkspace();
    const fixtures = [
      { path: "tetris-index.html", total: 82 },
      { path: "tetris-style.css", total: 294 },
    ];

    for (const fixture of fixtures) {
      const source = readFileSync(join(process.cwd(), "src", "harness", "fixtures", "outline", fixture.path), "utf-8");
      writeFileSync(join(ws, fixture.path), source);
      const expectedSha8 = fingerprintBytes(source, fixture.path).sha256.slice(0, 8);
      const ranges: Array<{ from: number; to: number }> = [];
      let offset: number | null = 1;

      for (let page = 0; offset !== null && page < 10; page++) {
        const result = await makeRuntime().execute(
          call("read_file", { path: fixture.path, offset, limit: 80 }),
          makeCtx(ws),
        );
        expect(result.is_error).toBe(false);
        const fitted = readFileContext(result.output, 6_000);
        const modelOutput = compressToolOutput(fitted, { toolName: "read_file", maxChars: 6_000 });
        expect(modelOutput.length).toBeLessThanOrEqual(6_000);
        expect(modelOutput).toBe(fitted);

        const machineLine = modelOutput.match(/^\[lines (\d+)-(\d+) of (\d+) · sha ([0-9a-f]{8}) · next offset (none|\d+)\]$/m);
        expect(machineLine, fixture.path).not.toBeNull();
        const from = Number(machineLine?.[1]);
        const to = Number(machineLine?.[2]);
        const total = Number(machineLine?.[3]);
        const nextOffset = machineLine?.[5] === "none" ? null : Number(machineLine?.[5]);
        expect(from).toBe(offset);
        expect(total).toBe(fixture.total);
        expect(machineLine?.[4]).toBe(expectedSha8);
        expect(nextOffset).toBe(to < total ? to + 1 : null);
        ranges.push({ from, to });
        offset = nextOffset;
      }

      const returnedLines = ranges.flatMap(({ from, to }) => Array.from({ length: to - from + 1 }, (_, index) => from + index));
      expect(returnedLines).toEqual(Array.from({ length: fixture.total }, (_, index) => index + 1));
    }
  });

  test("context truncation refits a read_file page before reporting its range", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "wide.txt"), Array.from({ length: 80 }, (_, index) => `line ${index + 1} ${"x".repeat(100)}`).join("\n"));
    const result = await makeRuntime().execute(call("read_file", { path: "wide.txt", limit: 80 }), makeCtx(ws));

    const prepared = prepareToolResultForContext(result.output, 1_000);
    const metadata = readFilePageMetadata(prepared.context);
    const returnedLines = [...prepared.context.matchAll(/^ *(\d+) \| /gm)].map((line) => Number(line[1]));
    expect(prepared.metadata.truncated).toBe(true);
    expect(prepared.context.length).toBeLessThanOrEqual(1_000);
    expect(prepared.context).toMatch(/\[showing lines 1-\d+ of 80 total — call read_file with offset=\d+ to continue\]/);
    expect(metadata).toBeDefined();
    expect(metadata?.from).toBe(1);
    expect(metadata?.to).toBe(returnedLines.at(-1));
    expect(metadata?.nextOffset).toBe(metadata!.to + 1);
    expect(returnedLines).toEqual(Array.from({ length: returnedLines.length }, (_, index) => index + 1));
  });

  test("read_file on a missing path returns is_error with a guidance message", async () => {
    // Deliberate inversion for the 2026-07-05 P0a batch: filesystem failures
    // must be typed errors, not successful tool results containing error prose.
    const ws = makeTempWorkspace();
    const result = await makeRuntime().execute(call("read_file", { path: "nope.txt" }), makeCtx(ws));
    expect(result.is_error).toBe(true);
    expect(result.error).toContain("File not found");
    expect(result.error).toContain("glob");
  });

  test("read_file on a directory returns is_error with an actionable list_directory hint", async () => {
    const ws = makeTempWorkspace();
    mkdirSync(join(ws, "subdir"));
    const result = await makeRuntime().execute(call("read_file", { path: "subdir" }), makeCtx(ws));
    expect(result.is_error).toBe(true);
    expect(result.error).toContain("is a directory");
    expect(result.error).toContain("list_directory");
  });

  test("read_file honors execution-context workspace_path when config.jarvis_path points elsewhere", async () => {
    const configWorkspace = makeTempWorkspace();
    const invocationWorkspace = makeTempWorkspace();
    mkdirSync(join(invocationWorkspace, "src"));
    writeFileSync(join(invocationWorkspace, "src", "target.ts"), "export const target = 1;\n");
    const result = await makeRuntime().execute(
      call("read_file", { path: "src/target.ts" }),
      makeCtxWithRoots(configWorkspace, invocationWorkspace),
    );
    expect(result.is_error).toBe(false);
    expect(result.output).toContain("export const target = 1;");
    expect(result.output).not.toContain("File not found");
  });

  test("read_file rejects an outside directory link without exposing its content", async () => {
    const workspace = makeTempWorkspace();
    const outside = makeTempWorkspace();
    writeFileSync(join(outside, "secret.txt"), "outside secret");
    linkDirectory(outside, join(workspace, "escape"));

    const result = await makeRuntime().execute(
      call("read_file", { path: "escape/secret.txt" }),
      makeCtx(workspace),
    );

    expect(result.is_error).toBe(true);
    expect(result.error).toContain("outside the workspace");
    expect(result.output ?? "").not.toContain("outside secret");
  });

  test("read_file accepts an explicitly granted outside directory link", async () => {
    const workspace = makeTempWorkspace();
    const outside = makeTempWorkspace();
    writeFileSync(join(outside, "granted.txt"), "granted content");
    linkDirectory(outside, join(workspace, "escape"));
    const ctx = makeCtx(workspace);
    ctx.session_grants = [outside];

    const result = await makeRuntime().execute(call("read_file", { path: "escape/granted.txt" }), ctx);

    expect(result.is_error).toBe(false);
    expect(result.output).toContain("granted content");
  });

  test("read_file resolves relative paths through execution-context session grants", async () => {
    const workspace = makeTempWorkspace();
    const granted = makeTempWorkspace();
    mkdirSync(join(granted, "src"));
    writeFileSync(join(granted, "src", "granted.ts"), "export const granted = true;\n");
    const ctx = makeCtx(workspace);
    ctx.session_grants = [granted];

    const result = await makeRuntime().execute(call("read_file", { path: "src/granted.ts" }), ctx);
    expect(result.is_error).toBe(false);
    expect(result.output).toContain("granted = true");
  });
});

describe("FilesystemBundle > write_file", () => {
  test("the overwrite guard refuses replacing an existing file without explicit overwrite", async () => {
    const ws = makeTempWorkspace();
    const file = join(ws, "existing.txt");
    writeFileSync(file, "before\n");

    const result = await makeOverwriteGuardRuntime().execute(
      call("write_file", { path: "existing.txt", content: "after\n" }),
      makeCtx(ws),
    );

    expect(result.is_error).toBe(true);
    expect(result.error).toBe("File exists: existing.txt. Use edit_lines for changes; pass overwrite: true only to replace the whole file.");
    expect(readFileSync(file, "utf-8")).toBe("before\n");
  });

  test("overwrite true replaces an existing file and returns its sha8", async () => {
    const ws = makeTempWorkspace();
    const file = join(ws, "existing.txt");
    writeFileSync(file, "before\n");

    const result = await makeOverwriteGuardRuntime().execute(
      call("write_file", { path: "existing.txt", content: "after\n", overwrite: true }),
      makeCtx(ws),
    );

    expect(result.is_error).toBe(false);
    expect(readFileSync(file, "utf-8")).toBe("after\n");
    expect(result.output).toEndWith(` · sha8 ${fingerprintBytes("after\n").sha256.slice(0, 8)}`);
  });

  test("the overwrite guard allows creating a new file", async () => {
    const ws = makeTempWorkspace();

    const result = await makeOverwriteGuardRuntime().execute(
      call("write_file", { path: "new.txt", content: "created\n" }),
      makeCtx(ws),
    );

    expect(result.is_error).toBe(false);
    expect(readFileSync(join(ws, "new.txt"), "utf-8")).toBe("created\n");
  });

  test("writes content and creates parent directories", async () => {
    const ws = makeTempWorkspace();
    const result = await makeRuntime().execute(
      call("write_file", { path: "nested/dir/new.txt", content: "a\nb\nc" }),
      makeCtx(ws),
    );
    expect(result.is_error).toBe(false);
    expect(existsSync(join(ws, "nested", "dir", "new.txt"))).toBe(true);
    expect(readFileSync(join(ws, "nested", "dir", "new.txt"), "utf-8")).toBe("a\nb\nc");
  });

  test("write_file honors execution-context workspace_path when config.jarvis_path points elsewhere", async () => {
    const configWorkspace = makeTempWorkspace();
    const invocationWorkspace = makeTempWorkspace();
    const result = await makeRuntime().execute(
      call("write_file", { path: "outside-root-proof.txt", content: "workspace affinity works\n" }),
      makeCtxWithRoots(configWorkspace, invocationWorkspace),
    );

    expect(result.is_error).toBe(false);
    expect(readFileSync(join(invocationWorkspace, "outside-root-proof.txt"), "utf-8"))
      .toBe("workspace affinity works\n");
    expect(existsSync(join(configWorkspace, "outside-root-proof.txt"))).toBe(false);
  });

  test("write_file selects a granted root when only its candidate parent exists", async () => {
    const workspace = makeTempWorkspace();
    const granted = makeTempWorkspace();
    mkdirSync(join(granted, "generated"));
    const ctx = makeCtx(workspace);
    ctx.session_grants = [granted];

    const result = await makeRuntime().execute(
      call("write_file", { path: "generated/new.txt", content: "granted write\n" }),
      ctx,
    );
    expect(result.is_error).toBe(false);
    expect(readFileSync(join(granted, "generated", "new.txt"), "utf-8")).toBe("granted write\n");
    expect(existsSync(join(workspace, "generated", "new.txt"))).toBe(false);
  });

  test("write_file rejects an outside directory link without changing the target", async () => {
    const workspace = makeTempWorkspace();
    const outside = makeTempWorkspace();
    const target = join(outside, "existing.txt");
    writeFileSync(target, "before");
    linkDirectory(outside, join(workspace, "escape"));

    const result = await makeRuntime().execute(
      call("write_file", { path: "escape/existing.txt", content: "after" }),
      makeCtx(workspace),
    );

    expect(result.is_error).toBe(true);
    expect(result.error).toContain("outside the workspace");
    expect(readFileSync(target, "utf-8")).toBe("before");
  });

  test("write_file rejects a new target reached through an outside directory link", async () => {
    const workspace = makeTempWorkspace();
    const outside = makeTempWorkspace();
    linkDirectory(outside, join(workspace, "escape"));

    const result = await makeRuntime().execute(
      call("write_file", { path: "escape/new.txt", content: "after" }),
      makeCtx(workspace),
    );

    expect(result.is_error).toBe(true);
    expect(result.error).toContain("outside the workspace");
    expect(existsSync(join(outside, "new.txt"))).toBe(false);
  });

  test("write_file returns is_error and preserves the file when content is identical", async () => {
    const ws = makeTempWorkspace();
    const path = join(ws, "same.txt");
    writeFileSync(path, "unchanged\n");
    const result = await makeRuntime().execute(
      call("write_file", { path: "same.txt", content: "unchanged\n" }),
      makeCtx(ws),
    );

    expect(result.is_error).toBe(true);
    expect(result.error).toContain("wrote identical content");
    expect(readFileSync(path, "utf-8")).toBe("unchanged\n");
  });
});

describe("FilesystemBundle > edit_file (read-before-edit guard)", () => {
  test("refuses to edit a file that has not been read", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "f.txt"), "hello world");
    const result = await makeRuntime().execute(
      call("edit_file", { path: "f.txt", old_string: "hello", new_string: "hi" }),
      makeCtx(ws),
    );
    expect(result.is_error).toBe(true);
    expect(result.error).toContain("has not been read yet");
  });

  test("returns is_error when old_string is missing or ambiguous", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "missing.txt"), "alpha beta");
    writeFileSync(join(ws, "ambiguous.txt"), "hello hello");
    const rt = makeRuntime();
    const ctx = makeCtx(ws);
    await rt.execute(call("read_file", { path: "missing.txt" }), ctx);
    await rt.execute(call("read_file", { path: "ambiguous.txt" }), ctx);

    const missing = await rt.execute(
      call("edit_file", { path: "missing.txt", old_string: "gamma", new_string: "delta" }),
      ctx,
    );
    expect(missing.is_error).toBe(true);
    expect(missing.error).toContain("old_string not found");

    const ambiguous = await rt.execute(
      call("edit_file", { path: "ambiguous.txt", old_string: "hello", new_string: "hi" }),
      ctx,
    );
    expect(ambiguous.is_error).toBe(true);
    expect(ambiguous.error?.toLowerCase()).toMatch(/appears (2 times|multiple times)/);
  });

  test("multi_edit on a missing file returns is_error", async () => {
    const ws = makeTempWorkspace();
    markFileRead(join(ws, "missing.txt"));
    const result = await makeRuntime().execute(
      call("multi_edit", { path: "missing.txt", edits: [{ old_string: "a", new_string: "b" }] }),
      makeCtx(ws),
    );
    expect(result.is_error).toBe(true);
    expect(result.error).toContain("File not found");
  });

  test("edits after the file has been read in the same runtime/process", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "f.txt"), "hello world");
    const rt = makeRuntime();
    const ctx = makeCtx(ws);
    await rt.execute(call("read_file", { path: "f.txt" }), ctx);
    const result = await rt.execute(
      call("edit_file", { path: "f.txt", old_string: "hello", new_string: "hi" }),
      ctx,
    );
    expect(result.is_error).toBe(false);
    expect(readFileSync(join(ws, "f.txt"), "utf-8")).toBe("hi world");
  });

  test("edit_file does not follow a link retargeted after a successful read", async () => {
    const workspace = makeTempWorkspace();
    const inside = makeTempWorkspace();
    const outside = makeTempWorkspace();
    writeFileSync(join(inside, "file.txt"), "inside");
    writeFileSync(join(outside, "file.txt"), "outside");
    const link = join(workspace, "link");
    linkDirectory(inside, link);
    const rt = makeRuntime();
    const ctx = makeCtx(workspace);
    await rt.execute(call("read_file", { path: "link/file.txt" }), ctx);

    unlinkSync(link);
    linkDirectory(outside, link);
    const result = await rt.execute(
      call("edit_file", { path: "link/file.txt", old_string: "inside", new_string: "changed" }),
      ctx,
    );

    expect(result.is_error).toBe(true);
    expect(result.error).toContain("outside the workspace");
    expect(readFileSync(join(outside, "file.txt"), "utf-8")).toBe("outside");
    expect(readFileSync(join(inside, "file.txt"), "utf-8")).toBe("inside");
  });

  test("edit_file returns is_error for a no-op replacement", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "noop.txt"), "hello world");
    const rt = makeRuntime();
    const ctx = makeCtx(ws);
    await rt.execute(call("read_file", { path: "noop.txt" }), ctx);
    const result = await rt.execute(
      call("edit_file", { path: "noop.txt", old_string: "hello", new_string: "hello" }),
      ctx,
    );

    expect(result.is_error).toBe(true);
    expect(result.error).toContain("edit is a no-op");
    expect(readFileSync(join(ws, "noop.txt"), "utf-8")).toBe("hello world");
  });

  test("multi_edit returns is_error when every requested edit is skipped", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "multi-noop.txt"), "alpha\nbeta\n");
    const rt = makeRuntime();
    const ctx = makeCtx(ws);
    await rt.execute(call("read_file", { path: "multi-noop.txt" }), ctx);
    const result = await rt.execute(
      call("multi_edit", {
        path: "multi-noop.txt",
        edits: [{ old_string: "missing", new_string: "still missing" }],
      }),
      ctx,
    );

    expect(result.is_error).toBe(true);
    expect(result.error).toContain("no applicable edits");
    expect(readFileSync(join(ws, "multi-noop.txt"), "utf-8")).toBe("alpha\nbeta\n");
  });

  // ── 2026-07-18: line-number-gutter tolerance ──
  // read_file returns "    42 | code" but edits must match the RAW file; weak
  // models paste the gutter verbatim and previously fell into a
  // read→edit-fail→re-read death spiral.
  test("edit_file tolerates old/new strings pasted with the read_file gutter", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "g.txt"), "function a() {\n  return 1;\n}\n");
    const rt = makeRuntime();
    const ctx = makeCtx(ws);
    await rt.execute(call("read_file", { path: "g.txt" }), ctx);
    const result = await rt.execute(
      call("edit_file", {
        path: "g.txt",
        old_string: "     2 |   return 1;",
        new_string: "     2 |   return 2;",
      }),
      ctx,
    );
    expect(result.is_error).toBe(false);
    // The gutter must be stripped from BOTH sides — never written into the file.
    expect(readFileSync(join(ws, "g.txt"), "utf-8")).toBe("function a() {\n  return 2;\n}\n");
  });

  // Phase A2: whitespace-tolerant exact-text contract (tier-2B failure mode)
  test("edit_file lands when old_string has trailing whitespace the file lacks", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "t.py"), "def f():\n    return now > expires\n");
    const rt = makeRuntime();
    const ctx = makeCtx(ws);
    await rt.execute(call("read_file", { path: "t.py" }), ctx);
    const result = await rt.execute(
      call("edit_file", {
        path: "t.py",
        old_string: "    return now > expires   ",
        new_string: "    return now < expires",
      }),
      ctx,
    );
    expect(result.is_error).toBe(false);
    expect(readFileSync(join(ws, "t.py"), "utf-8")).toBe("def f():\n    return now < expires\n");
  });

  test("multi_edit tolerates the gutter the same way", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "h.txt"), "alpha\nbeta\n");
    const rt = makeRuntime();
    const ctx = makeCtx(ws);
    await rt.execute(call("read_file", { path: "h.txt" }), ctx);
    const result = await rt.execute(
      call("multi_edit", {
        path: "h.txt",
        edits: [{ old_string: "     1 | alpha", new_string: "     1 | ALPHA" }],
      }),
      ctx,
    );
    expect(result.is_error).toBe(false);
    expect(readFileSync(join(ws, "h.txt"), "utf-8")).toBe("ALPHA\nbeta\n");
  });
});

describe("FilesystemBundle > grep on a single file (2026-07-18)", () => {
  // Live incident: the write-repair rewriter located its edit target with
  // grep(path=<file>) and got "Directory not found", derailing the repair.
  test("grep accepts a FILE path and searches just that file", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "proc.cpp"), "void prepareToPlay() {\n  reset();\n}\nvoid other() {}\n");
    const result = await makeRuntime().execute(
      call("grep", { pattern: "prepareToPlay", path: "proc.cpp", output_mode: "content" }),
      makeCtx(ws),
    );
    expect(result.is_error).toBe(false);
    expect(result.output).toContain("prepareToPlay");
    expect(result.output).toContain("1:");
  });

  test("grep on a missing path still errors with glob guidance", async () => {
    const ws = makeTempWorkspace();
    const result = await makeRuntime().execute(
      call("grep", { pattern: "x", path: "nope-dir" }),
      makeCtx(ws),
    );
    expect(result.is_error).toBe(true);
    expect(result.error).toContain("glob");
  });
});

describe("FilesystemBundle > grep on a single file stops at the byte cap (DD-130)", () => {
  // A multi-hundred-megabyte bundle must never be loaded whole by one grep.
  // The cap is GREP_FILE_MAX_BYTES (1 MB); build a file just past it and put
  // the needle strictly beyond the cap so only an over-cap read could see it.
  function writeFilePastCap(ws: string): void {
    const fillerLine = `${"x".repeat(1024)}\n`; // 1025 bytes
    const filler = fillerLine.repeat(Math.ceil(GREP_FILE_MAX_BYTES / fillerLine.length) + 1);
    writeFileSync(join(ws, "bundle.bin"), `${filler}NEEDLE_AFTER_CAP\n`);
  }

  test("a match beyond the cap is not found and the result says truncated", async () => {
    const ws = makeTempWorkspace();
    writeFilePastCap(ws);
    expect(readFileSync(join(ws, "bundle.bin"), "utf-8")).toContain("NEEDLE_AFTER_CAP");

    const result = await makeRuntime().execute(
      call("grep", { pattern: "NEEDLE_AFTER_CAP", path: "bundle.bin", output_mode: "content" }),
      makeCtx(ws),
    );
    expect(result.is_error).toBe(false);
    expect(result.output).not.toContain("No matches found");
    expect(result.output).toContain("truncated");
    expect(result.output).toContain(String(GREP_FILE_MAX_BYTES));
  });

  test("files_with_matches beyond the cap is not reported as a plain miss", async () => {
    const ws = makeTempWorkspace();
    writeFilePastCap(ws);

    const result = await makeRuntime().execute(
      call("grep", { pattern: "NEEDLE_AFTER_CAP", path: "bundle.bin" }),
      makeCtx(ws),
    );
    expect(result.is_error).toBe(false);
    expect(result.output).toContain("truncated");
    expect(result.output).not.toBe("No matches found");
  });

  test("a match inside the cap is still reported, with the truncation noted", async () => {
    const ws = makeTempWorkspace();
    writeFilePastCap(ws);
    const result = await makeRuntime().execute(
      call("grep", { pattern: "x{100}", path: "bundle.bin", output_mode: "content", head_limit: 2 }),
      makeCtx(ws),
    );
    expect(result.is_error).toBe(false);
    expect(result.output).toContain("1:");
    expect(result.output).toContain("truncated");
  });

  test("a small file that genuinely has no match still says so, without a truncation note", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "small.txt"), "alpha\nbeta\n");
    const result = await makeRuntime().execute(
      call("grep", { pattern: "gamma", path: "small.txt", output_mode: "content" }),
      makeCtx(ws),
    );
    expect(result.is_error).toBe(false);
    expect(result.output).toBe("No matches found");
  });
});

describe("FilesystemBundle > read_file continuation note (2026-07-18)", () => {
  test("a cut-off read names the window and the exact continuation call", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "big.txt"), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"));
    const result = await makeRuntime().execute(
      call("read_file", { path: "big.txt", limit: 4 }),
      makeCtx(ws),
    );
    expect(result.is_error).toBe(false);
    expect(result.output).toContain("showing lines 1-4 of 10 total");
    expect(result.output).toContain("offset=5");
  });

  test("a complete read carries no continuation note", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "small.txt"), "one\ntwo\n");
    const result = await makeRuntime().execute(
      call("read_file", { path: "small.txt" }),
      makeCtx(ws),
    );
    expect(result.output).not.toContain("showing lines");
  });

  test("W4.1: partial window read does not markFileRead; complete read does", async () => {
    const ws = makeTempWorkspace();
    const text = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
    writeFileSync(join(ws, "big.txt"), text);
    const resolved = resolve(ws, "big.txt");
    const rt = makeRuntime();
    const ctx = makeCtx(ws);
    const fingerprints: ContentFingerprint[] = [];
    const wholeFileReads: ContentFingerprint[] = [];
    ctx.onFileFingerprint = (file) => { fingerprints.push(file); };
    ctx.onWholeFileRead = (file) => { wholeFileReads.push(file); };
    const hash = fingerprintBytes(text, resolved).sha256;

    const partial = await rt.execute(call("read_file", { path: "big.txt", limit: 4 }), ctx);
    expect(partial.is_error).toBe(false);
    expect(partial.output).toContain("showing lines");
    expect(hasFileBeenRead(resolved)).toBe(false);
    expect(fingerprints.map(({ sha256 }) => sha256)).toEqual([hash]);
    expect(wholeFileReads).toEqual([]);

    // Edit must remain blocked after a truncated page.
    const blocked = await rt.execute(
      call("edit_file", { path: "big.txt", old_string: "line 1", new_string: "LINE 1" }),
      ctx,
    );
    expect(blocked.is_error).toBe(true);
    expect(blocked.error).toContain("has not been read yet");

    const full = await rt.execute(call("read_file", { path: "big.txt" }), ctx);
    expect(full.is_error).toBe(false);
    expect(full.output).not.toContain("showing lines");
    expect(hasFileBeenRead(resolved)).toBe(true);
    expect(fingerprints.map(({ sha256 }) => sha256)).toEqual([hash, hash]);
    expect(wholeFileReads.map(({ sha256 }) => sha256)).toEqual([hash]);
  });
});

describe("FilesystemBundle > paged reads unlock edits (C2)", () => {
  const PAGED_SOURCE = Array.from({ length: 300 }, (_, index) => `line ${index + 1}`).join("\n");
  const PAGED_PAGES = [[1, 120], [121, 120], [241, 120]] as const;

  async function readPages(rt: ToolRuntime, ctx: ExecutionContext, pages: ReadonlyArray<readonly [number, number]>) {
    for (const [offset, limit] of pages) {
      const result = await rt.execute(call("read_file", { path: "paged.txt", offset, limit }), ctx);
      expect(result.is_error).toBe(false);
      const metadata = readFilePageMetadata(result.output)!;
      expect(metadata.from).toBe(offset);
      expect(metadata.to).toBe(Math.min(offset + limit - 1, 300));
    }
  }

  test("pages covering every line unlock edit_file when pagedReadUnlock is on", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "paged.txt"), PAGED_SOURCE);
    const rt = makePagedReadRuntime();
    const ctx = makeCtx(ws);
    const resolved = resolve(ws, "paged.txt");

    await readPages(rt, ctx, PAGED_PAGES.slice(0, 2));
    expect(hasFileBeenRead(resolved)).toBe(false);

    await readPages(rt, ctx, PAGED_PAGES.slice(2));
    expect(hasFileBeenRead(resolved)).toBe(true);
    const edit = await rt.execute(
      call("edit_file", { path: "paged.txt", old_string: "line 241", new_string: "LINE 241" }),
      ctx,
    );
    expect(edit.is_error).toBe(false);
    expect(readFileSync(join(ws, "paged.txt"), "utf-8")).toContain("LINE 241");
  });

  test("the same pages without pagedReadUnlock keep today's refusal", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "paged.txt"), PAGED_SOURCE);
    const rt = makeRuntime();
    const ctx = makeCtx(ws);

    await readPages(rt, ctx, PAGED_PAGES);
    expect(hasFileBeenRead(resolve(ws, "paged.txt"))).toBe(false);
    const edit = await rt.execute(
      call("edit_file", { path: "paged.txt", old_string: "line 241", new_string: "LINE 241" }),
      ctx,
    );
    expect(edit.is_error).toBe(true);
    expect(edit.error).toBe(`Error: File "paged.txt" has not been read yet in this conversation. Call read_file on "paged.txt" first, then retry your edit with the exact content you see.`);
    expect(readFileSync(join(ws, "paged.txt"), "utf-8")).toContain("line 241");
  });

  test("pages read before a change on disk never count at the new hash", async () => {
    const ws = makeTempWorkspace();
    const file = join(ws, "paged.txt");
    writeFileSync(file, PAGED_SOURCE);
    const rt = makePagedReadRuntime();
    const ctx = makeCtx(ws);
    const resolved = resolve(ws, "paged.txt");

    await readPages(rt, ctx, PAGED_PAGES.slice(0, 2));
    writeFileSync(file, PAGED_SOURCE.replace("line 200", "LINE 200"));
    await readPages(rt, ctx, PAGED_PAGES.slice(2));
    expect(hasFileBeenRead(resolved)).toBe(false);
    const blocked = await rt.execute(
      call("edit_file", { path: "paged.txt", old_string: "line 241", new_string: "LINE 241" }),
      ctx,
    );
    expect(blocked.is_error).toBe(true);
    expect(blocked.error).toContain("has not been read yet");

    await readPages(rt, ctx, PAGED_PAGES.slice(0, 2));
    expect(hasFileBeenRead(resolved)).toBe(true);
    const edit = await rt.execute(
      call("edit_file", { path: "paged.txt", old_string: "line 241", new_string: "LINE 241" }),
      ctx,
    );
    expect(edit.is_error).toBe(false);
  });

  test("write_file through the bundle unlocks edit_file without a read", async () => {
    const ws = makeTempWorkspace();
    const rt = makePagedReadRuntime();
    const ctx = makeCtx(ws);

    const write = await rt.execute(
      call("write_file", { path: "written.txt", content: "alpha\nbeta\ngamma" }),
      ctx,
    );
    expect(write.is_error).toBe(false);
    const edit = await rt.execute(
      call("edit_file", { path: "written.txt", old_string: "beta", new_string: "BETA" }),
      ctx,
    );
    expect(edit.is_error).toBe(false);
    expect(readFileSync(join(ws, "written.txt"), "utf-8")).toBe("alpha\nBETA\ngamma");
  });
});

describe("FilesystemBundle > read_file byte cap (DD-112)", () => {
  // A large synthetic file: 40k lines of ~83 bytes (~3.3 MB), well past the cap.
  function writeHugeFile(ws: string, name = "huge.log"): { totalBytes: number } {
    const body = Array.from(
      { length: 40_000 },
      (_, i) => `line ${String(i + 1).padStart(6, "0")} ${"y".repeat(70)}`,
    ).join("\n");
    writeFileSync(join(ws, name), body);
    return { totalBytes: Buffer.byteLength(body, "utf-8") };
  }

  function lastShownLine(output: string): number {
    const gutters = [...output.matchAll(/^ *(\d+) \|/gm)];
    return Number(gutters[gutters.length - 1]?.[1] ?? "0");
  }

  test("rescans racy timestamps and gives whole-file proof the fresh hash", async () => {
    const ws = makeTempWorkspace();
    const path = join(ws, "racy.txt");
    const mtime = new Date("2026-12-06T12:00:00Z");
    const clock = spyOn(Date, "now").mockReturnValue(mtime.getTime() + 500);
    try {
      const ctx = makeCtx(ws);
      const fingerprints: ContentFingerprint[] = [];
      const wholeFileReads: ContentFingerprint[] = [];
      ctx.onFileFingerprint = (file) => { fingerprints.push(file); };
      ctx.onWholeFileRead = (file) => { wholeFileReads.push(file); };
      const runtime = makeRuntime();
      for (const [index, content] of ["first", "other", "third"].entries()) {
        writeFileSync(path, content);
        utimesSync(path, mtime, mtime);
        expect(statSync(path)).toMatchObject({ mtimeMs: mtime.getTime(), size: 5 });
        // Once the timestamp ages out, a previously cached racy scan would appear safe.
        if (index === 2) clock.mockReturnValue(mtime.getTime() + 2_500);

        const result = await runtime.execute(call("read_file", { path: "racy.txt" }), ctx);
        const sha256 = fingerprintBytes(content, path).sha256!;
        expect(result.is_error).toBe(false);
        expect(result.output).toContain(`     1 | ${content}`);
        expect(readFilePageMetadata(result.output)?.sha8).toBe(sha256.slice(0, 8));
        expect(fingerprints[index]?.sha256).toBe(sha256);
        expect(wholeFileReads[index]?.sha256).toBe(sha256);
      }
    } finally {
      clock.mockRestore();
    }
  });

  test("reuses the full-file scan until either mtime or size changes", async () => {
    const ws = makeTempWorkspace();
    const file = join(ws, "cache.log");
    const source = "first\nsecond\n" + "a".repeat(MAX_TOOL_FILE_BYTES);
    const originalTime = new Date("2026-12-06T12:00:00Z");
    const updatedTime = new Date("2026-12-06T12:01:00Z");
    writeFileSync(file, source);
    utimesSync(file, originalTime, originalTime);
    const open = fs.open.bind(fs);
    let tailReads = 0;
    const openSpy = spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      const read = handle.read.bind(handle);
      handle.read = ((...readArgs: unknown[]) => {
        const position = readArgs[3];
        if (typeof position === "number" && position >= MAX_TOOL_FILE_BYTES) tailReads++;
        return Reflect.apply(read, handle, readArgs);
      }) as typeof handle.read;
      return handle;
    });
    const clock = spyOn(Date, "now").mockReturnValue(updatedTime.getTime() + 2_500);
    try {
      const runtime = makeRuntime();
      const ctx = makeCtx(ws);
      const readPage = async (offset: number) => {
        const result = await runtime.execute(call("read_file", { path: "cache.log", offset, limit: 1 }), ctx);
        expect(result.is_error).toBe(false);
        return readFilePageMetadata(result.output);
      };
      const hash = (text: string) => fingerprintBytes(text, file).sha256!.slice(0, 8);
      expect(await readPage(1)).toMatchObject({ from: 1, total: 3, sha8: hash(source) });
      expect(tailReads).toBe(1);
      expect(await readPage(2)).toMatchObject({ from: 2, total: 3, sha8: hash(source) });
      expect(tailReads).toBe(1);

      const changed = source.slice(0, -1) + "b";
      writeFileSync(file, changed);
      utimesSync(file, updatedTime, updatedTime);
      expect(await readPage(1)).toMatchObject({ total: 3, sha8: hash(changed) });
      expect(tailReads).toBe(2);

      const previousMtime = statSync(file).mtimeMs;
      writeFileSync(file, changed + "\nlast");
      utimesSync(file, updatedTime, updatedTime);
      expect(statSync(file).mtimeMs).toBe(previousMtime);
      expect(await readPage(1)).toMatchObject({ total: 4, sha8: hash(changed + "\nlast") });
      expect(tailReads).toBe(3);
    } finally {
      clock.mockRestore();
      openSpy.mockRestore();
    }
  });

  test("identifies the terminal byte-capped page and preserves continuation before it", async () => {
    const ws = makeTempWorkspace();
    writeHugeFile(ws);
    const runtime = makeRuntime();
    const ctx = makeCtx(ws);
    const full = await runtime.execute(call("read_file", { path: "huge.log", limit: 100_000 }), ctx);
    const last = lastShownLine(full.output);
    const terminal = await runtime.execute(call("read_file", { path: "huge.log", offset: last }), ctx);
    const footer = `[lines ${last}-${last} of 40000 · sha ${fingerprintBytes(readFileSync(join(ws, "huge.log")), "huge.log").sha256!.slice(0, 8)} · next offset none (byte cap: ${last} of 40000 lines readable)]`;
    expect(terminal.output.endsWith(footer)).toBe(true);
    expect(readFileContext(terminal.output, 6_000).endsWith(footer)).toBe(true);
    expect(readFilePageMetadata(terminal.output)).toMatchObject({ from: last, to: last, nextOffset: null });

    const earlier = prepareToolResultForContext(full.output, 1_000).context;
    const end = lastShownLine(earlier);
    expect(end).toBeGreaterThan(0);
    expect(end).toBeLessThan(last);
    expect(earlier).toEndWith(` · next offset ${end + 1}]`);
  });

  test("a byte-capped read fingerprints the unreturned tail without unlocking edits", async () => {
    const ws = makeTempWorkspace();
    const file = join(ws, "huge.log");
    writeHugeFile(ws);
    const ctx = makeCtx(ws);
    const fingerprints: ContentFingerprint[] = [];
    ctx.onFileFingerprint = (value) => { fingerprints.push(value); };
    const result = await makeRuntime().execute(call("read_file", { path: "huge.log", limit: 100_000 }), ctx);

    expect(result.is_error).toBe(false);
    expect(result.output).toContain("[read_file truncated:");
    expect(result.output).not.toContain("line 040000");
    const expected = fingerprintBytes(readFileSync(file), file);
    expect(fingerprints.map(({ bytes, sha256 }) => ({ bytes, sha256 }))).toEqual([
      { bytes: expected.bytes, sha256: expected.sha256 },
    ]);
    expect(hasFileBeenRead(file)).toBe(false);
  });

  test("a file larger than the byte cap returns a bounded prefix with an explicit truncation note", async () => {
    const ws = makeTempWorkspace();
    const { totalBytes } = writeHugeFile(ws);
    expect(totalBytes).toBeGreaterThan(MAX_TOOL_FILE_BYTES * 2);

    // limit high enough that the BYTE cap is the binding constraint.
    const result = await makeRuntime().execute(
      call("read_file", { path: "huge.log", limit: 100_000 }),
      makeCtx(ws),
    );

    expect(result.is_error).toBe(false);
    // The note states the cap, how much was read, and how much exists.
    expect(result.output).toContain("[read_file truncated:");
    expect(result.output).toContain(`this is a ${MAX_TOOL_FILE_BYTES}-byte prefix of ${totalBytes} bytes`);
    // Content beyond the prefix is absent, and the whole result stays bounded.
    expect(result.output).not.toContain("line 040000");
    expect(Buffer.byteLength(result.output, "utf-8")).toBeLessThan(MAX_TOOL_FILE_BYTES * 1.2);

    // The note must state exactly how much of the file is missing. A byte
    // prefix always restarts at byte 0, so it must NOT promise a continuation
    // offset that could never reach the rest.
    expect(result.output).toContain(
      `the remaining ${totalBytes - MAX_TOOL_FILE_BYTES} bytes are beyond the read_file byte cap`,
    );
    expect(result.output).not.toContain("to continue");

    // A deeper offset says it is past the readable prefix instead of printing
    // an empty page that looks like a missing region of the file.
    const past = await makeRuntime().execute(
      call("read_file", { path: "huge.log", offset: lastShownLine(result.output) + 1 }),
      makeCtx(ws),
    );
    expect(past.is_error).toBe(false);
    expect(past.output).toContain("is past the readable prefix");
    // Nothing is rendered as content, so the page cannot be mistaken for a
    // real (empty) region of the file.
    expect(past.output).not.toMatch(/^ *\d+ \|/m);
  });

  test("a single enormous line is capped per line and says how much was dropped", async () => {
    const ws = makeTempWorkspace();
    const dropped = 5_000;
    writeFileSync(join(ws, "oneline.txt"), "z".repeat(READ_FILE_MAX_LINE_CHARS + dropped) + "\n");

    const result = await makeRuntime().execute(call("read_file", { path: "oneline.txt" }), makeCtx(ws));

    expect(result.is_error).toBe(false);
    const firstLine = result.output.split("\n")[0];
    expect(firstLine.startsWith(`     1 | ${"z".repeat(READ_FILE_MAX_LINE_CHARS)} `)).toBe(true);
    expect(firstLine).toContain(`[+${dropped} chars truncated on this line]`);
    expect(firstLine.includes("z".repeat(READ_FILE_MAX_LINE_CHARS + 1))).toBe(false);
    // No run of uncapped characters survives, and the file is under the byte cap.
    expect(result.output).not.toContain("z".repeat(READ_FILE_MAX_LINE_CHARS + 1));
    expect(result.output).not.toContain("[read_file truncated:");
  });

  test("a first line longer than the byte cap reports both the byte cap and the line cap", async () => {
    const ws = makeTempWorkspace();
    const totalBytes = MAX_TOOL_FILE_BYTES + 250_000;
    writeFileSync(join(ws, "minified.js"), "a".repeat(totalBytes));

    const result = await makeRuntime().execute(call("read_file", { path: "minified.js" }), makeCtx(ws));

    expect(result.is_error).toBe(false);
    expect(result.output).toContain("[read_file truncated:");
    expect(result.output).toContain(`first line alone exceeds the ${MAX_TOOL_FILE_BYTES}-byte read cap`);
    expect(result.output).toContain(`[+${MAX_TOOL_FILE_BYTES - READ_FILE_MAX_LINE_CHARS} chars truncated on this line]`);
    // Bounded by the per-line cap, not by the 1.25 MB file.
    expect(Buffer.byteLength(result.output, "utf-8")).toBeLessThan(10_000);
  });

  test("a small file includes its exact line range and raw content hash", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "small.txt"), "alpha\nbeta\n");

    const result = await makeRuntime().execute(call("read_file", { path: "small.txt" }), makeCtx(ws));

    expect(result.is_error).toBe(false);
    expect(result.output).toBe(
      `     1 | alpha\n     2 | beta\n     3 | \n[lines 1-3 of 3 · sha ${fingerprintBytes("alpha\nbeta\n", "small.txt").sha256.slice(0, 8)} · next offset none]`,
    );
  });

  test("DD-112: a byte-capped read does not unlock edit_file", async () => {
    const ws = makeTempWorkspace();
    writeHugeFile(ws);
    const resolved = resolve(ws, "huge.log");
    const rt = makeRuntime();
    const ctx = makeCtx(ws);

    const read = await rt.execute(call("read_file", { path: "huge.log", limit: 100_000 }), ctx);
    expect(read.output).toContain("[read_file truncated:");
    expect(hasFileBeenRead(resolved)).toBe(false);

    const blocked = await rt.execute(
      call("edit_file", { path: "huge.log", old_string: "line 000001", new_string: "LINE 000001" }),
      ctx,
    );
    expect(blocked.is_error).toBe(true);
    expect(blocked.error).toContain("has not been read yet");
  });
});

describe("FilesystemBundle > apply_patch (Tier A)", () => {
  test("apply_patch is registered in the full bundle but NOT the read-only search bundle", () => {
    const full = makeRuntime().listTools().map((t) => t.function.name);
    expect(full).toContain("apply_patch");

    const search = createToolRuntime();
    registerSearchBundle(search);
    const searchNames = search.listTools().map((t) => t.function.name);
    expect(searchNames).not.toContain("apply_patch");
  });

  test("apply_patch is dangerous + approval-required", () => {
    const def = makeRuntime().listTools().find((d) => d.function.name === "apply_patch")!;
    expect(def.dangerous).toBe(true);
    expect(def.requires_approval).toBe(true);
  });

  test("refuses to patch a file that has not been read", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "p.txt"), "alpha\nbeta\ngamma\n");
    const patch = createTwoFilesPatch("p.txt", "p.txt", "alpha\nbeta\ngamma\n", "alpha\nBETA\ngamma\n");
    const result = await makeRuntime().execute(call("apply_patch", { path: "p.txt", patch }), makeCtx(ws));
    expect(result.is_error).toBe(true);
    expect(result.error).toContain("has not been read yet");
  });

  test("apply_patch on a missing file returns is_error", async () => {
    const ws = makeTempWorkspace();
    const path = join(ws, "missing.txt");
    markFileRead(path);
    const patch = createTwoFilesPatch("missing.txt", "missing.txt", "a\n", "b\n");
    const result = await makeRuntime().execute(call("apply_patch", { path: "missing.txt", patch }), makeCtx(ws));
    expect(result.is_error).toBe(true);
    expect(result.error).toContain("File not found");
  });

  test("applies a unified diff after the file has been read", async () => {
    const ws = makeTempWorkspace();
    const before = "alpha\nbeta\ngamma\n";
    const after = "alpha\nBETA\ngamma\n";
    writeFileSync(join(ws, "p.txt"), before);
    const patch = createTwoFilesPatch("p.txt", "p.txt", before, after);
    const rt = makeRuntime();
    const ctx = makeCtx(ws);
    await rt.execute(call("read_file", { path: "p.txt" }), ctx);
    const result = await rt.execute(call("apply_patch", { path: "p.txt", patch }), ctx);
    expect(result.is_error).toBe(false);
    expect(readFileSync(join(ws, "p.txt"), "utf-8")).toBe(after);
  });

  test("returns an error (without writing) when the patch does not apply", async () => {
    const ws = makeTempWorkspace();
    const before = "alpha\nbeta\ngamma\n";
    writeFileSync(join(ws, "p.txt"), before);
    // Patch built against different content → context mismatch.
    const patch = createTwoFilesPatch("p.txt", "p.txt", "x\ny\nz\n", "x\nY\nz\n");
    const rt = makeRuntime();
    const ctx = makeCtx(ws);
    await rt.execute(call("read_file", { path: "p.txt" }), ctx);
    const result = await rt.execute(call("apply_patch", { path: "p.txt", patch }), ctx);
    expect(result.is_error).toBe(true);
    expect(result.error?.toLowerCase()).toMatch(/could not|did not|does not|failed|not apply/);
    expect(readFileSync(join(ws, "p.txt"), "utf-8")).toBe(before);
  });
});

describe("FilesystemBundle > grep + glob + list_directory", () => {
  test("grep finds files containing the pattern", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "match.ts"), "const SECRET = 1;\n");
    writeFileSync(join(ws, "nomatch.ts"), "const x = 1;\n");
    const result = await makeRuntime().execute(call("grep", { pattern: "SECRET", path: ws }), makeCtx(ws));
    expect(result.output).toContain("match.ts");
    expect(result.output).not.toContain("nomatch.ts");
  });

  test("glob matches a single-level pattern", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "alpha.ts"), "");
    writeFileSync(join(ws, "beta.txt"), "");
    const result = await makeRuntime().execute(call("glob", { pattern: "*.ts", path: ws }), makeCtx(ws));
    expect(result.output).toContain("alpha.ts");
    expect(result.output).not.toContain("beta.txt");
  });

  test("globstar matches files at the search root as well as nested files", async () => {
    const ws = makeTempWorkspace();
    mkdirSync(join(ws, "src"));
    writeFileSync(join(ws, "root.ts"), "");
    writeFileSync(join(ws, "src", "nested.ts"), "");

    const result = await makeRuntime().execute(call("glob", { pattern: "**/*.ts", path: ws }), makeCtx(ws));

    expect(result.output).toContain("root.ts");
    expect(result.output).toContain(join("src", "nested.ts"));
  });

  test("list_directory lists entries with the count header", async () => {
    const ws = makeTempWorkspace();
    writeFileSync(join(ws, "a.txt"), "");
    mkdirSync(join(ws, "sub"));
    const result = await makeRuntime().execute(call("list_directory", { path: "." }), makeCtx(ws));
    expect(result.is_error).toBe(false);
    expect(result.output).toContain("a.txt");
    expect(result.output).toContain("sub");
  });

  test("grep and glob skip an outside directory link", async () => {
    const workspace = makeTempWorkspace();
    const outside = makeTempWorkspace();
    writeFileSync(join(outside, "secret.txt"), "SECRET outside");
    writeFileSync(join(workspace, "inside.txt"), "inside");
    linkDirectory(outside, join(workspace, "escape"));
    const rt = makeRuntime();
    const ctx = makeCtx(workspace);

    const grep = await rt.execute(call("grep", { pattern: "SECRET", path: "." }), ctx);
    const glob = await rt.execute(call("glob", { pattern: "**/*.txt", path: "." }), ctx);

    expect(grep.is_error).toBe(false);
    expect(grep.output).not.toContain("secret.txt");
    expect(glob.is_error).toBe(false);
    expect(glob.output).not.toContain("escape");
    expect(glob.output).toContain("inside.txt");
  });

  test("grep and glob can inspect an explicitly granted outside directory link", async () => {
    const workspace = makeTempWorkspace();
    const outside = makeTempWorkspace();
    writeFileSync(join(outside, "secret.txt"), "SECRET outside");
    linkDirectory(outside, join(workspace, "escape"));
    const ctx = makeCtx(workspace);
    ctx.session_grants = [outside];
    const rt = makeRuntime();

    const grep = await rt.execute(call("grep", { pattern: "SECRET", path: "." }), ctx);
    const glob = await rt.execute(call("glob", { pattern: "**/*.txt", path: "." }), ctx);

    // Output contract: grep emits a workspace-relative path and glob emits the
    // resolved display path; both use the host's native separators. Build the
    // expected path with `join` so the assertion follows that contract on both
    // POSIX and Windows instead of hard-coding "/".
    const linkedFile = join("escape", "secret.txt");
    expect(grep.is_error).toBe(false);
    expect(glob.is_error).toBe(false);
    expect(grep.output).toContain(linkedFile);
    expect(glob.output).toContain(linkedFile);
  });

  test("list_directory does not inspect an outside directory link target", async () => {
    const workspace = makeTempWorkspace();
    const outside = makeTempWorkspace();
    writeFileSync(join(outside, "secret.txt"), "outside secret");
    linkDirectory(outside, join(workspace, "escape"));

    const result = await makeRuntime().execute(call("list_directory", { path: "." }), makeCtx(workspace));

    expect(result.is_error).toBe(false);
    expect(result.output).toContain("escape");
    expect(result.output).not.toContain("outside secret");
  });

  test("missing search roots return typed errors for glob, grep, and list_directory", async () => {
    const ws = makeTempWorkspace();
    const rt = makeRuntime();
    const ctx = makeCtx(ws);

    for (const [name, args] of [
      ["glob", { pattern: "**/*.ts", path: "missing" }],
      ["grep", { pattern: "x", path: "missing" }],
      ["list_directory", { path: "missing" }],
    ] as const) {
      const result = await rt.execute(call(name, args), ctx);
      expect(result.is_error).toBe(true);
      expect(result.error).toContain("not found");
    }
  });

  test("glob and list_directory default to execution-context workspace_path when config.jarvis_path is stale", async () => {
    const configWorkspace = makeTempWorkspace();
    const invocationWorkspace = makeTempWorkspace();
    mkdirSync(join(invocationWorkspace, "src"));
    writeFileSync(join(invocationWorkspace, "src", "alpha.ts"), "export const alpha = 1;\n");

    const ctx = makeCtxWithRoots(configWorkspace, invocationWorkspace);
    const list = await makeRuntime().execute(call("list_directory", { path: "." }), ctx);
    expect(list.is_error).toBe(false);
    expect(list.output).toContain("src");

    const glob = await makeRuntime().execute(call("glob", { pattern: "**/*.ts" }), ctx);
    expect(glob.is_error).toBe(false);
    expect(glob.output).toContain("alpha.ts");
  });
});
