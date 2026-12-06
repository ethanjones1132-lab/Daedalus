import { describe, expect, test } from "bun:test";
import { __resetLocalSlotForTests, enterLocalSlot, localSlotBusy } from "./local-slot";

describe("local slot", () => {
  test("a held slot is busy until every holder releases it", () => {
    __resetLocalSlotForTests();
    expect(localSlotBusy()).toBe(false);
    const outer = enterLocalSlot();
    const inner = enterLocalSlot();
    expect(localSlotBusy()).toBe(true);
    inner();
    inner();
    expect(localSlotBusy()).toBe(true);
    outer();
    expect(localSlotBusy()).toBe(false);
  });
});
