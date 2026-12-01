import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SECOND_CLOCK_TICK_MS, useSecondClock } from "../use-second-clock";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const realNow = Date.now;
let intervals: Map<number, { callback: () => void; ms: number }>;
let nextId = 1;
let now = 0;
let root: Root | null = null;
let renders: Record<string, number> = {};

function Label({ name, live = true }: { name: string; live?: boolean }) {
  const nowMs = useSecondClock(live);
  renders[name] = (renders[name] ?? 0) + 1;
  return <span data-name={name}>{nowMs}</span>;
}

async function render(node: React.ReactNode): Promise<void> {
  if (!root) {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { window, document });
    root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  }
  await act(async () => root?.render(node));
}

async function tick(): Promise<void> {
  now += SECOND_CLOCK_TICK_MS;
  await act(async () => {
    for (const { callback } of [...intervals.values()]) callback();
  });
}

describe("useSecondClock", () => {
  beforeEach(() => {
    intervals = new Map();
    renders = {};
    now = 10_000;
    Date.now = () => now;
    (globalThis as unknown as { setInterval: unknown }).setInterval = (callback: () => void, ms: number) => {
      const id = nextId++;
      intervals.set(id, { callback, ms });
      return id;
    };
    (globalThis as unknown as { clearInterval: unknown }).clearInterval = (id: number) => void intervals.delete(id);
  });
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    Date.now = realNow;
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  });

  test("every live label shares one once-a-second clock", async () => {
    await render(
      <>
        <Label name="status" />
        <Label name="card" />
      </>,
    );
    expect([...intervals.values()].map((entry) => entry.ms)).toEqual([SECOND_CLOCK_TICK_MS]);

    await tick();
    expect(renders).toEqual({ status: 2, card: 2 });
  });

  test("a settled label never wakes, and the clock stops with its last live label", async () => {
    await render(<Label name="settled" live={false} />);
    expect(intervals.size).toBe(0);
    await tick();
    expect(renders.settled).toBe(1);

    await render(<Label name="settled" live />);
    expect(intervals.size).toBe(1);
    await render(null);
    expect(intervals.size).toBe(0);
  });
});
