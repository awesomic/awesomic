import { describe, expect, test } from "bun:test";
import { buildNodeTree, type DecodedFig, type FigNode } from "./fig-decode.ts";
import {
  composeNodeSvg,
  decodePath,
  findVectorContainers,
  hasRenderableVector,
  matrixAttr,
  multiply,
} from "./fig-vector-svg.ts";

/** Encode a Figma commandsBlob: repeated `[u8 tag][f32 LE args]`. */
function cmds(...ops: Array<[number, ...number[]]>): Uint8Array {
  const bytes: number[] = [];
  for (const [tag, ...args] of ops) {
    bytes.push(tag);
    for (const a of args) {
      const buf = new ArrayBuffer(4);
      new DataView(buf).setFloat32(0, a, true);
      bytes.push(...new Uint8Array(buf));
    }
  }
  return new Uint8Array(bytes);
}

function decoded(nodes: FigNode[], blobs: Array<{ bytes?: Uint8Array }>): DecodedFig {
  const { root, childrenByParent } = buildNodeTree(nodes);
  return { nodes, root, childrenByParent, imagesByHash: new Map(), blobs };
}

const IDENTITY = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };

describe("decodePath", () => {
  test("decodes move/line/close with args and collects points", () => {
    const points: number[][] = [];
    const d = decodePath(cmds([1, 0, 0], [2, 10, 0], [2, 10, 10], [0]), points);
    expect(d).toBe("M0 0 L10 0 L10 10 Z");
    expect(points).toEqual([
      [0, 0],
      [10, 0],
      [10, 10],
    ]);
  });

  test("decodes a cubic (tag 4, 6 args)", () => {
    const d = decodePath(cmds([1, 0, 0], [4, 1, 2, 3, 4, 5, 6]), []);
    expect(d).toBe("M0 0 C1 2 3 4 5 6");
  });

  test("stops cleanly on a truncated command rather than over-reading", () => {
    // tag 1 (MoveTo) needs 8 bytes of args but only 3 provided
    const d = decodePath(new Uint8Array([1, 0, 0, 0]), []);
    expect(d).toBe("");
  });
});

describe("multiply / matrixAttr", () => {
  test("identity is a no-op", () => {
    const m = { m00: 2, m01: 0, m02: 5, m10: 0, m11: 3, m12: 7 };
    expect(multiply(IDENTITY, m)).toEqual(m);
  });

  test("composes translations (apply b first, then a)", () => {
    const a = { ...IDENTITY, m02: 10 };
    const b = { ...IDENTITY, m12: 4 };
    expect(multiply(a, b)).toEqual({ m00: 1, m01: 0, m02: 10, m10: 0, m11: 1, m12: 4 });
  });

  test("emits SVG column-major matrix()", () => {
    expect(matrixAttr({ m00: 1, m01: 2, m02: 3, m10: 4, m11: 5, m12: 6 })).toBe("matrix(1 4 2 5 3 6)");
  });
});

const squareBlob = cmds([1, 0, 0], [2, 10, 0], [2, 10, 10], [2, 0, 10], [0]);

describe("composeNodeSvg", () => {
  test("renders a SOLID vector child into a tight-viewBox SVG", () => {
    const frame: FigNode = { type: "FRAME", name: "Logo", guid: { sessionID: 0, localID: 1 } };
    const vector: FigNode = {
      type: "VECTOR",
      name: "glyph",
      guid: { sessionID: 0, localID: 2 },
      parentIndex: { guid: frame.guid, position: "a" },
      transform: IDENTITY,
      fillGeometry: [{ windingRule: "NONZERO", commandsBlob: 0 }],
      fillPaints: [{ type: "SOLID", visible: true, opacity: 1, color: { r: 1, g: 0, b: 0, a: 1 } }],
    };
    const svg = composeNodeSvg(decoded([frame, vector], [{ bytes: squareBlob }]), frame);
    expect(svg).toContain('viewBox="0 0 10 10"');
    expect(svg).toContain("rgb(255,0,0)");
    expect(svg).toContain('fill-rule="nonzero"');
    expect(svg).toContain("M0 0 L10 0 L10 10 L0 10 Z");
  });

  test("applies an accumulated child transform to the viewBox", () => {
    const frame: FigNode = { type: "FRAME", name: "Logo", guid: { sessionID: 0, localID: 1 } };
    const vector: FigNode = {
      type: "VECTOR",
      guid: { sessionID: 0, localID: 2 },
      parentIndex: { guid: frame.guid, position: "a" },
      transform: { ...IDENTITY, m02: 100, m12: 50 },
      fillGeometry: [{ commandsBlob: 0 }],
      fillPaints: [{ type: "SOLID", color: { r: 0, g: 0, b: 0, a: 1 } }],
    };
    const svg = composeNodeSvg(decoded([frame, vector], [{ bytes: squareBlob }]), frame)!;
    expect(svg).toContain('viewBox="100 50 10 10"');
    expect(svg).toContain("matrix(1 0 0 1 100 50)");
  });

  test("emits a linearGradient def for GRADIENT_LINEAR fills", () => {
    const vector: FigNode = {
      type: "VECTOR",
      name: "mark",
      guid: { sessionID: 0, localID: 1 },
      fillGeometry: [{ commandsBlob: 0 }],
      fillPaints: [
        {
          type: "GRADIENT_LINEAR",
          transform: IDENTITY,
          stops: [
            { color: { r: 1, g: 1, b: 1, a: 0 }, position: 0 },
            { color: { r: 1, g: 1, b: 1, a: 1 }, position: 1 },
          ],
        },
      ],
    };
    const svg = composeNodeSvg(decoded([vector], [{ bytes: squareBlob }]), vector)!;
    expect(svg).toContain("<linearGradient");
    expect(svg).toContain("stop-opacity");
    expect(svg).toMatch(/fill="url\(#.+?\)"/);
  });

  test("returns null when nothing renders", () => {
    const empty: FigNode = { type: "FRAME", guid: { sessionID: 0, localID: 1 } };
    expect(composeNodeSvg(decoded([empty], []), empty)).toBeNull();
  });
});

describe("hasRenderableVector", () => {
  test("true for vector geometry with a solid paint", () => {
    expect(hasRenderableVector({ fillGeometry: [{ commandsBlob: 0 }], fillPaints: [{ type: "SOLID" }] })).toBe(true);
  });
  test("false for image-only fills", () => {
    expect(hasRenderableVector({ fillGeometry: [{ commandsBlob: 0 }], fillPaints: [{ type: "IMAGE" }] })).toBe(false);
  });
  test("false when there is no geometry", () => {
    expect(hasRenderableVector({ fillPaints: [{ type: "SOLID" }] })).toBe(false);
  });
});

describe("findVectorContainers", () => {
  test("picks the outermost container + standalone vectors, skips nested + brushes", () => {
    const solid = { type: "SOLID" as const };
    const nodes: FigNode[] = [
      { type: "DOCUMENT", guid: { sessionID: 0, localID: 0 } },
      {
        type: "CANVAS",
        name: "Page",
        guid: { sessionID: 0, localID: 1 },
        parentIndex: { guid: { sessionID: 0, localID: 0 }, position: "a" },
      },
      {
        type: "FRAME",
        name: "Logo",
        guid: { sessionID: 0, localID: 2 },
        parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "a" },
      },
      {
        type: "VECTOR",
        name: "glyph",
        guid: { sessionID: 0, localID: 3 },
        parentIndex: { guid: { sessionID: 0, localID: 2 }, position: "a" },
        fillGeometry: [{ commandsBlob: 0 }],
        fillPaints: [solid],
      },
      {
        type: "FRAME",
        name: "Inner",
        guid: { sessionID: 0, localID: 4 },
        parentIndex: { guid: { sessionID: 0, localID: 2 }, position: "b" },
      },
      {
        type: "VECTOR",
        name: "nested",
        guid: { sessionID: 0, localID: 5 },
        parentIndex: { guid: { sessionID: 0, localID: 4 }, position: "a" },
        fillGeometry: [{ commandsBlob: 0 }],
        fillPaints: [solid],
      },
      {
        type: "BRUSH",
        name: "swatch",
        guid: { sessionID: 0, localID: 6 },
        parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "b" },
        fillGeometry: [{ commandsBlob: 0 }],
        fillPaints: [solid],
      },
      {
        type: "VECTOR",
        name: "standalone",
        guid: { sessionID: 0, localID: 7 },
        parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "c" },
        fillGeometry: [{ commandsBlob: 0 }],
        fillPaints: [solid],
      },
    ];
    const names = findVectorContainers(decoded(nodes, [])).map((n) => n.name);
    expect(names).toEqual(["Logo", "standalone"]);
  });
});
