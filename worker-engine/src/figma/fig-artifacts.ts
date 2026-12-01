import { createHash } from "node:crypto";
import { type DecodedFig, type FigNode, guidKey, hashToHex } from "./fig-decode.ts";
import { composeNodeSvg, findVectorContainers } from "./fig-vector-svg.ts";

export interface ExtractedAsset {
  /** Content hash (hex) — the PK-zip `images/` filename for rasters, or a sha256 of the SVG. */
  hash: string;
  /** File name assigned to the extracted asset (e.g. `2105a542a2e9.png`, `Logo.svg`). */
  fileName: string;
  ext: "png" | "jpg" | "bin" | "svg";
  bytes: Uint8Array;
  /** For rasters: node names referencing the fill. For SVGs: the source node name. */
  usedBy: string[];
}

export interface FigArtifacts {
  indexMarkdown: string;
  structureJson: string;
  assets: ExtractedAsset[];
}

/** Sniff a raster signature from its leading bytes. */
export function imageExt(bytes: Uint8Array): ExtractedAsset["ext"] {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg";
  return "bin";
}

/** Map each image-fill hash to the node names that reference it. */
export function collectImageUsage(nodes: FigNode[]): Map<string, string[]> {
  const usage = new Map<string, string[]>();
  for (const node of nodes) {
    for (const paint of node.fillPaints ?? []) {
      if (paint?.type !== "IMAGE" || !paint.image?.hash) continue;
      const hex = hashToHex(paint.image.hash);
      if (!hex) continue;
      const names = usage.get(hex);
      if (names) names.push(node.name ?? "(unnamed)");
      else usage.set(hex, [node.name ?? "(unnamed)"]);
    }
  }
  return usage;
}

function nodeUsesImage(node: FigNode): boolean {
  return (node.fillPaints ?? []).some((paint) => paint?.type === "IMAGE");
}

/** Render the navigable name-tree (pages → frames → layers) as markdown. */
function renderTree(decoded: DecodedFig): string[] {
  const lines: string[] = [];
  const walk = (node: FigNode, depth: number): void => {
    const marker = nodeUsesImage(node) ? " [image]" : "";
    lines.push(`${"  ".repeat(depth)}- ${node.type ?? "?"}: ${node.name ?? "(unnamed)"}${marker}`);
    for (const child of decoded.childrenByParent.get(guidKey(node.guid)) ?? []) walk(child, depth + 1);
  };
  if (decoded.root) walk(decoded.root, 0);
  else for (const node of decoded.childrenByParent.get("") ?? []) walk(node, 0);
  return lines;
}

/** Turn a node name into a filesystem-safe stem, falling back to the type. */
function assetStem(node: FigNode): string {
  const raw = (node.name ?? node.type ?? "vector").trim();
  const safe = raw
    .replace(/[^\p{L}\p{N} _-]+/gu, "-")
    .replace(/\s+/g, " ")
    .trim();
  return safe || "vector";
}

/** Compose the vector containers into `.svg` assets, de-duped by content, uniquely named. */
export function collectVectorAssets(decoded: DecodedFig): ExtractedAsset[] {
  const assets: ExtractedAsset[] = [];
  const seenHashes = new Set<string>();
  const usedNames = new Set<string>();
  for (const node of findVectorContainers(decoded)) {
    const svg = composeNodeSvg(decoded, node);
    if (!svg) continue;
    const bytes = new TextEncoder().encode(svg);
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (seenHashes.has(hash)) continue;
    seenHashes.add(hash);
    let fileName = `${assetStem(node)}.svg`;
    for (let i = 2; usedNames.has(fileName); i++) fileName = `${assetStem(node)}-${i}.svg`;
    usedNames.add(fileName);
    assets.push({ hash, fileName, ext: "svg", bytes, usedBy: [node.name ?? "(unnamed)"] });
  }
  return assets;
}

/**
 * Turn a decoded `.fig` into the artifacts we persist as project_files: a
 * human/agent-navigable `figma-index.md`, a machine-readable `structure.json`,
 * the extracted raster assets with their node usage, and vector layers rebuilt
 * as ready-to-use SVGs.
 */
export function buildFigArtifacts(decoded: DecodedFig): FigArtifacts {
  const usage = collectImageUsage(decoded.nodes);

  const rasters: ExtractedAsset[] = [];
  for (const [hash, bytes] of decoded.imagesByHash) {
    const ext = imageExt(bytes);
    rasters.push({ hash, fileName: `${hash.slice(0, 12)}.${ext}`, ext, bytes, usedBy: usage.get(hash) ?? [] });
  }
  const vectors = collectVectorAssets(decoded);
  const assets = [...rasters, ...vectors];

  const lines: string[] = ["# Figma file index", "", "## Structure (pages → frames → layers)", ""];
  lines.push(...renderTree(decoded));
  lines.push("", "## Raster assets", "");
  if (rasters.length === 0) {
    lines.push("_No raster assets were embedded in this file._");
  }
  for (const asset of rasters) {
    const used = asset.usedBy.length ? ` — used by: ${asset.usedBy.join(", ")}` : " — (not referenced by a fill)";
    lines.push(`- \`${asset.fileName}\`${used}`);
  }
  lines.push("", "## Vector assets (SVG)", "");
  if (vectors.length === 0) {
    lines.push("_No vector layers were rebuilt from this file._");
  } else {
    lines.push("_Ready-to-use SVGs rebuilt from vector layers (logos, icons)._", "");
  }
  for (const asset of vectors) {
    lines.push(`- \`${asset.fileName}\` — from layer: ${asset.usedBy.join(", ")}`);
  }

  const pages = decoded.nodes.filter((n) => n.type === "CANVAS").map((n) => n.name ?? "(unnamed)");
  const structure = {
    pages,
    nodeCount: decoded.nodes.length,
    assets: assets.map((a) => ({ file: a.fileName, kind: a.ext === "svg" ? "vector" : "raster", usedBy: a.usedBy })),
  };

  return {
    indexMarkdown: lines.join("\n"),
    structureJson: JSON.stringify(structure, null, 2),
    assets,
  };
}
