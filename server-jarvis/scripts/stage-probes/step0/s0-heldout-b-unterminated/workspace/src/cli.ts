#!/usr/bin/env node
/**
 * mini-md CLI.
 *
 * Usage: mini-md <file.md>          -> writes HTML to stdout
 *        cat f.md | mini-md -       -> reads stdin
 *
 * Runs directly under Node >= 22.6 (type stripping) and under Bun with no
 * dependencies and no build step.
 */
import { readFileSync } from "node:fs";
import { render } from "./index.ts";

function fail(message: string): never {
  process.stderr.write(`mini-md: ${message}\n`);
  process.exit(2);
}

function usage(): never {
  process.stdout.write("Usage: mini-md <file.md>  (or 'mini-md -' to read stdin)\n");
  return process.exit(2);
}

const target = process.argv[2];

if (target === undefined) usage();
if (target === "-h" || target === "--help") {
  usage();
  process.exit(0);
}

let source: string;
if (target === "-") {
  try {
    source = readFileSync(0, "utf8");
  } catch (err) {
    fail(`cannot read stdin: ${(err as Error).message}`);
  }
} else {
  try {
    source = readFileSync(target, "utf8");
  } catch (err) {
    fail(`cannot read ${target}: ${(err as Error).message}`);
  }
}

process.stdout.write(render(source));
