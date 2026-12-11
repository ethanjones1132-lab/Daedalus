import { expect, test } from "bun:test";
import { STAGE_PAGES, TASK_PAGES, qualityFor } from "./quality";
import type { TaskKind } from "./types";

const KINDS: TaskKind[] = ["build", "fix", "change", "review", "answer"];

test("every page is at most 600 characters", () => {
  for (const page of [...Object.values(STAGE_PAGES), ...Object.values(TASK_PAGES)]) {
    expect(page.length).toBeLessThanOrEqual(600);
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
