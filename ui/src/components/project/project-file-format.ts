import type { ProjectFile } from "@/api/files";
import { isHtmlProjectFile } from "../../lib/canvas-layout";
import { displayEmail } from "../../lib/display-email";

export function formatProjectFileDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const now = new Date();
  const sameYear = d.getUTCFullYear() === now.getUTCFullYear();
  return d.toLocaleDateString(
    undefined,
    sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" },
  );
}

export function formatProjectFileDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const datePart = d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  const timePart = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return `${datePart} at ${timePart}`;
}

export function formatProjectFileKind(file: ProjectFile): string {
  // ProjectFileKind is a narrow union (api/files.ts). Present the raw
  // enum value with a friendlier label — callers don't need to know the
  // internal token.
  switch (file.kind) {
    case "link":
      return "Link";
    case "video":
      return "Video";
    case "design_md":
      return "DESIGN.md";
    case "generated_artifact":
      return isHtmlFile(file) ? "HTML" : "File";
    default:
      return isHtmlFile(file) ? "HTML" : "File";
  }
}

export function formatProjectFileAddedBy(file: ProjectFile): string {
  if (file.uploadedByName) return file.uploadedByName;
  const uploadedByEmail = displayEmail(file.uploadedByEmail);
  if (uploadedByEmail) return uploadedByEmail;
  if (file.sourceTaskCreatedByName) return file.sourceTaskCreatedByName;
  const createdByEmail = displayEmail(file.sourceTaskCreatedByEmail);
  if (createdByEmail) return createdByEmail;
  if (file.kind === "generated_artifact" || file.sourceRunId) return "Awesomic generation";
  return "Unknown";
}

export function projectFileGenerationDisplayTitle(file: ProjectFile): string {
  const title = file.sourceTaskTitle?.trim() || file.sourceTaskBrief?.trim();
  if (title) return title;
  return file.name;
}

export function projectFileGenerationAuthor(file: ProjectFile): string {
  return file.sourceTaskCreatedByName ?? displayEmail(file.sourceTaskCreatedByEmail) ?? formatProjectFileAddedBy(file);
}

export function shortProjectFileId(id: string): string {
  return id.slice(0, 8);
}

export function isHtmlFile(file: ProjectFile): boolean {
  return isHtmlProjectFile(file) || file.mimeType === "text/html";
}

export function formatProjectFileBytes(size: number | string | null): string {
  const numeric = typeof size === "string" ? Number(size) : size;
  if (numeric === 0) return "0 B";
  if (!numeric || Number.isNaN(numeric) || numeric < 1) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let value = numeric;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[idx]}`;
}

/**
 * Total bytes across a project's files, for the list header's summary.
 *
 * `size_bytes` is a Postgres BIGINT and reaches the client as a string, so this
 * coerces per file rather than trusting the type. A file with no size — a
 * pending upload, an external link — contributes nothing rather than poisoning
 * the sum with NaN.
 */
export function sumProjectFileBytes(files: ReadonlyArray<{ sizeBytes: number | string | null }>): number {
  let total = 0;
  for (const file of files) {
    const numeric = typeof file.sizeBytes === "string" ? Number(file.sizeBytes) : file.sizeBytes;
    if (typeof numeric !== "number" || !Number.isFinite(numeric) || numeric < 0) continue;
    total += numeric;
  }
  return total;
}
