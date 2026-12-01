import {
  type DecodedFig,
  type FigColor,
  type FigNode,
  type FigPaint,
  type FigTransform,
  guidKey,
} from "./fig-decode.ts";

/** Command-tag → number of f32 args following the u8 tag in a commandsBlob. */
const CMD_ARGS: Record<number, number> = { 0: 0, 1: 2, 2: 2, 3: 4, 4: 6, 5: 0 };
/** Command-tag → SVG path verb. 0/5 close the current contour. */
const CMD_VERB: Record<number, string> = { 0: "Z", 1: "M", 2: "L", 3: "Q", 4: "C", 5: "Z" };

const IDENTITY: FigTransform = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };

const CONTAINER_TYPES = new Set(["FRAME", "GROUP", "COMPONENT", "COMPONENT_SET", "INSTANCE", "SECTION"]);

export interface PathBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Decode a Figma commandsBlob into an SVG path `d` string, collecting its local points. */
export function decodePath(bytes: Uint8Array, points: number[][]): string {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let o = 0;
  const parts: string[] = [];
  while (o < bytes.length) {
    const tag = bytes[o]!;
    const n = CMD_ARGS[tag];
    const verb = CMD_VERB[tag];
    if (n === undefined || verb === undefined || o + 1 + n * 4 > bytes.length) break;
    o += 1;
    const args: number[] = [];
    for (let i = 0; i < n; i++) {
      args.push(dv.getFloat32(o, true));
      o += 4;
    }
    for (let i = 0; i + 1 < args.length; i += 2) points.push([args[i]!, args[i + 1]!]);
    parts.push(n === 0 ? verb : `${verb}${args.map((x) => trim(x)).join(" ")}`);
  }
  return parts.join(" ");
}

/** Compose two affine transforms: apply `b` first, then `a` (a ∘ b). */
export function multiply(a: FigTransform, b: FigTransform): FigTransform {
  return {
    m00: a.m00 * b.m00 + a.m01 * b.m10,
    m01: a.m00 * b.m01 + a.m01 * b.m11,
    m02: a.m00 * b.m02 + a.m01 * b.m12 + a.m02,
    m10: a.m10 * b.m00 + a.m11 * b.m10,
    m11: a.m10 * b.m01 + a.m11 * b.m11,
    m12: a.m10 * b.m02 + a.m11 * b.m12 + a.m12,
  };
}

function apply(m: FigTransform, x: number, y: number): [number, number] {
  return [m.m00 * x + m.m01 * y + m.m02, m.m10 * x + m.m11 * y + m.m12];
}

/** Figma affine → SVG `matrix(a b c d e f)`. */
export function matrixAttr(m: FigTransform): string {
  return `matrix(${[m.m00, m.m10, m.m01, m.m11, m.m02, m.m12].map((x) => trim(x)).join(" ")})`;
}

function trim(x: number): string {
  return Number.isFinite(x) ? Number(x.toFixed(3)).toString() : "0";
}

function channel(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v * 255)));
}

function rgb(c: FigColor): string {
  return `rgb(${channel(c.r)},${channel(c.g)},${channel(c.b)})`;
}

/** First visible paint that produces pixels we can render as vector (not an image fill). */
function renderablePaint(paints?: FigPaint[]): FigPaint | undefined {
  return paints?.find((p) => p?.visible !== false && (p.type === "SOLID" || p.type === "GRADIENT_LINEAR"));
}

function invert(m: FigTransform): FigTransform | null {
  const det = m.m00 * m.m11 - m.m01 * m.m10;
  if (!det || !Number.isFinite(det)) return null;
  return {
    m00: m.m11 / det,
    m01: -m.m01 / det,
    m02: (m.m01 * m.m12 - m.m11 * m.m02) / det,
    m10: -m.m10 / det,
    m11: m.m00 / det,
    m12: (m.m10 * m.m02 - m.m00 * m.m12) / det,
  };
}

/** Emit `fill`/`fill-opacity` plus any gradient <defs> for a paint. */
function paintFill(paint: FigPaint, id: string): { fill: string; fillOpacity: number; def: string | null } {
  const layerOpacity = paint.opacity ?? 1;
  if (paint.type === "SOLID" && paint.color) {
    return { fill: rgb(paint.color), fillOpacity: layerOpacity * paint.color.a, def: null };
  }
  if (paint.type === "GRADIENT_LINEAR" && paint.stops?.length) {
    const inv = paint.transform ? invert(paint.transform) : null;
    const [x1, y1] = inv ? apply(inv, 0, 0) : [0, 0];
    const [x2, y2] = inv ? apply(inv, 1, 0) : [1, 0];
    const stops = paint.stops
      .map((s) => {
        const c = s.color ?? { r: 0, g: 0, b: 0, a: 1 };
        return `<stop offset="${trim(s.position ?? 0)}" stop-color="${rgb(c)}" stop-opacity="${trim(c.a)}"/>`;
      })
      .join("");
    const def = `<linearGradient id="${id}" gradientUnits="objectBoundingBox" x1="${trim(x1)}" y1="${trim(
      y1,
    )}" x2="${trim(x2)}" y2="${trim(y2)}">${stops}</linearGradient>`;
    return { fill: `url(#${id})`, fillOpacity: layerOpacity, def };
  }
  return { fill: "#000", fillOpacity: layerOpacity, def: null };
}

interface NodeRender {
  groups: string[];
  defs: string[];
  bounds: PathBounds | null;
}

/** True when a node has vector fill geometry backed by a renderable (non-image) paint. */
export function hasRenderableVector(node: FigNode): boolean {
  return !!(node.fillGeometry?.length && renderablePaint(node.fillPaints));
}

function renderNode(decoded: DecodedFig, node: FigNode, accum: FigTransform, idPrefix: string, out: NodeRender): void {
  const geoms = node.fillGeometry ?? [];
  const paint = renderablePaint(node.fillPaints);
  if (geoms.length && paint) {
    const localPoints: number[][] = [];
    const paths: string[] = [];
    for (const geom of geoms) {
      const blob = geom.commandsBlob !== undefined ? decoded.blobs[geom.commandsBlob] : undefined;
      if (!blob?.bytes) continue;
      const d = decodePath(blob.bytes, localPoints);
      if (!d) continue;
      const rule = geom.windingRule === "EVENODD" || geom.windingRule === "ODD" ? "evenodd" : "nonzero";
      paths.push(`<path d="${d}" fill-rule="${rule}"/>`);
    }
    if (paths.length) {
      const id = `${idPrefix}-g${out.groups.length}`;
      const { fill, fillOpacity, def } = paintFill(paint, id);
      if (def) out.defs.push(def);
      const opacity = node.opacity ?? 1;
      out.groups.push(
        `<g transform="${matrixAttr(accum)}" fill="${fill}" fill-opacity="${trim(fillOpacity)}"${
          opacity < 1 ? ` opacity="${trim(opacity)}"` : ""
        }>${paths.join("")}</g>`,
      );
      for (const pt of localPoints) {
        const [x, y] = apply(accum, pt[0] ?? 0, pt[1] ?? 0);
        if (!out.bounds) out.bounds = { minX: x, minY: y, maxX: x, maxY: y };
        else {
          out.bounds.minX = Math.min(out.bounds.minX, x);
          out.bounds.minY = Math.min(out.bounds.minY, y);
          out.bounds.maxX = Math.max(out.bounds.maxX, x);
          out.bounds.maxY = Math.max(out.bounds.maxY, y);
        }
      }
    }
  }
  for (const child of decoded.childrenByParent.get(guidKey(node.guid)) ?? []) {
    if (child.visible === false) continue;
    renderNode(decoded, child, multiply(accum, child.transform ?? IDENTITY), idPrefix, out);
  }
}

/**
 * Compose `node` and its descendants into a self-contained SVG, with `node` at
 * the origin (its own transform positions it in its parent, so it is dropped for
 * a standalone export). Coordinates are the node's local space; the viewBox is
 * the tight bounding box of all drawn paths. Returns null when nothing renders.
 */
export function composeNodeSvg(decoded: DecodedFig, node: FigNode, idPrefix = "v"): string | null {
  const out: NodeRender = { groups: [], defs: [], bounds: null };
  renderNode(decoded, node, IDENTITY, idPrefix, out);
  if (!out.groups.length || !out.bounds) return null;
  const { minX, minY, maxX, maxY } = out.bounds;
  const w = Math.max(maxX - minX, 1);
  const h = Math.max(maxY - minY, 1);
  const defs = out.defs.length ? `<defs>${out.defs.join("")}</defs>` : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${trim(minX)} ${trim(minY)} ${trim(w)} ${trim(h)}" ` +
    `width="${trim(w)}" height="${trim(h)}" fill="none">${defs}${out.groups.join("")}</svg>`
  );
}

const STANDALONE_TYPES = new Set(["VECTOR", "BOOLEAN_OPERATION"]);

/**
 * Nodes worth exporting as their own SVG: the outermost container whose subtree
 * holds renderable vectors (a `Logo` frame — the natural "navigate by name"
 * unit, not each inner glyph), plus any top-level standalone VECTOR that has no
 * such container ancestor. Shape fills like BRUSH swatches are intentionally
 * skipped.
 */
export function findVectorContainers(decoded: DecodedFig): FigNode[] {
  const picked: FigNode[] = [];
  const subtreeHasVector = new Map<string, boolean>();
  const compute = (node: FigNode): boolean => {
    const key = guidKey(node.guid);
    const cached = subtreeHasVector.get(key);
    if (cached !== undefined) return cached;
    let has = hasRenderableVector(node);
    for (const child of decoded.childrenByParent.get(key) ?? []) has = compute(child) || has;
    subtreeHasVector.set(key, has);
    return has;
  };
  const walk = (node: FigNode): void => {
    const type = node.type ?? "";
    if (CONTAINER_TYPES.has(type) && type !== "SECTION" && compute(node)) {
      picked.push(node);
      return; // outermost only — don't descend into nested vector containers
    }
    if (STANDALONE_TYPES.has(type) && hasRenderableVector(node)) {
      picked.push(node);
      return;
    }
    for (const child of decoded.childrenByParent.get(guidKey(node.guid)) ?? []) walk(child);
  };
  const roots = decoded.root
    ? (decoded.childrenByParent.get(guidKey(decoded.root.guid)) ?? [])
    : (decoded.childrenByParent.get("") ?? []);
  for (const canvas of roots) {
    for (const child of decoded.childrenByParent.get(guidKey(canvas.guid)) ?? []) walk(child);
  }
  return picked;
}
