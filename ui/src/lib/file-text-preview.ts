import type { ProjectFile } from "@/api/files";

const TEXT_EXTENSIONS = new Set([
  "css",
  "csv",
  "html",
  "htm",
  "js",
  "json",
  "jsx",
  "md",
  "markdown",
  "svg",
  "ts",
  "tsx",
  "txt",
  "xml",
  "yaml",
  "yml",
]);

const APPLICATION_TEXT_MIME_TYPES = new Set([
  "application/javascript",
  "application/json",
  "application/ld+json",
  "application/typescript",
  "application/xml",
  "application/x-javascript",
  "application/x-typescript",
  "image/svg+xml",
]);

const LANGUAGE_BY_EXTENSION = new Map<string, string>([
  ["css", "css"],
  ["csv", "csv"],
  ["html", "html"],
  ["htm", "html"],
  ["js", "javascript"],
  ["json", "json"],
  ["jsx", "javascript"],
  ["md", "markdown"],
  ["markdown", "markdown"],
  ["svg", "xml"],
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["xml", "xml"],
  ["yaml", "yaml"],
  ["yml", "yaml"],
]);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > -1 ? name.slice(dot + 1).toLowerCase() : "";
}

export function isMonacoTextFile(file: ProjectFile): boolean {
  if (!file.storagePath || file.kind === "design_md" || file.kind === "generated_artifact") return false;
  const mime = file.mimeType?.toLowerCase() ?? "";
  if (mime === "text/html") return false;
  if (mime.startsWith("text/")) return true;
  if (APPLICATION_TEXT_MIME_TYPES.has(mime)) return true;
  return TEXT_EXTENSIONS.has(extensionOf(file.name));
}

export function isPdfProjectFile(file: ProjectFile): boolean {
  if (!file.storagePath || file.kind === "design_md" || file.kind === "generated_artifact") return false;
  const mime = (file.mimeType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  return mime === "application/pdf" || extensionOf(file.name) === "pdf";
}

export function languageForTextFile(file: ProjectFile): string {
  const ext = extensionOf(file.name);
  if (LANGUAGE_BY_EXTENSION.has(ext)) return LANGUAGE_BY_EXTENSION.get(ext) ?? "plaintext";
  const mime = file.mimeType?.toLowerCase() ?? "";
  if (mime.includes("json")) return "json";
  if (mime.includes("javascript")) return "javascript";
  if (mime.includes("typescript")) return "typescript";
  if (mime.includes("xml") || mime.includes("svg")) return "xml";
  if (mime.includes("markdown")) return "markdown";
  if (mime.includes("css")) return "css";
  return "plaintext";
}
