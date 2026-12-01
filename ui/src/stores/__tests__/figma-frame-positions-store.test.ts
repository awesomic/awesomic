import { afterEach, describe, expect, test } from "bun:test";
import { selectProjectFigmaFramePositions, useFigmaFramePositionsStore } from "../figma-frame-positions-store";

const PROJECT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_B = "22222222-2222-2222-2222-222222222222";

afterEach(() => {
  useFigmaFramePositionsStore.setState({ positionsByKey: {} });
});

describe("useFigmaFramePositionsStore", () => {
  test("setPosition + selectProjectFigmaFramePositions roundtrip", () => {
    useFigmaFramePositionsStore.getState().setPosition(PROJECT_A, "file-1__1-2", 100, 200);
    useFigmaFramePositionsStore.getState().setPosition(PROJECT_A, "file-1__17-3", 400, 50);
    const positions = selectProjectFigmaFramePositions(useFigmaFramePositionsStore.getState(), PROJECT_A);
    expect(positions).toEqual(
      expect.arrayContaining([
        { tileId: "file-1__1-2", x: 100, y: 200 },
        { tileId: "file-1__17-3", x: 400, y: 50 },
      ]),
    );
    expect(positions).toHaveLength(2);
  });

  test("setPosition overwrites previous coords for the same tile", () => {
    useFigmaFramePositionsStore.getState().setPosition(PROJECT_A, "t1", 100, 100);
    useFigmaFramePositionsStore.getState().setPosition(PROJECT_A, "t1", 250, 75);
    const positions = selectProjectFigmaFramePositions(useFigmaFramePositionsStore.getState(), PROJECT_A);
    expect(positions).toEqual([{ tileId: "t1", x: 250, y: 75 }]);
  });

  test("clearPosition removes a single tile, leaves siblings", () => {
    useFigmaFramePositionsStore.getState().setPosition(PROJECT_A, "t1", 1, 1);
    useFigmaFramePositionsStore.getState().setPosition(PROJECT_A, "t2", 2, 2);
    useFigmaFramePositionsStore.getState().clearPosition(PROJECT_A, "t1");
    const positions = selectProjectFigmaFramePositions(useFigmaFramePositionsStore.getState(), PROJECT_A);
    expect(positions.map((p) => p.tileId)).toEqual(["t2"]);
  });

  test("clearProjectPositions wipes one project, leaves others", () => {
    useFigmaFramePositionsStore.getState().setPosition(PROJECT_A, "t1", 1, 1);
    useFigmaFramePositionsStore.getState().setPosition(PROJECT_B, "t1", 9, 9);
    useFigmaFramePositionsStore.getState().clearProjectPositions(PROJECT_A);
    expect(selectProjectFigmaFramePositions(useFigmaFramePositionsStore.getState(), PROJECT_A)).toEqual([]);
    expect(selectProjectFigmaFramePositions(useFigmaFramePositionsStore.getState(), PROJECT_B)).toHaveLength(1);
  });

  test("positions are scoped per project (same tileId, different projects, no collision)", () => {
    useFigmaFramePositionsStore.getState().setPosition(PROJECT_A, "tile", 1, 1);
    useFigmaFramePositionsStore.getState().setPosition(PROJECT_B, "tile", 9, 9);
    expect(selectProjectFigmaFramePositions(useFigmaFramePositionsStore.getState(), PROJECT_A)).toEqual([
      { tileId: "tile", x: 1, y: 1 },
    ]);
    expect(selectProjectFigmaFramePositions(useFigmaFramePositionsStore.getState(), PROJECT_B)).toEqual([
      { tileId: "tile", x: 9, y: 9 },
    ]);
  });
});
