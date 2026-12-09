import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceContentHash } from "./workspace-hash";

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-stage-hash-"));
  const root = join(dir, "root with space");
  mkdirSync(root);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  return root;
}

test("workspaceContentHash is stable, tracks source changes and skips ignored directories", async () => {
  const root = workspace();
  const before = await workspaceContentHash(root);
  expect(await workspaceContentHash(root)).toBe(before);

  for (const name of ["node_modules", ".git", "dist", "build", "__pycache__", ".venv", ".jarvis"]) {
    const ignored = join(root, name);
    mkdirSync(ignored);
    writeFileSync(join(ignored, "x.js"), `${name} content`);
    expect(await workspaceContentHash(root)).toBe(before);
  }

  writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n");
  expect(await workspaceContentHash(root)).not.toBe(before);
});

test("workspaceContentHash includes paths that contain a space", async () => {
  const root = workspace();
  const before = await workspaceContentHash(root);
  writeFileSync(join(root, "src", "file with space.ts"), "export const b = 3;\n");
  expect(await workspaceContentHash(root)).not.toBe(before);
});

test("workspaceContentHash represents a file over 5 MiB by its size, not its bytes", async () => {
  const root = workspace();
  const large = Buffer.alloc(5 * 1024 * 1024 + 1, 0x61);
  writeFileSync(join(root, "big.bin"), large);
  const before = await workspaceContentHash(root);

  large[0] = 0x62;
  writeFileSync(join(root, "big.bin"), large);
  expect(await workspaceContentHash(root)).toBe(before);

  writeFileSync(join(root, "big.bin"), Buffer.concat([large, Buffer.from([0x63])]));
  expect(await workspaceContentHash(root)).not.toBe(before);
});
