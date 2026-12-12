import { expect, test } from "bun:test";
import { STAGE_PAGES, TASK_PAGES, qualityFor } from "./quality";
import type { TaskKind } from "./types";

const KINDS: TaskKind[] = ["build", "fix", "change", "review", "answer"];

test("every page is at most 600 characters, except the build task page at 760", () => {
  for (const page of Object.values(STAGE_PAGES)) {
    expect(page.length).toBeLessThanOrEqual(600);
  }
  for (const kind of KINDS) {
    expect(TASK_PAGES[kind].length).toBeLessThanOrEqual(kind === "build" ? 760 : 600);
  }
});

test("only the build page carries the craft detail", () => {
  const phrases = [
    "deliberate sizing, spacing, hierarchy and type",
    "a coherent theme",
    "purposeful motion",
  ];
  for (const phrase of phrases) {
    expect(TASK_PAGES.build).toContain(phrase);
  }
  for (const kind of KINDS) {
    if (kind === "build") continue;
    for (const phrase of phrases) {
      expect(TASK_PAGES[kind]).not.toContain(phrase);
    }
  }
});

test("every task page carries the scope line", () => {
  for (const kind of KINDS) {
    expect(TASK_PAGES[kind]).toContain("that limit wins over every page");
  }
});

test("the worker gets build, decide, deliver, then the task page", () => {
  const composed = qualityFor("worker", "fix");

  expect(composed.pages).toEqual(["stage:build", "stage:decide", "stage:deliver", "task:fix"]);
  expect(composed.text.indexOf(TASK_PAGES.fix)).toBeGreaterThan(composed.text.indexOf(STAGE_PAGES.deliver));
});

test("the planner and the review get their own stage page", () => {
  expect(qualityFor("planner", "change").pages).toEqual(["stage:plan", "task:change"]);
  expect(qualityFor("review", "build").pages).toEqual(["stage:review", "task:build"]);
});

test("only the build page asks for more than the request", () => {
  for (const kind of KINDS) {
    if (kind === "build") {
      expect(TASK_PAGES[kind]).toContain("did not spell out");
    } else {
      expect(TASK_PAGES[kind]).not.toContain("did not spell out");
    }
  }
});

test("a composed worker brief stays within 2000 characters", () => {
  for (const kind of KINDS) {
    expect(qualityFor("worker", kind).text.length).toBeLessThanOrEqual(2000);
  }
});

test("the fix page forbids changing a test or assertion to make it pass", () => {
  expect(TASK_PAGES.fix).toContain("Never change a test or assertion to make it pass");
});

test("the change page asks for proof of the new behaviour", () => {
  expect(TASK_PAGES.change).toContain("Prove the new behaviour with a check");
});

test("the decide page tells the model to choose review when all criteria pass", () => {
  expect(STAGE_PAGES.decide).toContain("choose review");
});
