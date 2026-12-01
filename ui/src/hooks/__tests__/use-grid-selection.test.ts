import { describe, expect, it } from "bun:test";
import { resolveGridSelectionClick } from "../use-grid-selection";

const order = ["file:1", "file:2", "folder:3", "file:4"];
const plain = { metaKey: false, ctrlKey: false, shiftKey: false };
const meta = { metaKey: true, ctrlKey: false, shiftKey: false };
const shift = { metaKey: false, ctrlKey: false, shiftKey: true };

describe("resolveGridSelectionClick", () => {
  it("plain click selects only that key and sets it as anchor", () => {
    const r = resolveGridSelectionClick(new Set(["file:1", "file:2"]), "file:1", "folder:3", plain, order);
    expect([...r.selected]).toEqual(["folder:3"]);
    expect(r.anchor).toBe("folder:3");
  });

  it("Cmd/Ctrl click toggles the key without dropping the rest", () => {
    const add = resolveGridSelectionClick(new Set(["file:1"]), "file:1", "file:2", meta, order);
    expect(new Set(add.selected)).toEqual(new Set(["file:1", "file:2"]));
    expect(add.anchor).toBe("file:2");

    const remove = resolveGridSelectionClick(new Set(["file:1", "file:2"]), "file:1", "file:2", meta, order);
    expect([...remove.selected]).toEqual(["file:1"]);
  });

  it("Shift click selects the visual range between anchor and key (order-independent)", () => {
    const down = resolveGridSelectionClick(new Set(["file:1"]), "file:1", "file:4", shift, order);
    expect([...down.selected]).toEqual(["file:1", "file:2", "folder:3", "file:4"]);
    expect(down.anchor).toBe("file:1"); // anchor preserved across a shift-range

    const up = resolveGridSelectionClick(new Set(["folder:3"]), "folder:3", "file:1", shift, order);
    expect([...up.selected]).toEqual(["file:1", "file:2", "folder:3"]);
  });

  it("Shift with no anchor falls back to a single selection", () => {
    const r = resolveGridSelectionClick(new Set(), null, "file:2", shift, order);
    expect([...r.selected]).toEqual(["file:2"]);
    expect(r.anchor).toBe("file:2");
  });
});
