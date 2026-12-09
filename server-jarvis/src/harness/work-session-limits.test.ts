import { describe, expect, test } from "bun:test";
import { createSessionApprovalClock } from "./work-session-limits";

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
