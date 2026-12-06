import { describe, expect, test } from "bun:test";
import { fitReadPage, readFileContext } from "./filesystem-bundle";
import { prepareToolResultForContext } from "./tool-result-truncation";

const BUDGET = 2000;

function lines(count: number, label: string): string[] {
  return Array.from({ length: count }, (_, index) => `${label} ${index + 1}`);
}

function coveredLines(text: string): number[] {
  return [...text.matchAll(/^\s*(\d+)\s\|/gm)].map((match) => Number(match[1]));
}

function walk(source: string[]): number[] {
  const seen: number[] = [];
  let offset = 1;
  for (let page = 0; page < 40 && offset <= source.length; page++) {
    const fitted = fitReadPage(source, offset, BUDGET, 245);
    expect(fitted.text.length).toBeLessThanOrEqual(BUDGET);
    expect(prepareToolResultForContext(fitted.text, BUDGET).metadata.truncated).toBe(false);
    const numbers = coveredLines(fitted.text);
    expect(numbers[0]).toBe(offset);
    for (let i = 1; i < numbers.length; i++) expect(numbers[i]).toBe(numbers[i - 1]! + 1);
    seen.push(...numbers);
    if (fitted.nextOffset === null) break;
    expect(fitted.nextOffset).toBe(numbers[numbers.length - 1]! + 1);
    expect(fitted.text).toContain(`offset=${fitted.nextOffset}`);
    offset = fitted.nextOffset;
  }
  return seen;
}

describe("read pages match the lines the model receives", () => {
  test("an 82-line page and a 294-line page continue at the last included line", () => {
    expect(walk(lines(82, "html"))).toEqual(Array.from({ length: 82 }, (_, index) => index + 1));
    expect(walk(lines(294, "css"))).toEqual(Array.from({ length: 294 }, (_, index) => index + 1));
  });

  test("model context keeps a contiguous page when the tool result is larger than the budget", () => {
    const source = lines(294, "css");
    const full = source.map((line, index) => `${String(index + 1).padStart(6)} | ${line}`).join("\n")
      + "\n[showing lines 1-294 of 294 total — call read_file with offset=295 to continue]";
    const generic = prepareToolResultForContext(full, BUDGET);
    expect(generic.metadata.truncated).toBe(true);
    const context = readFileContext(full, BUDGET);
    expect(context.length).toBeLessThanOrEqual(BUDGET);
    const numbers = coveredLines(context);
    expect(numbers[0]).toBe(1);
    expect(context).toContain(`offset=${numbers[numbers.length - 1]! + 1}`);
    expect(context).not.toContain("offset=295");
  });

  test("a large requested limit does not advertise lines past the fitted page", () => {
    const fitted = fitReadPage(lines(294, "css"), 26, BUDGET, 245);
    const numbers = coveredLines(fitted.text);
    expect(numbers[0]).toBe(26);
    expect(fitted.nextOffset).toBe(numbers[numbers.length - 1]! + 1);
    expect(fitted.nextOffset).not.toBe(26 + 245);
    expect(fitted.text.length).toBeLessThanOrEqual(BUDGET);
  });
});
