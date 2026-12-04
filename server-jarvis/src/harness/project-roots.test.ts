import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, parse, sep } from "node:path";
import { createKnownProjectRootResolver } from "./project-roots";

test("known project roots accept real contained directories and reject traversal and escapes", () => {
  const sandbox = mkdtempSync(join(process.cwd(), ".harness-project-roots-"));
  const known = join(sandbox, "project");
  const child = join(known, "src");
  const sibling = join(sandbox, "project-copy");
  const file = join(known, "README.md");
  const escape = join(known, "outside-link");
  mkdirSync(child, { recursive: true });
  mkdirSync(sibling);
  writeFileSync(file, "fixture");
  symlinkSync(sibling, escape, process.platform === "win32" ? "junction" : "dir");

  try {
    const resolve = createKnownProjectRootResolver([known]);
    expect(resolve(child)).toBe(realpathSync(child));
    expect(resolve(known)).toBe(realpathSync(known));
    expect(resolve(`${known}${sep}..${sep}${basename(sibling)}`)).toBeNull();
    expect(resolve(`${child}${sep}..${sep}src`)).toBeNull();
    expect(resolve(sibling)).toBeNull();
    expect(resolve(`${known}-copy`)).toBeNull();
    expect(resolve(file)).toBeNull();
    expect(resolve(escape)).toBeNull();

    // A drive root authorizes its descendants only when it is itself configured.
    const driveRoot = parse(known).root;
    expect(createKnownProjectRootResolver([driveRoot])(sibling)).toBe(realpathSync(sibling));
    expect(resolve(driveRoot)).toBeNull();
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("blank and relative configured roots authorize nothing", () => {
  const resolve = createKnownProjectRootResolver(["", ".", "src"]);
  expect(resolve(process.cwd())).toBeNull();
  expect(resolve(join(process.cwd(), "src"))).toBeNull();
});
