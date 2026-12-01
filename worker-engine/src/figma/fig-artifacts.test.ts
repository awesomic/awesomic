import { describe, expect, test } from "bun:test";
import { buildFigArtifacts, collectImageUsage, imageExt } from "./fig-artifacts.ts";
import type { DecodedFig, FigNode } from "./fig-decode.ts";
import { guidKey } from "./fig-decode.ts";

describe("imageExt", () => {
  test("sniffs png / jpg / bin from leading bytes", () => {
    expect(imageExt(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe("png");
    expect(imageExt(new Uint8Array([0xff, 0xd8, 0xff]))).toBe("jpg");
    expect(imageExt(new Uint8Array([0x00, 0x01]))).toBe("bin");
  });
});

describe("collectImageUsage", () => {
  test("maps image-fill hashes to referencing node names", () => {
    const nodes: FigNode[] = [
      { name: "Logo", fillPaints: [{ type: "IMAGE", image: { hash: { "0": 0xab, "1": 0xcd } } }] },
      { name: "Hero", fillPaints: [{ type: "IMAGE", image: { hash: { "0": 0xab, "1": 0xcd } } }] },
      { name: "Solid", fillPaints: [{ type: "SOLID" }] },
    ];
    const usage = collectImageUsage(nodes);
    expect(usage.get("abcd")).toEqual(["Logo", "Hero"]);
    expect(usage.size).toBe(1);
  });
});

function decodedFixture(): DecodedFig {
  const root: FigNode = { type: "DOCUMENT", name: "Document", guid: { sessionID: 0, localID: 0 } };
  const canvas: FigNode = {
    type: "CANVAS",
    name: "Brand",
    guid: { sessionID: 0, localID: 1 },
    parentIndex: { guid: { sessionID: 0, localID: 0 } },
  };
  const logo: FigNode = {
    type: "RECTANGLE",
    name: "Logo",
    guid: { sessionID: 0, localID: 2 },
    parentIndex: { guid: { sessionID: 0, localID: 1 } },
    fillPaints: [{ type: "IMAGE", image: { hash: { "0": 0xab, "1": 0xcd } } }],
  };
  const nodes = [root, canvas, logo];
  const childrenByParent = new Map<string, FigNode[]>([
    [guidKey(root.guid), [canvas]],
    [guidKey(canvas.guid), [logo]],
  ]);
  const imagesByHash = new Map<string, Uint8Array>([["abcd", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])]]);
  return { nodes, root, childrenByParent, imagesByHash, blobs: [] };
}

describe("buildFigArtifacts", () => {
  test("derives assets with hash-prefixed png names and usage", () => {
    const { assets } = buildFigArtifacts(decodedFixture());
    expect(assets).toHaveLength(1);
    expect(assets[0]!.fileName).toBe("abcd.png");
    expect(assets[0]!.ext).toBe("png");
    expect(assets[0]!.usedBy).toEqual(["Logo"]);
  });

  test("index markdown renders the tree and flags image nodes", () => {
    const { indexMarkdown } = buildFigArtifacts(decodedFixture());
    expect(indexMarkdown).toContain("# Figma file index");
    expect(indexMarkdown).toContain("- DOCUMENT: Document");
    expect(indexMarkdown).toContain("  - CANVAS: Brand");
    expect(indexMarkdown).toContain("- RECTANGLE: Logo [image]");
    expect(indexMarkdown).toContain("`abcd.png` — used by: Logo");
  });

  test("structure json lists canvases, node count, and asset usage", () => {
    const { structureJson } = buildFigArtifacts(decodedFixture());
    const parsed = JSON.parse(structureJson) as {
      pages: string[];
      nodeCount: number;
      assets: { file: string; kind: string; usedBy: string[] }[];
    };
    expect(parsed.pages).toEqual(["Brand"]);
    expect(parsed.nodeCount).toBe(3);
    expect(parsed.assets).toEqual([{ file: "abcd.png", kind: "raster", usedBy: ["Logo"] }]);
  });

  test("rebuilds vector layers as named SVG assets", () => {
    const canvas: FigNode = { type: "CANVAS", name: "Brand", guid: { sessionID: 0, localID: 1 } };
    const frame: FigNode = {
      type: "FRAME",
      name: "Logo",
      guid: { sessionID: 0, localID: 2 },
      parentIndex: { guid: canvas.guid, position: "a" },
    };
    const vector: FigNode = {
      type: "VECTOR",
      name: "glyph",
      guid: { sessionID: 0, localID: 3 },
      parentIndex: { guid: frame.guid, position: "a" },
      fillGeometry: [{ windingRule: "NONZERO", commandsBlob: 0 }],
      fillPaints: [{ type: "SOLID", color: { r: 0, g: 0, b: 0, a: 1 } }],
    };
    const doc: FigNode = { type: "DOCUMENT", guid: { sessionID: 0, localID: 0 } };
    const nodes = [doc, { ...canvas, parentIndex: { guid: doc.guid, position: "a" } }, frame, vector];
    const childrenByParent = new Map<string, FigNode[]>([
      [guidKey(doc.guid), [canvas]],
      [guidKey(canvas.guid), [frame]],
      [guidKey(frame.guid), [vector]],
    ]);
    const square = new Uint8Array(
      [[1, 0, 0], [2, 8, 0], [2, 8, 8], [0]].flatMap(([tag, ...args]) => {
        const out = [tag!];
        for (const a of args) {
          const buf = new ArrayBuffer(4);
          new DataView(buf).setFloat32(0, a, true);
          out.push(...new Uint8Array(buf));
        }
        return out;
      }),
    );
    const decoded: DecodedFig = {
      nodes,
      root: doc,
      childrenByParent,
      imagesByHash: new Map(),
      blobs: [{ bytes: square }],
    };
    const { assets, indexMarkdown } = buildFigArtifacts(decoded);
    const svg = assets.find((a) => a.ext === "svg");
    expect(svg?.fileName).toBe("Logo.svg");
    expect(svg?.usedBy).toEqual(["Logo"]);
    expect(new TextDecoder().decode(svg!.bytes)).toContain("<svg");
    expect(indexMarkdown).toContain("## Vector assets (SVG)");
    expect(indexMarkdown).toContain("`Logo.svg` — from layer: Logo");
  });

  test("notes when no raster assets are embedded", () => {
    const empty: DecodedFig = {
      nodes: [],
      root: null,
      childrenByParent: new Map(),
      imagesByHash: new Map(),
      blobs: [],
    };
    const { indexMarkdown, assets } = buildFigArtifacts(empty);
    expect(assets).toHaveLength(0);
    expect(indexMarkdown).toContain("_No raster assets were embedded in this file._");
  });
});
