import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ActivityGraph } from "../ActivityGraph";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
});

async function render(): Promise<Document> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(
      <ActivityGraph
        activity={[{ date: day, seconds: 2 * 3_600 }]}
        longestRunSeconds={0}
        longestRunDate={null}
        favouriteThisWeek={null}
        totalTokens={null}
        isOwner={false}
      />,
    );
  });
  return document as unknown as Document;
}

// React derives enter/leave from pointerover/pointerout pairs.
function pointer(type: string, pointerType: string, relatedTarget: EventTarget | null): Event {
  const { window } = globalThis as unknown as { window: { Event: typeof Event } };
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, { pointerType: { value: pointerType }, relatedTarget: { value: relatedTarget } });
  return event;
}

async function tapThenLeave(pointerType: string): Promise<string> {
  const document = await render();
  const cell = document.querySelector(
    `[aria-label$="${new Date(`${day}T00:00:00Z`).getUTCFullYear()}"][aria-label^="2 hours"]`,
  );
  if (!cell) throw new Error("missing active day");
  await act(async () => {
    cell.dispatchEvent(pointer("pointerover", pointerType, document.body));
  });
  await act(async () => {
    cell.dispatchEvent(pointer("pointerout", pointerType, document.body));
  });
  return document.querySelector("[aria-live]")?.textContent ?? "";
}

describe("ActivityGraph pointer readout", () => {
  test("a tap keeps the day's time: touch browsers fire pointerleave right after it", async () => {
    expect(await tapThenLeave("touch")).toStartWith("2 hours of agent time");
  });

  test("a mouse moving off the grid clears the readout", async () => {
    expect(await tapThenLeave("mouse")).toBe("");
  });
});
