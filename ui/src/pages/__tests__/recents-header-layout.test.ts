import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

const recentsSource = () => Bun.file(resolve(import.meta.dir, "..", "RecentsPage.tsx")).text();
const widgetsSource = () =>
  Bun.file(resolve(import.meta.dir, "..", "..", "components", "project", "recents", "RecentsWidgets.tsx")).text();

describe("Recents desktop header", () => {
  test("opens like New: greeting, activity, starters, then the prompt", async () => {
    const source = await recentsSource();
    // The section is labelled by the greeting on desktop only; on a phone it collapses around the docked prompt.
    const header = source.slice(source.indexOf('aria-labelledby={mobileViewport ? undefined : "recents-greeting"}'));
    const order = ["{greeting}", "<RecentsWidgets", "<NewTaskStarterChips", "<FloatingNewChatComposer"].map((needle) =>
      header.indexOf(needle),
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("the activity card spans the prompt's width and shows a year on desktop, four months on the phone tab", async () => {
    const source = await widgetsSource();
    expect(source).toContain('layout === "row" && "mb-6 w-full"');
    expect(source).toContain("{ row: 44, stack: 17 }");
  });

  test("a phone gets the dock fade behind its docked prompt", async () => {
    expect(await recentsSource()).toContain("{mobileViewport ? <PhoneDockScrim /> : null}");
  });
});
