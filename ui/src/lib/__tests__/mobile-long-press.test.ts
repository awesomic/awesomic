/**
 * Logic-only tests for the Recents long-press. The hook around these decisions
 * (`recents-mobile/use-long-press.ts`) is thin DOM glue — a timer plus touch
 * listeners — and render-level coverage would need happy-dom + renderHook,
 * which this setup does not have.
 */

import { describe, expect, it } from "bun:test";
import {
  consumePressClick,
  decidePressMove,
  decidePressStart,
  LONG_PRESS_DELAY_MS,
  LONG_PRESS_SLOP_PX,
} from "../mobile-long-press";
import { SWIPE_DEADZONE_PX } from "../mobile-row-swipe";

const START = { x: 100, y: 200 };

describe("decidePressStart", () => {
  it("arms on a single finger", () => {
    expect(decidePressStart(1)).toBe("arm");
  });

  it("cancels an armed press when a second finger joins, rather than ignoring it", () => {
    expect(decidePressStart(2)).toBe("cancel");
    expect(decidePressStart(3)).toBe("cancel");
  });
});

describe("decidePressMove", () => {
  it("holds through jitter up to the slop boundary", () => {
    expect(decidePressMove(1, START, { x: 100 + LONG_PRESS_SLOP_PX, y: 200 })).toBe("hold");
    expect(decidePressMove(1, START, { x: 100, y: 200 - LONG_PRESS_SLOP_PX })).toBe("hold");
  });

  it("cancels once the finger has travelled past the slop in either axis", () => {
    expect(decidePressMove(1, START, { x: 100 + LONG_PRESS_SLOP_PX + 1, y: 200 })).toBe("cancel");
    expect(decidePressMove(1, START, { x: 100, y: 200 + LONG_PRESS_SLOP_PX + 1 })).toBe("cancel");
  });

  it("cancels a stationary press the moment it becomes a pinch", () => {
    expect(decidePressMove(2, START, START)).toBe("cancel");
  });

  it("shares its slop with the swipe deadzone so neither gesture steals the other", () => {
    expect(LONG_PRESS_SLOP_PX).toBe(SWIPE_DEADZONE_PX);
  });
});

describe("consumePressClick", () => {
  it("swallows only the click that follows a press that fired", () => {
    const state = { fired: true };
    expect(consumePressClick(state)).toBe(true);
    expect(consumePressClick(state)).toBe(false);
    expect(consumePressClick({ fired: false })).toBe(false);
  });
});

describe("LONG_PRESS_DELAY_MS", () => {
  it("waits long enough to mean show-me rather than open", () => {
    expect(LONG_PRESS_DELAY_MS).toBe(450);
  });
});

describe("the click a press leaves behind", () => {
  // Reproduces the row's shape: the press is armed on the whole row, so a
  // revealed swipe action sits under it. Whichever control the synthetic click
  // reaches must swallow it, or holding a visible Archive both opens the peek
  // and archives the chat behind it.
  const rowWithSwipeActions = () => {
    const press = { fired: false };
    const ran: string[] = [];
    return {
      press,
      ran,
      firePress: () => {
        press.fired = true;
      },
      clickAction: (name: string) => {
        if (consumePressClick(press)) return;
        ran.push(name);
      },
    };
  };

  it("a revealed action does not fire on the click that follows a press", () => {
    const row = rowWithSwipeActions();
    row.firePress();
    row.clickAction("archive");
    expect(row.ran).toEqual([]);
  });

  it("the same action still fires on a real tap", () => {
    const row = rowWithSwipeActions();
    row.clickAction("archive");
    expect(row.ran).toEqual(["archive"]);
  });

  it("only the first control to see the click swallows it", () => {
    const row = rowWithSwipeActions();
    row.firePress();
    row.clickAction("archive");
    row.clickAction("archive");
    expect(row.ran).toEqual(["archive"]);
  });
});
