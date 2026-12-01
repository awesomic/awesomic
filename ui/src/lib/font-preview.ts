interface FontPreviewFile {
  kind: string;
  name: string;
  mimeType: string | null;
  storagePath?: string | null;
}

interface FontPreviewMeta {
  family: string;
  face: string;
  weight: number;
  style: "normal" | "italic";
}

const FONT_EXTENSIONS = new Set(["otf", "ttf", "woff", "woff2"]);
const FONT_MIME_TYPES = new Set([
  "application/font-woff",
  "application/font-woff2",
  "application/octet-stream",
  "application/vnd.ms-fontobject",
  "application/x-font-opentype",
  "application/x-font-ttf",
  "application/x-font-woff",
  "application/x-font-woff2",
  "font/otf",
  "font/sfnt",
  "font/ttf",
  "font/woff",
  "font/woff2",
]);

const WEIGHT_BY_TOKEN = new Map<string, number>([
  ["thin", 100],
  ["extralight", 200],
  ["ultralight", 200],
  ["light", 300],
  ["book", 350],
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

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > -1 ? name.slice(dot + 1).toLowerCase() : "";
}

function baseName(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > -1 ? name.slice(0, dot) : name;
}

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function splitCompactFace(value: string): string[] {
  return value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/\s+/)
    .filter(Boolean);
}

function toTitleWords(value: string): string {
  return splitCompactFace(value)
    .join(" ")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function isFontFile(file: FontPreviewFile): boolean {
  if (file.kind !== "file") return false;
  const extension = extensionOf(file.name);
  const mime = (file.mimeType ?? "").toLowerCase();
  if (FONT_EXTENSIONS.has(extension)) return true;
  return FONT_MIME_TYPES.has(mime) && mime !== "application/octet-stream";
}

export function isStoredFontFile(file: FontPreviewFile): boolean {
  return isFontFile(file) && Boolean(file.storagePath);
}

export function getFontPreviewMeta(name: string): FontPreviewMeta {
  const cleaned = baseName(name).replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  const parts = cleaned.split(" ").filter(Boolean);
  const rawFace = parts.length > 1 ? (parts.at(-1) ?? "Regular") : "Regular";
  const familyParts = parts.length > 1 ? parts.slice(0, -1) : parts;
  const faceTokens = splitCompactFace(rawFace);
  const normalizedFace = normalizeToken(rawFace).replace(/italic$/, "");
  const weight = WEIGHT_BY_TOKEN.get(normalizedFace) ?? 400;
  const style =
    /italic$/i.test(rawFace) || faceTokens.some((part) => normalizeToken(part) === "italic") ? "italic" : "normal";
  const face = toTitleWords(rawFace) || "Regular";
  const family = toTitleWords(familyParts.join(" ")) || toTitleWords(cleaned) || "Font";

  return { family, face, weight, style };
}
