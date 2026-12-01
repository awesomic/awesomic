/**
 * Uploaded-font pipeline: parse a font's internal OpenType `name` table to
 * derive family/weight/style (filenames in real data are dirty), then build a
 * self-contained `fonts.css` whose `@font-face` rules embed the font bytes as
 * `data:` URLs so they survive the opaque-origin sandboxed preview iframe.
 *
 * Pure + testable. `workspace-seed.ts` wires it into the seed step.
 */

import { brotliDecompressSync, inflateSync } from "node:zlib";

export interface FontMeta {
  family: string;
  weight: number;
  style: "normal" | "italic";
  isVariable: boolean;
  weightRange?: { min: number; max: number };
}

export interface FontInput {
  meta: FontMeta;
  bytes: Uint8Array;
  mime: string;
}

export interface BuildFontsCssOptions {
  /** Cap total raw bytes embedded as data: URLs (base64 adds ~33% on top). */
  maxTotalEmbedBytes?: number;
}

export interface FontsManifest {
  families: Array<{
    family: string;
    weights: number[];
    styles: Array<"normal" | "italic">;
    variable: boolean;
    weightRange?: { min: number; max: number };
  }>;
}

const DEFAULT_MAX_TOTAL_EMBED_BYTES = 12 * 1024 * 1024;

const WEIGHT_BY_TOKEN: ReadonlyMap<string, number> = new Map([
  ["thin", 100],
  ["hairline", 100],
  ["extralight", 200],
  ["ultralight", 200],
  ["light", 300],
  ["book", 400],
  ["regular", 400],
  ["normal", 400],
  ["medium", 500],
  ["semibold", 600],
  ["demibold", 600],
  ["bold", 700],
  ["extrabold", 800],
  ["ultrabold", 800],
  ["black", 900],
  ["heavy", 900],
]);

const MIME_FORMAT: ReadonlyMap<string, string> = new Map([
  ["font/woff2", "woff2"],
  ["font/woff", "woff"],
  ["font/ttf", "truetype"],
  ["font/otf", "opentype"],
  ["application/font-woff", "woff"],
  ["application/x-font-ttf", "truetype"],
  ["application/x-font-otf", "opentype"],
]);

// Higher = preferred when the same family/weight/style ships in several formats.
const MIME_PREFERENCE: ReadonlyMap<string, number> = new Map([
  ["font/woff2", 4],
  ["font/woff", 3],
  ["font/otf", 2],
  ["font/ttf", 1],
]);

// ───────────────────────────── public API ─────────────────────────────

export function parseFontMeta(bytes: Uint8Array, filename: string): FontMeta {
  const raw = readSfntNames(bytes);
  const fromName = metaFromFilename(filename);
  if (!raw) return fromName;

  const family = raw.family && !isJunkFamily(raw.family) ? raw.family.trim() : fromName.family;
  const italic = raw.italic || /italic|oblique/i.test(raw.subfamily ?? "") || fromName.style === "italic";

  if (raw.weightRange) {
    return {
      family,
      weight: clampWeight((raw.weightRange.min + raw.weightRange.max) / 2),
      style: italic ? "italic" : "normal",
      isVariable: true,
      weightRange: raw.weightRange,
    };
  }

  // usWeightClass is authoritative only when it's a standard CSS step; real
  // foundry fonts (Cosmica) ship values like 741/838, so fall back to the
  // human-named weight in the subfamily / filename before trusting the raw value.
  const fileBase = stripExtension(basename(filename)).replace(SEED_UUID_PREFIX_RE, "");
  const weight = isStandardWeight(raw.usWeightClass)
    ? raw.usWeightClass
    : (weightFromToken(raw.subfamily ?? "") ??
      weightFromToken(fileBase) ??
      (raw.usWeightClass !== undefined ? snapWeight(raw.usWeightClass) : 400));

  return { family, weight: clampWeight(weight), style: italic ? "italic" : "normal", isVariable: false };
}

export function buildFontsCss(fonts: FontInput[], options: BuildFontsCssOptions = {}): string {
  const budget = options.maxTotalEmbedBytes ?? DEFAULT_MAX_TOTAL_EMBED_BYTES;
  const chosen = dedupeByFace(fonts);

  let used = 0;
  const blocks: string[] = [];
  for (const font of chosen) {
    if (used + font.bytes.byteLength > budget) {
      console.warn(
        `[fonts] skipping ${font.meta.family} ${describeFace(font.meta)} — embed budget ${budget} would be exceeded`,
      );
      continue;
    }
    used += font.bytes.byteLength;
    blocks.push(renderFontFace(font));
  }
  return blocks.join("\n\n");
}

export function buildFontsManifest(metas: FontMeta[]): FontsManifest {
  const byFamily = new Map<string, FontsManifest["families"][number]>();
  for (const meta of metas) {
    let entry = byFamily.get(meta.family);
    if (!entry) {
      entry = { family: meta.family, weights: [], styles: [], variable: false };
      byFamily.set(meta.family, entry);
    }
    if (!entry.weights.includes(meta.weight)) entry.weights.push(meta.weight);
    if (!entry.styles.includes(meta.style)) entry.styles.push(meta.style);
    if (meta.isVariable) {
      entry.variable = true;
      if (meta.weightRange) entry.weightRange = meta.weightRange;
    }
  }
  return { families: [...byFamily.values()] };
}

// ───────────────────────────── css rendering ─────────────────────────────

function renderFontFace(font: FontInput): string {
  const { meta } = font;
  const format = MIME_FORMAT.get(font.mime) ?? "woff2";
  const weight =
    meta.isVariable && meta.weightRange ? `${meta.weightRange.min} ${meta.weightRange.max}` : `${meta.weight}`;
  const base64 = Buffer.from(font.bytes).toString("base64");
  return [
    "@font-face {",
    `  font-family: "${cssEscape(meta.family)}";`,
    `  font-style: ${meta.style};`,
    `  font-weight: ${weight};`,
    "  font-display: swap;",
    `  src: url(data:${font.mime};base64,${base64}) format("${format}");`,
    "}",
  ].join("\n");
}

function dedupeByFace(fonts: FontInput[]): FontInput[] {
  const best = new Map<string, FontInput>();
  for (const font of fonts) {
    const key = faceKey(font.meta);
    const current = best.get(key);
    if (!current || mimeRank(font.mime) > mimeRank(current.mime)) best.set(key, font);
  }
  return [...best.values()];
}

function faceKey(meta: FontMeta): string {
  const weight = meta.isVariable && meta.weightRange ? `${meta.weightRange.min}-${meta.weightRange.max}` : meta.weight;
  return `${meta.family.toLowerCase()}|${weight}|${meta.style}`;
}

function mimeRank(mime: string): number {
  return MIME_PREFERENCE.get(mime) ?? 0;
}

function describeFace(meta: FontMeta): string {
  return `${meta.weight}${meta.style === "italic" ? " italic" : ""}`;
}

function cssEscape(value: string): string {
  return value.replace(/["\\]/g, "\\$&");
}

// ───────────────────────────── sfnt parsing ─────────────────────────────

interface SfntNames {
  family?: string;
  subfamily?: string;
  usWeightClass?: number;
  italic: boolean;
  weightRange?: { min: number; max: number };
}

function readSfntNames(bytes: Uint8Array): SfntNames | null {
  const tables = readSfntTables(bytes);
  if (!tables) return null;

  const nameTable = tables.get("name");
  const names = nameTable ? parseNameTable(nameTable) : [];
  const family = pickName(names, 16) ?? pickName(names, 1);
  const subfamily = pickName(names, 17) ?? pickName(names, 2);

  const os2 = tables.get("OS/2");
  const usWeightClass = os2 && os2.byteLength >= 6 ? readU16(os2, 4) : undefined;
  const italic = os2 && os2.byteLength >= 64 ? (readU16(os2, 62) & 0x01) === 0x01 : false;

  const fvar = tables.get("fvar");
  const weightRange = fvar ? parseFvarWeightRange(fvar) : undefined;

  if (!family && !subfamily && usWeightClass === undefined && !weightRange) return null;
  return { family, subfamily, usWeightClass, italic, weightRange };
}

// Webfonts (woff/woff2) from some foundries ship placeholder name tables
// ("Copyright …", "Not for desktop use") as an anti-piracy measure — the
// filename is the only trustworthy family signal in that case.
function isJunkFamily(family: string): boolean {
  return /copyright|all rights reserved|\breserved\b|©|\bnot for\b/i.test(family);
}

function isStandardWeight(weight: number | undefined): weight is number {
  return weight !== undefined && weight >= 100 && weight <= 900 && weight % 100 === 0;
}

function snapWeight(weight: number): number {
  return Math.min(900, Math.max(100, Math.round(weight / 100) * 100));
}

function readSfntTables(bytes: Uint8Array): Map<string, Uint8Array> | null {
  const tag = readTag(bytes, 0);
  if (tag === "wOFF") return readWoffTables(bytes);
  if (tag === "wOF2") return readWoff2Tables(bytes);
  if (tag === "ttcf") {
    if (bytes.byteLength < 16) return null;
    const firstOffset = readU32(bytes, 12);
    return readSfntDirectory(bytes, firstOffset);
  }
  // sfnt: 0x00010000 (ttf), 'OTTO' (cff), 'true', 'typ1'
  return readSfntDirectory(bytes, 0);
}

function readSfntDirectory(bytes: Uint8Array, base: number): Map<string, Uint8Array> | null {
  if (bytes.byteLength < base + 12) return null;
  const numTables = readU16(bytes, base + 4);
  const tables = new Map<string, Uint8Array>();
  for (let i = 0; i < numTables; i++) {
    const rec = base + 12 + i * 16;
    if (rec + 16 > bytes.byteLength) break;
    const name = readTag(bytes, rec);
    const offset = readU32(bytes, rec + 8);
    const length = readU32(bytes, rec + 12);
    if (offset + length > bytes.byteLength) continue;
    if (name === "name" || name === "OS/2" || name === "fvar") {
      tables.set(name, bytes.subarray(offset, offset + length));
    }
  }
  return tables;
}

function readWoffTables(bytes: Uint8Array): Map<string, Uint8Array> | null {
  if (bytes.byteLength < 44) return null;
  const numTables = readU16(bytes, 12);
  const tables = new Map<string, Uint8Array>();
  for (let i = 0; i < numTables; i++) {
    const rec = 44 + i * 20;
    if (rec + 20 > bytes.byteLength) break;
    const name = readTag(bytes, rec);
    const offset = readU32(bytes, rec + 4);
    const compLength = readU32(bytes, rec + 8);
    const origLength = readU32(bytes, rec + 12);
    if (offset + compLength > bytes.byteLength) continue;
    if (name !== "name" && name !== "OS/2" && name !== "fvar") continue;
    const raw = bytes.subarray(offset, offset + compLength);
    const data = compLength < origLength ? safeInflate(raw) : raw;
    if (data) tables.set(name, data);
  }
  return tables;
}

// WOFF2 known-table tags, indexed by the 6-bit flag value (spec table 2).
const WOFF2_KNOWN_TAGS = [
  "cmap",
  "head",
  "hhea",
  "hmtx",
  "maxp",
  "name",
  "OS/2",
  "post",
  "cvt ",
  "fpgm",
  "glyf",
  "loca",
  "prep",
  "CFF ",
  "VORG",
  "EBDT",
  "EBLC",
  "gasp",
  "hdmx",
  "kern",
  "LTSH",
  "PCLT",
  "VDMX",
  "vhea",
  "vmtx",
  "BASE",
  "GDEF",
  "GPOS",
  "GSUB",
  "EBSC",
  "JSTF",
  "MATH",
  "CBDT",
  "CBLC",
  "COLR",
  "CPAL",
  "SVG ",
  "sbix",
  "acnt",
  "avar",
  "bdat",
  "bloc",
  "bsln",
  "cvar",
  "fdsc",
  "feat",
  "fmtx",
  "fvar",
  "gvar",
  "hsty",
  "just",
  "lcar",
  "mort",
  "morx",
  "opbd",
  "prop",
  "trak",
  "Zapf",
  "Silf",
  "Glat",
  "Gloc",
  "Feat",
  "Sill",
];

function readWoff2Tables(bytes: Uint8Array): Map<string, Uint8Array> | null {
  if (bytes.byteLength < 48) return null;
  const numTables = readU16(bytes, 12);
  const totalCompressedSize = readU32(bytes, 20);

  let cursor = 48;
  const directory: Array<{ tag: string; length: number }> = [];
  for (let i = 0; i < numTables; i++) {
    if (cursor >= bytes.byteLength) return null;
    const flags = bytes[cursor++] as number;
    const tagIndex = flags & 0x3f;
    const transform = (flags >> 6) & 0x03;
    let tag: string;
    if (tagIndex === 0x3f) {
      tag = readTag(bytes, cursor);
      cursor += 4;
    } else {
      tag = WOFF2_KNOWN_TAGS[tagIndex] ?? "????";
    }
    const orig = readBase128(bytes, cursor);
    if (!orig) return null;
    cursor = orig.next;
    let streamLength = orig.value;
    const transformed = (tag === "glyf" || tag === "loca") && transform === 0;
    if (transformed) {
      const tl = readBase128(bytes, cursor);
      if (!tl) return null;
      cursor = tl.next;
      streamLength = tl.value;
    }
    directory.push({ tag, length: streamLength });
  }

  const compressed = bytes.subarray(cursor, cursor + totalCompressedSize);
  const stream = safeBrotli(compressed);
  if (!stream) return null;

  const tables = new Map<string, Uint8Array>();
  let offset = 0;
  for (const entry of directory) {
    if (offset + entry.length > stream.byteLength) break;
    if (entry.tag === "name" || entry.tag === "OS/2" || entry.tag === "fvar") {
      tables.set(entry.tag, stream.subarray(offset, offset + entry.length));
    }
    offset += entry.length;
  }
  return tables;
}

// ───────────────────────────── name table ─────────────────────────────

interface ParsedName {
  platformID: number;
  nameID: number;
  value: string;
}

function parseNameTable(table: Uint8Array): ParsedName[] {
  if (table.byteLength < 6) return [];
  const count = readU16(table, 2);
  const stringOffset = readU16(table, 4);
  const out: ParsedName[] = [];
  for (let i = 0; i < count; i++) {
    const rec = 6 + i * 12;
    if (rec + 12 > table.byteLength) break;
    const platformID = readU16(table, rec);
    const nameID = readU16(table, rec + 6);
    const length = readU16(table, rec + 8);
    const offset = stringOffset + readU16(table, rec + 10);
    if (offset + length > table.byteLength) continue;
    const raw = table.subarray(offset, offset + length);
    out.push({ platformID, nameID, value: decodeNameValue(platformID, raw) });
  }
  return out;
}

function decodeNameValue(platformID: number, raw: Uint8Array): string {
  // Windows (3) and Unicode (0) → UTF-16BE; Macintosh (1) → Latin-1 approx.
  if (platformID === 1) return new TextDecoder("latin1").decode(raw);
  return new TextDecoder("utf-16be").decode(raw);
}

function pickName(names: ParsedName[], nameID: number): string | undefined {
  const matches = names.filter((n) => n.nameID === nameID && n.value.trim().length > 0);
  if (matches.length === 0) return undefined;
  const windows = matches.find((n) => n.platformID === 3);
  return (windows ?? matches[0])?.value;
}

// ───────────────────────────── fvar ─────────────────────────────

function parseFvarWeightRange(fvar: Uint8Array): { min: number; max: number } | undefined {
  if (fvar.byteLength < 16) return undefined;
  const axesArrayOffset = readU16(fvar, 4);
  const axisCount = readU16(fvar, 8);
  const axisSize = readU16(fvar, 10);
  for (let i = 0; i < axisCount; i++) {
    const rec = axesArrayOffset + i * axisSize;
    if (rec + 20 > fvar.byteLength) break;
    if (readTag(fvar, rec) !== "wght") continue;
    const min = readFixed(fvar, rec + 4);
    const max = readFixed(fvar, rec + 12);
    return { min: clampWeight(Math.round(min)), max: clampWeight(Math.round(max)) };
  }
  return undefined;
}

// ───────────────────────────── filename fallback ─────────────────────────────

// Seeded font paths are `.studio/refs/project-files/{uuid}-{name}`; strip the
// uuid prefix so the filename fallback derives the family from the real name.
const SEED_UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i;

function metaFromFilename(filename: string): FontMeta {
  const base = stripExtension(basename(filename)).replace(SEED_UUID_PREFIX_RE, "");
  const cleaned = base
    .replace(/\([^)]*\)/g, " ")
    .replace(/[_]+/g, " ")
    .trim();
  const tokens = splitFaceTokens(cleaned);
  const style: "normal" | "italic" = tokens.some((t) => /^(italic|oblique)$/i.test(t)) ? "italic" : "normal";

  let weight = 400;
  const familyTokens: string[] = [];
  for (const token of tokens) {
    const normalized = token.toLowerCase().replace(/[^a-z]/g, "");
    if (normalized === "italic" || normalized === "oblique") continue;
    const tokenWeight = WEIGHT_BY_TOKEN.get(normalized);
    if (tokenWeight !== undefined) {
      weight = tokenWeight;
      continue;
    }
    familyTokens.push(token);
  }
  const family = titleCase(familyTokens.join(" ")) || titleCase(cleaned) || "Font";
  return { family, weight, style, isVariable: false };
}

function splitFaceTokens(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s-]+/)
    .filter(Boolean);
}

function weightFromToken(value: string): number | undefined {
  for (const token of splitFaceTokens(value)) {
    const normalized = token.toLowerCase().replace(/[^a-z]/g, "");
    const weight = WEIGHT_BY_TOKEN.get(normalized);
    if (weight !== undefined) return weight;
  }
  return undefined;
}

function titleCase(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function basename(path: string): string {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function stripExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

// ───────────────────────────── byte helpers ─────────────────────────────

function clampWeight(weight: number): number {
  if (!Number.isFinite(weight)) return 400;
  return Math.min(1000, Math.max(1, Math.round(weight)));
}

function readU16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] as number) << 8) | (bytes[offset + 1] as number);
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] as number) * 0x1000000 +
      ((bytes[offset + 1] as number) << 16) +
      ((bytes[offset + 2] as number) << 8) +
      (bytes[offset + 3] as number)) >>>
    0
  );
}

function readFixed(bytes: Uint8Array, offset: number): number {
  const raw = (readU16(bytes, offset) << 16) | readU16(bytes, offset + 2);
  return raw / 65536;
}

function readTag(bytes: Uint8Array, offset: number): string {
  if (offset + 4 > bytes.byteLength) return "";
  return String.fromCharCode(
    bytes[offset] as number,
    bytes[offset + 1] as number,
    bytes[offset + 2] as number,
    bytes[offset + 3] as number,
  );
}

function readBase128(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let cursor = offset;
  for (let i = 0; i < 5; i++) {
    if (cursor >= bytes.byteLength) return null;
    const byte = bytes[cursor++] as number;
    if (i === 0 && byte === 0x80) return null; // no leading zeros
    value = value * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) return { value, next: cursor };
  }
  return null;
}

function safeInflate(data: Uint8Array): Uint8Array | null {
  try {
    return new Uint8Array(inflateSync(data));
  } catch {
    return null;
  }
}

function safeBrotli(data: Uint8Array): Uint8Array | null {
  try {
    return new Uint8Array(brotliDecompressSync(data));
  } catch {
    return null;
  }
}
