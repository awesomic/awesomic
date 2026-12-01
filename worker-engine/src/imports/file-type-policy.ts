/**
 * File-type allowlist for `file_folder` import uploads.
 *
 * Strict allowlist: only accept extensions we can usefully process today.
 * Unknown formats are rejected with a typed reason so the UI surfaces a
 * clear message and the server can't be tricked into accepting executables,
 * archives, fonts, or anything else with no parser.
 *
 * Mirror module on the UI: `ui/src/lib/file-type-policy.ts`. Keep the two
 * lists in sync — the worker is the authoritative validator (the UI hint
 * is a UX courtesy, not a security boundary).
 *
 * SCOPE: extension-based. A file renamed `malware.exe` → `notes.txt` would
 * pass this gate. The defence-in-depth layers that contain that risk are:
 *   - 20 MB per-file upload cap + 25 MB uncompressed-text cap on binary
 *     docs (no DoS surface)
 *   - read-time parser-by-extension (no execution; mismatch just fails to
 *     parse and surfaces "unparseable" to the agent)
 *   - imports are scoped to the uploading task's owner — never publicly
 *     served, never executed, never piped to a shell
 * Magic-byte sniffing is a future enhancement (Codex review #10 medium #1)
 * that would close the rename bypass; deferred because the practical risk
 * is bounded by the layers above and a sniffing dependency adds cold-path
 * weight to the upload route.
 *
 * AGENTS.md § Large-file rule: registered in helpers-registry.md.
 */

/** What the agent will be able to do with the file. */
export type FileFamily = "document" | "code" | "image";

/** Why a file was rejected. Strings double as toast i18n keys. */
export type RejectReason =
  | "dangerous" //  executables / scripts — security boundary
  | "archive" //   .zip / .tar / .gz / .7z / .rar — would need unpack first
  | "media" //     audio / video — no parser; future video transcript ingest
  | "font" //      .woff / .ttf — binary, not useful as text
  | "office_legacy" // .doc / .ppt — only modern OOXML supported
  | "spreadsheet" //  .xls / .xlsx — no table parser yet
  | "unsupported"; //  anything else — covers unknown extensions and no-extension files

/**
 * Allowed extensions and the family the agent will treat them as.
 * Lowercase keys, leading dot.
 */
const ALLOWED: ReadonlyMap<string, FileFamily> = new Map([
  // Documents (extracted text or read as utf-8)
  [".md", "document"],
  [".mdx", "document"],
  [".txt", "document"],
  [".rtf", "document"],
  [".pdf", "document"],
  [".docx", "document"],
  [".pptx", "document"],
  // Code / markup / styling / data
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
  // Images — agent reasons from the filename (vision in v2; see PR description)
  [".png", "image"],
  [".jpg", "image"],
  [".jpeg", "image"],
  [".gif", "image"],
  [".webp", "image"],
  [".svg", "image"],
]);

/**
 * Explicit rejects with a typed reason — used for clearer messaging than
 * a generic "unsupported". Lowercase keys, leading dot. Anything not in
 * either map and not in ALLOWED falls through to `unsupported`.
 */
const EXPLICIT_REJECTS: ReadonlyMap<string, RejectReason> = new Map([
  // Executables / scripts (security boundary — never accept)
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
  // Archives (need unpack — refuse, ask user to unzip)
  [".zip", "archive"],
  [".tar", "archive"],
  [".gz", "archive"],
  [".tgz", "archive"],
  [".bz2", "archive"],
  [".7z", "archive"],
  [".rar", "archive"],
  // Audio / video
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
  // Fonts
  [".woff", "font"],
  [".woff2", "font"],
  [".ttf", "font"],
  [".otf", "font"],
  [".eot", "font"],
  // Legacy Office binary formats
  [".doc", "office_legacy"],
  [".ppt", "office_legacy"],
  // Spreadsheets — modern .xlsx isn't allowed yet either
  [".xls", "spreadsheet"],
  [".xlsx", "spreadsheet"],
  [".csv", "spreadsheet"],
  [".numbers", "spreadsheet"],
]);

/** Lowercased extension including leading dot, or empty string if none. */
export function extensionOf(filename: string): string {
  const basename = filename.split("/").pop() ?? filename;
  const idx = basename.lastIndexOf(".");
  if (idx <= 0) return ""; // .hiddenfile and "noext" both → ""
  return basename.slice(idx).toLowerCase();
}

export type ClassifyResult =
  | { ok: true; family: FileFamily; ext: string }
  | { ok: false; reason: RejectReason; ext: string };

/**
 * Classify a filename for upload eligibility. Pure, no IO.
 *
 * - Returns `{ok: true, family}` for allowed types.
 * - Returns `{ok: false, reason}` with a typed rejection category for the
 *   common bad-but-named cases (executables, archives, media, fonts,
 *   legacy Office, spreadsheets), or `"unsupported"` for anything else
 *   (including no-extension files).
 */
export function classifyFileForUpload(filename: string): ClassifyResult {
  const ext = extensionOf(filename);
  const family = ALLOWED.get(ext);
  if (family) return { ok: true, family, ext };
  const explicit = EXPLICIT_REJECTS.get(ext);
  if (explicit) return { ok: false, reason: explicit, ext };
  return { ok: false, reason: "unsupported", ext };
}

/**
 * Render a one-line user-facing message for a rejection reason. Used by
 * both the UI (toast/inline error) and the API error response so the user
 * sees the same wording whether they're rejected client-side or server-side.
 */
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

/**
 * The supported-format hint shown in modals. Short enough to fit a single
 * line under the picker; ordered by most-common-first.
 */
export const SUPPORTED_FORMATS_HINT =
  "Supported: PDF, DOCX, PPTX, MD, TXT, RTF · code (TS/JS/HTML/CSS/JSON/YAML) · images (PNG/JPG/SVG/GIF/WebP). " +
  "Not accepted: executables, archives, audio/video, fonts, legacy .doc/.ppt, spreadsheets.";

/**
 * Snapshot of allowed extensions for tests + UI checks. Kept as a function
 * rather than exposing the live `ALLOWED` map so the array is immutable
 * for callers without an extra `as const`.
 */
export function allowedExtensions(): string[] {
  return [...ALLOWED.keys()];
}

/**
 * Build a comma-separated `accept=""` attribute value for `<input type="file">`.
 * Ordered to match the SUPPORTED_FORMATS_HINT priority so the picker's
 * filter dropdown reads naturally.
 */
export const FILE_INPUT_ACCEPT_ATTR = allowedExtensions().join(",");
