import { describe, expect, test } from "bun:test";
import {
  parseSlideOrderSidecar,
  reconcileSlideOrder,
  SLIDE_ORDER_SIDECAR_PATH,
  serializeSlideOrderSidecar,
  slideOrderSidecarPath,
} from "../slide-reorder";

const orderedPaths = ["slides/slide-03/index.html", "slides/slide-01/index.html", "slides/slide-02/index.html"];

describe("slide order sidecar", () => {
  test("pins the workspace-relative persistence path", () => {
    expect(SLIDE_ORDER_SIDECAR_PATH).toBe(".somic/slide-order.json");
    expect(slideOrderSidecarPath("")).toBe(SLIDE_ORDER_SIDECAR_PATH);
    expect(slideOrderSidecarPath("decks/sales")).toBe("decks/sales/.somic/slide-order.json");
  });

  test("round-trips the ordered slide paths", () => {
    expect(parseSlideOrderSidecar(serializeSlideOrderSidecar(orderedPaths), orderedPaths)).toEqual(orderedPaths);
  });

  test("reconciles persisted order with newly discovered and removed slides", () => {
    const source = serializeSlideOrderSidecar([
      "slides/slide-02/index.html",
      "slides/slide-01/index.html",
      "slides/slide-04/index.html",
    ]);
    expect(parseSlideOrderSidecar(source, orderedPaths)).toEqual([
      "slides/slide-02/index.html",
      "slides/slide-01/index.html",
      "slides/slide-03/index.html",
    ]);
  });

  test("rejects malformed, duplicate, and non-slide state at the boundary", () => {
    expect(() => parseSlideOrderSidecar("[]", orderedPaths)).toThrow(/version 1/);
    expect(() => parseSlideOrderSidecar('{"version":1,"order":[1]}', orderedPaths)).toThrow(/version 1/);
    expect(() => serializeSlideOrderSidecar([orderedPaths[0], orderedPaths[0]])).toThrow(/[Dd]uplicate/);
    expect(() => serializeSlideOrderSidecar(["index.html"])).toThrow(/slide path/);
  });

  test("keeps nested sidecars inside one bundle and rejects cross-bundle paths", () => {
    const sales = ["decks/sales/slides/slide-02/index.html", "decks/sales/slides/slide-01/index.html"];
    const source = serializeSlideOrderSidecar(sales, "decks/sales");

    expect(parseSlideOrderSidecar(source, sales, "decks/sales")).toEqual(sales);
    expect(() =>
      serializeSlideOrderSidecar([...sales, "decks/other/slides/slide-01/index.html"], "decks/sales"),
    ).toThrow(/bundle/);
  });
});

describe("reconcileSlideOrder", () => {
  test("keeps the user's surviving order, removes stale paths, and appends new slides", () => {
    expect(reconcileSlideOrder(["slide-02", "stale", "slide-01"], ["slide-01", "slide-02", "slide-03"])).toEqual([
      "slide-02",
      "slide-01",
      "slide-03",
    ]);
  });
});
