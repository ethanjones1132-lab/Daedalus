import { describe, expect, test } from "bun:test";
import { capWorkSegmentBudget, createSessionApprovalClock, createWorkSegmentApproval, wrapStageApproval } from "./work-session-limits";
import { createTurnBudget } from "../orchestration/turn-budget";

describe("createSessionApprovalClock", () => {
  test("totals completed approval waits", async () => {
    let now = 1_000;
    const clock = createSessionApprovalClock(() => now);
    const wait = (durationMs: number) => clock.wrap(async () => {
      now += durationMs;
      return "ok";
    })();

    expect(await wait(3_000)).toBe("ok");
    expect(clock.waitedMs()).toBe(3_000);
    expect(await wait(5_000)).toBe("ok");
    expect(clock.waitedMs()).toBe(8_000);
  });

  test("a pending wait counts while it is still pending", async () => {
    let now = 1_000;
    const clock = createSessionApprovalClock(() => now);
    let release!: () => void;
    const pending = clock.wrap(() => new Promise<void>((resolve) => { release = resolve; }))();

    now += 4_000;
    expect(clock.waitedMs()).toBe(4_000);

    release();
    await pending;
    expect(clock.waitedMs()).toBe(4_000);
  });
});

test("stage approval is wrapped by the segment approval clock", async () => {
  let now = 1_000;
  const deadline = now + 5_000;
  const budget = createTurnBudget("full_execution", "medium", now);
  capWorkSegmentBudget(budget, deadline);
  const segmentApproval = createWorkSegmentApproval(budget, deadline, () => now);
  const stageApproval = wrapStageApproval(segmentApproval, async () => {
    now += 8_000;
    expect(segmentApproval.liveDeadlineAt()).toBe(deadline + 8_000);
    return true;
  });

  expect(await stageApproval({ name: "run_check" } as never)).toBe(true);
  expect(budget.deadlineAt).toBe(deadline + 8_000);
});
