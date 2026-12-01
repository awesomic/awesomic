import { Decompress as ZstdDecompress } from "fzstd";
import JSZip from "jszip";
import { compileSchema, decodeBinarySchema } from "kiwi-schema";
import { Inflate } from "pako";

const KIWI_PRELUDE = "fig-kiwi";
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;

// Guard against zip-bomb / runaway allocation when reading the PK-zip variant.
const MAX_CANVAS_BYTES = 512 * 1024 * 1024;
const MAX_IMAGE_BYTES = 128 * 1024 * 1024;
const MAX_IMAGES = 2000;

// Hard ceiling on a single decompressed fig-kiwi chunk (schema or message),
// enforced by aborting the inflate stream mid-decode. Independent of the
// compressed input so a tiny high-ratio chunk (DEFLATE ratio ≈ 1032:1)
// cannot allocate unbounded memory and OOM the shared parse worker.
const MAX_DECOMPRESSED_CHUNK_BYTES = 512 * 1024 * 1024;

export interface FigGuid {
  sessionID: number;
  localID: number;
}

/** 2×3 affine: x' = m00·x + m01·y + m02, y' = m10·x + m11·y + m12. */
export interface FigTransform {
  m00: number;
  m01: number;
  m02: number;
  m10: number;
  m11: number;
  m12: number;
}

/** Linear-light RGBA, each channel 0..1. */
export interface FigColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface FigPaint {
  type?: string;
  visible?: boolean;
  opacity?: number;
  color?: FigColor;
  stops?: Array<{ color?: FigColor; position?: number }>;
  transform?: FigTransform;
  image?: { hash?: Record<string, number> };
}

/** A fill/stroke path referencing its command stream by blob index. */
export interface FigGeometry {
  windingRule?: string;
  commandsBlob?: number;
}

export interface FigBlob {
  bytes?: Uint8Array;
}

export interface FigNode {
  type?: string;
  name?: string;
  guid?: FigGuid;
  parentIndex?: { guid?: FigGuid; position?: string };
  visible?: boolean;
  opacity?: number;
  size?: { x?: number; y?: number };
  transform?: FigTransform;
  fillPaints?: FigPaint[];
  strokePaints?: FigPaint[];
  fillGeometry?: FigGeometry[];
  strokeGeometry?: FigGeometry[];
  strokeWeight?: number;
  strokeAlign?: string;
  strokeJoin?: string;
}

export interface DecodedFig {
  nodes: FigNode[];
  /** DOCUMENT root node, if present. */
  root: FigNode | null;
  /** parent-guid-key → ordered child nodes. Root-level nodes live under "". */
  childrenByParent: Map<string, FigNode[]>;
  /** image content-hash (hex) → raw bytes, from the PK-zip `images/` dir. */
  imagesByHash: Map<string, Uint8Array>;
  /** Vector command streams, referenced by index from `FigGeometry.commandsBlob`. */
  blobs: FigBlob[];
}

export function guidKey(guid?: FigGuid): string {
  return guid ? `${guid.sessionID}:${guid.localID}` : "";
}

/** Figma stores an image fill's hash as an ordered byte map; render it as hex. */
export function hashToHex(hash?: Record<string, number>): string {
  if (!hash) return "";
  return Buffer.from(Object.values(hash)).toString("hex");
}

function isZstd(chunk: Uint8Array): boolean {
  return ZSTD_MAGIC.every((b, i) => chunk[i] === b);
}

function concatChunks(parts: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// raw-DEFLATE inflate that aborts once output passes `max`, so memory peaks at
// `max` + one pako output chunk rather than the full inflated payload.
function inflateRawCapped(chunk: Uint8Array, max: number): Uint8Array {
  const inflator = new Inflate({ raw: true });
  const parts: Uint8Array[] = [];
  let total = 0;
  inflator.onData = (part) => {
    total += part.length;
    if (total > max) throw new Error(`fig chunk inflated past ${max}-byte cap`);
    parts.push(part as Uint8Array);
  };
  inflator.push(chunk, true);
  if (inflator.err) throw new Error(`fig raw-inflate failed: ${inflator.msg || inflator.err}`);
  return concatChunks(parts, total);
}

// Window/content size a zstd frame declares in its header (RFC 8878 §3.1.1),
// or null when the bytes aren't a standard zstd frame we should size-guard.
// fzstd allocates a buffer of this size up front, before any output streams
// out, so the streaming cap below can't catch it — we reject here instead.
function zstdDeclaredWindowSize(dat: Uint8Array): number | null {
  if (dat.length < 6 || !isZstd(dat)) return null;
  const flg = dat[4] ?? 0;
  if (flg & 8) return null; // reserved bit set: let fzstd surface the error
  const singleSegment = (flg >> 5) & 1;
  const contentSizeFlag = flg >> 6;
  const dictIdFlag = flg & 3;
  if (!singleSegment) {
    const wd = dat[5] ?? 0;
    const base = 1 << (10 + (wd >> 3));
    return base + (base >> 3) * (wd & 7);
  }
  const pos = 6 - singleSegment + (dictIdFlag === 3 ? 4 : dictIdFlag);
  const fieldBytes = contentSizeFlag ? 1 << contentSizeFlag : singleSegment;
  let size = 0;
  for (let i = 0; i < fieldBytes; i++) size |= (dat[pos + i] ?? 0) << (i << 3);
  return size + (contentSizeFlag === 1 ? 256 : 0);
}

// zstd decompress with the same streaming byte cap as inflateRawCapped, plus an
// up-front window-size guard so a crafted header can't force a giant allocation
// before the streaming cap engages.
function zstdDecompressCapped(chunk: Uint8Array, max: number): Uint8Array {
  const declared = zstdDeclaredWindowSize(chunk);
  if (declared !== null && declared > max) {
    throw new Error(`fig chunk zstd window ${declared} exceeds ${max}-byte cap`);
  }
  const parts: Uint8Array[] = [];
  let total = 0;
  const stream = new ZstdDecompress((part) => {
    total += part.length;
    if (total > max) throw new Error(`fig chunk zstd-inflated past ${max}-byte cap`);
    parts.push(part);
  });
  stream.push(chunk, true);
  return concatChunks(parts, total);
}

/**
 * A fig-kiwi archive stores each chunk with its own compression: the schema
 * chunk is raw-DEFLATE, the data chunk is zstd. Branch on the zstd magic.
 * Both paths abort past `max` bytes so a decompression bomb can't OOM us.
 */
export function inflateChunk(chunk: Uint8Array, max = MAX_DECOMPRESSED_CHUNK_BYTES): Uint8Array {
  return isZstd(chunk) ? zstdDecompressCapped(chunk, max) : inflateRawCapped(chunk, max);
}

/**
 * Read a fig-kiwi container: 8-byte "fig-kiwi" prelude, u32 version (LE), then
 * repeated `[u32 size LE][bytes]` chunks. Returns the raw (still-compressed)
 * chunks in order — chunk 0 is the schema, chunk 1 is the message.
 */
export function parseKiwiArchive(bytes: Uint8Array): Uint8Array[] {
  const prelude = Buffer.from(bytes.subarray(0, KIWI_PRELUDE.length)).toString("latin1");
  if (prelude !== KIWI_PRELUDE) throw new Error(`not a fig-kiwi archive (prelude=${JSON.stringify(prelude)})`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12; // 8-byte prelude + u32 version
  const chunks: Uint8Array[] = [];
  while (offset + 4 <= bytes.length) {
    const size = view.getUint32(offset, true);
    offset += 4;
    if (size === 0 || offset + size > bytes.length) break;
    chunks.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  return chunks;
}

/** Decode the canvas (fig-kiwi) bytes into the raw node-change list and blobs. */
export function decodeCanvas(canvasBytes: Uint8Array): { nodes: FigNode[]; blobs: FigBlob[] } {
  const chunks = parseKiwiArchive(canvasBytes);
  const [schemaChunk, dataChunk] = chunks;
  if (!schemaChunk || !dataChunk) throw new Error(`fig-kiwi archive has ${chunks.length} chunk(s), expected >= 2`);
  const schema = compileSchema(decodeBinarySchema(inflateChunk(schemaChunk)));
  const message = (
    schema as unknown as { decodeMessage(b: Uint8Array): { nodeChanges?: FigNode[]; blobs?: FigBlob[] } }
  ).decodeMessage(inflateChunk(dataChunk));
  return { nodes: message.nodeChanges ?? [], blobs: message.blobs ?? [] };
}

/**
 * JSZip's StreamHelper — not in JSZip's .d.ts but part of the public API.
 * `pause()` halts the worker chain so no more chunks decompress. Same shape
 * used by binary-doc-extract.ts's capped string inflater.
 */
interface JsZipStreamHelper {
  on(event: "data", cb: (chunk: Uint8Array) => void): JsZipStreamHelper;
  on(event: "error", cb: (err: unknown) => void): JsZipStreamHelper;
  on(event: "end", cb: () => void): JsZipStreamHelper;
  resume(): JsZipStreamHelper;
  pause(): JsZipStreamHelper;
}

/**
 * Inflate a ZIP entry to bytes with a hard cap, aborting the JSZip worker
 * chain mid-stream once output passes `cap`. Returns null when the entry
 * blows the cap. `entry.async("uint8array")` — which this replaces —
 * allocated the entire inflated payload before any post-hoc size check
 * could fire, so a zip bomb OOM'd the worker regardless of the check.
 * Exported for a direct unit regression test.
 */
export function inflateEntryToUint8Capped(entry: JSZip.JSZipObject, cap: number): Promise<Uint8Array | null> {
  return new Promise((resolve) => {
    const parts: Uint8Array[] = [];
    let total = 0;
    let bailed = false;
    const helper = (entry as unknown as { internalStream(type: "uint8array"): JsZipStreamHelper }).internalStream(
      "uint8array",
    );
    helper
      .on("data", (chunk) => {
        if (bailed) return;
        total += chunk.length;
        if (total > cap) {
          parts.length = 0;
          bailed = true;
          try {
            helper.pause();
          } catch {
            // best-effort — the bailed flag still drops future chunks.
          }
          resolve(null);
          return;
        }
        parts.push(chunk);
      })
      .on("error", () => {
        if (bailed) return;
        bailed = true;
        resolve(null);
      })
      .on("end", () => {
        if (bailed) return;
        resolve(concatChunks(parts, total));
      })
      .resume();
  });
}

/**
 * Split a raw `.fig` into its canvas bytes and (for the PK-zip variant) the
 * embedded image blobs keyed by content hash. Modern Figma exports are a ZIP
 * containing `canvas.fig` + `images/<hash>`; older exports are a bare fig-kiwi
 * container with no separable rasters.
 */
export async function readFigContainer(
  raw: Uint8Array,
): Promise<{ canvasBytes: Uint8Array; imagesByHash: Map<string, Uint8Array> }> {
  const magic = Buffer.from(raw.subarray(0, 8)).toString("latin1");
  if (magic.startsWith(KIWI_PRELUDE)) {
    if (raw.byteLength > MAX_CANVAS_BYTES) throw new Error("fig-kiwi container exceeds size limit");
    return { canvasBytes: raw, imagesByHash: new Map() };
  }
  if (!magic.startsWith("PK")) {
    throw new Error(`unrecognised .fig container (magic=${JSON.stringify(magic.slice(0, 4))})`);
  }

  const zip = await JSZip.loadAsync(raw);
  const canvasEntry = zip.file("canvas.fig");
  if (!canvasEntry) throw new Error("PK-zip .fig has no canvas.fig entry");
  const canvasBytes = await inflateEntryToUint8Capped(canvasEntry, MAX_CANVAS_BYTES);
  if (!canvasBytes) throw new Error("canvas.fig exceeds size limit");

  const imagesByHash = new Map<string, Uint8Array>();
  const imageEntries = zip.file(/^images\//);
  for (const entry of imageEntries) {
    if (entry.dir) continue;
    if (imagesByHash.size >= MAX_IMAGES) break;
    const bytes = await inflateEntryToUint8Capped(entry, MAX_IMAGE_BYTES);
    if (!bytes || bytes.byteLength === 0) continue;
    const hash = entry.name.slice("images/".length);
    if (hash) imagesByHash.set(hash, bytes);
  }
  return { canvasBytes, imagesByHash };
}

export function buildNodeTree(nodes: FigNode[]): {
  root: FigNode | null;
  childrenByParent: Map<string, FigNode[]>;
} {
  const childrenByParent = new Map<string, FigNode[]>();
  let root: FigNode | null = null;
  for (const node of nodes) {
    if (node.type === "DOCUMENT") root = node;
    const parentKey = node.parentIndex ? guidKey(node.parentIndex.guid) : "";
    const siblings = childrenByParent.get(parentKey);
    if (siblings) siblings.push(node);
    else childrenByParent.set(parentKey, [node]);
  }
  for (const siblings of childrenByParent.values()) {
    siblings.sort((a, b) => String(a.parentIndex?.position ?? "").localeCompare(String(b.parentIndex?.position ?? "")));
  }
  return { root, childrenByParent };
}

/** Full decode: container → canvas nodes → tree + image blobs + vector blobs. */
export async function decodeFig(raw: Uint8Array): Promise<DecodedFig> {
  const { canvasBytes, imagesByHash } = await readFigContainer(raw);
  const { nodes, blobs } = decodeCanvas(canvasBytes);
  const { root, childrenByParent } = buildNodeTree(nodes);
  return { nodes, root, childrenByParent, imagesByHash, blobs };
}
