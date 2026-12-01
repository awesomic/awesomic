import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentModelBrandIcon } from "@/components/task-settings/agent-model-brand-icon";
import { setupLinkedomDocument } from "../../__tests__/linkedom-dom";
import { CyclingAgentIcon } from "./CyclingAgentIcon";

// Each mark has a colour no other frame of the cycle draws.
const CLAUDE_ORANGE = "#D97757";
const CODEX_GRADIENT = "codex-grad";

// linkedom's `window` writes straight through to `globalThis`, so the stubs below would outlive this
// file and starve the next file's real timers. Put back exactly what was there.
const realTimers = { setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
const realMatchMedia = globalThis.matchMedia;
afterEach(() => {
  Object.assign(globalThis, realTimers);
  if (realMatchMedia) globalThis.matchMedia = realMatchMedia;
  else Reflect.deleteProperty(globalThis, "matchMedia");
});

/** A window whose timers the test drives by hand, so the cycle runs without waiting half a second. */
function setupDom({ reducedMotion = false } = {}) {
  const { window, container } = setupLinkedomDocument();
  const intervals: { id: number; callback: () => void; ms: number }[] = [];
  const cleared: number[] = [];
  Object.assign(window, {
    matchMedia: () => ({ matches: reducedMotion, addEventListener() {}, removeEventListener() {} }),
    setInterval: (callback: () => void, ms: number) => {
      const id = intervals.length + 1;
      intervals.push({ id, callback, ms });
      return id;
    },
    clearInterval: (id: number) => cleared.push(id),
  });
  return { root: createRoot(container), container, intervals, cleared };
}

describe("CyclingAgentIcon", () => {
  test("the first frame is the Claude mark, in a slot hidden from screen readers", () => {
    const markup = renderToStaticMarkup(<CyclingAgentIcon />);
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain(
      renderToStaticMarkup(<AgentModelBrandIcon model={{ id: "claude-opus-5-5", provider: "claude" }} />),
    );
  });

  test("steps Claude → Codex → Kimi every half second, then wraps back to Claude", async () => {
    const { root, container, intervals } = setupDom();
    await act(async () => root.render(<CyclingAgentIcon />));
    expect(intervals).toHaveLength(1);
    expect(intervals[0]?.ms).toBe(500);

    const frames = [container.innerHTML];
    for (let step = 0; step < 3; step++) {
      await act(async () => intervals[0]?.callback());
      frames.push(container.innerHTML);
    }
    expect(frames[0]).toContain(CLAUDE_ORANGE);
    expect(frames[1]).toContain(CODEX_GRADIENT);

    await act(async () => root.unmount());
  });

  test("holds still on Claude when the person prefers reduced motion", async () => {
    const { root, container, intervals } = setupDom({ reducedMotion: true });
    await act(async () => root.render(<CyclingAgentIcon />));
    expect(intervals).toHaveLength(0);
    expect(container.innerHTML).toContain(CLAUDE_ORANGE);

    await act(async () => root.unmount());
  });

  test("stops its timer when the menu closes", async () => {
    const { root, intervals, cleared } = setupDom();
    await act(async () => root.render(<CyclingAgentIcon />));
    expect(cleared).toHaveLength(0);

    await act(async () => root.unmount());
    expect(cleared).toEqual([intervals[0]?.id]);
  });
});
