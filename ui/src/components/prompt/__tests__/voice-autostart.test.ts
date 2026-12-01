import { describe, expect, test } from "bun:test";
import { resolveAutoStart } from "../voice-autostart";

describe("resolveAutoStart (collapsed-mic hand-off)", () => {
  test("stays idle and disarmed while autoStart is false", () => {
    expect(resolveAutoStart(false, false)).toEqual({ start: false, consumed: false });
  });

  test("re-arms when autoStart drops back to false after a prior take", () => {
    expect(resolveAutoStart(false, true)).toEqual({ start: false, consumed: false });
  });

  test("starts exactly once on the rising edge", () => {
    expect(resolveAutoStart(true, false)).toEqual({ start: true, consumed: true });
  });

  test("does not re-fire while autoStart stays true", () => {
    expect(resolveAutoStart(true, true)).toEqual({ start: false, consumed: true });
  });

  test("fires again only after a full false→true cycle", () => {
    let consumed = false;
    // rising edge → fire
    let step = resolveAutoStart(true, consumed);
    consumed = step.consumed;
    expect(step.start).toBe(true);
    // held true → no re-fire
    step = resolveAutoStart(true, consumed);
    consumed = step.consumed;
    expect(step.start).toBe(false);
    // released → re-arm
    step = resolveAutoStart(false, consumed);
    consumed = step.consumed;
    expect(consumed).toBe(false);
    // next rising edge → fire again
    step = resolveAutoStart(true, consumed);
    expect(step.start).toBe(true);
  });
});
