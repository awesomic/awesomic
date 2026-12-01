/**
 * File-type allowlist for `file_folder` import uploads — UI mirror.
 *
 * Authoritative source: `worker-engine/src/imports/file-type-policy.ts`.
 * Kept in sync manually (verified by an UI-side parity test that asserts
 * the allowlist + reject reasons match).
 *
 * Why duplicate instead of import: the UI and worker are separate Bun
 * packages with no shared module. The list is small and stable; a copy +
 * sync test is cheaper than wiring a shared package for one constant.
 *
 * AGENTS.md § Large-file rule: registered in helpers-registry.md.
 */

export type FileFamily = "document" | "code" | "image";

export type RejectReason = "dangerous" | "archive" | "media" | "font" | "office_legacy" | "spreadsheet" | "unsupported";

const ALLOWED: ReadonlyMap<string, FileFamily> = new Map([
  [".md", "document"],
  [".mdx", "document"],
  [".txt", "document"],
  [".rtf", "document"],
  [".pdf", "document"],
  [".docx", "document"],
  [".pptx", "document"],
  [".ts", "code"],
  [".tsx", "code"],
  [".js", "code"],
  [".jsx", "code"],
  [".mjs", "code"],
  [".cjs", "code"],
  [".json", "code"],
  [".html", "code"],
  [".htm", "code"],
  [".css", "code"],
  [".scss", "code"],
  [".sass", "code"],
  [".less", "code"],
  [".yaml", "code"],
  [".yml", "code"],
  [".toml", "code"],
  [".xml", "code"],
  [".vue", "code"],
  [".svelte", "code"],
  [".astro", "code"],
  [".tex", "code"],
  [".png", "image"],
  [".jpg", "image"],
  [".jpeg", "image"],
  [".gif", "image"],
  [".webp", "image"],
  [".svg", "image"],
]);

const EXPLICIT_REJECTS: ReadonlyMap<string, RejectReason> = new Map([
  [".exe", "dangerous"],
  [".bat", "dangerous"],
  [".cmd", "dangerous"],
  [".com", "dangerous"],
  [".scr", "dangerous"],
  [".ps1", "dangerous"],
  [".sh", "dangerous"],
  [".bash", "dangerous"],
  [".zsh", "dangerous"],
  [".fish", "dangerous"],
  [".app", "dangerous"],
  [".dmg", "dangerous"],
  [".deb", "dangerous"],
  [".rpm", "dangerous"],
  [".msi", "dangerous"],
  [".pkg", "dangerous"],
  [".jar", "dangerous"],
  [".dll", "dangerous"],
  [".so", "dangerous"],
  [".dylib", "dangerous"],
  [".zip", "archive"],
  [".tar", "archive"],
  [".gz", "archive"],
  [".tgz", "archive"],
  [".bz2", "archive"],
  [".7z", "archive"],
  [".rar", "archive"],
  [".mp3", "media"],
  [".mp4", "media"],
  [".wav", "media"],
  [".ogg", "media"],
  [".flac", "media"],
  [".webm", "media"],
  [".mov", "media"],
  [".avi", "media"],
  [".mkv", "media"],
  [".m4a", "media"],
  [".m4v", "media"],
  [".woff", "font"],
  [".woff2", "font"],
  [".ttf", "font"],
  [".otf", "font"],
  [".eot", "font"],
  [".doc", "office_legacy"],
  [".ppt", "office_legacy"],
  [".xls", "spreadsheet"],
  [".xlsx", "spreadsheet"],
  [".csv", "spreadsheet"],
  [".numbers", "spreadsheet"],
]);

export function extensionOf(filename: string): string {
  const basename = filename.split("/").pop() ?? filename;
  const idx = basename.lastIndexOf(".");
  if (idx <= 0) return "";
  return basename.slice(idx).toLowerCase();
}

export type ClassifyResult =
  | { ok: true; family: FileFamily; ext: string }
  | { ok: false; reason: RejectReason; ext: string };

export function classifyFileForUpload(filename: string): ClassifyResult {
  const ext = extensionOf(filename);
  const family = ALLOWED.get(ext);
  if (family) return { ok: true, family, ext };
  const explicit = EXPLICIT_REJECTS.get(ext);
  if (explicit) return { ok: false, reason: explicit, ext };
  return { ok: false, reason: "unsupported", ext };
}

export function describeRejectReason(reason: RejectReason, ext: string): string {
  const visibleExt = ext || "(no extension)";
  switch (reason) {
    case "dangerous":
      return `${visibleExt} files aren't accepted — executables and scripts can't be processed safely.`;
    case "archive":
      return `${visibleExt} archives aren't accepted — please unzip and attach the files inside.`;
    case "media":
      return `${visibleExt} audio/video isn't supported yet — describe the content in the brief instead.`;
    case "font":
      return `${visibleExt} font files aren't readable as text.`;
    case "office_legacy":
      return `${visibleExt} legacy Office files aren't supported — re-save as .docx or .pptx.`;
    case "spreadsheet":
      return `${visibleExt} spreadsheets aren't supported yet — paste the relevant rows into a .md or .txt file.`;
    case "unsupported":
      return `${visibleExt} files aren't supported. See the list of accepted formats.`;
  }
}

export const SUPPORTED_FORMATS_HINT =
  "Supported: PDF, DOCX, PPTX, MD, TXT, RTF · code (TS/JS/HTML/CSS/JSON/YAML) · images (PNG/JPG/SVG/GIF/WebP). " +
  "Not accepted: executables, archives, audio/video, fonts, legacy .doc/.ppt, spreadsheets.";

export function allowedExtensions(): string[] {
  return [...ALLOWED.keys()];
}

export const FILE_INPUT_ACCEPT_ATTR = allowedExtensions().join(",");
