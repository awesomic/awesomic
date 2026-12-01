/**
 * ImportChip — Feature 08, Req 1.3.
 *
 * One chip per attached import, rendered as a small preview tile: a
 * type-aware thumbnail (image / code / document / folder / web glyph) plus
 * the import summary, with an × that fades in on hover to remove it.
 *
 * `readOnly` hides the × entirely on informational chips where removing
 * the row would not undo the already-submitted import context.
 *
 * Status states (F13):
 *   - row.status === "pending" → spinner replaces the ×; the chip is in
 *     transit and removing it now would race the server's transition.
 *   - row.status === "failed"  → warning thumbnail + statusMessage as title;
 *     × stays visible so the user can drop the chip and retry.
 *   - row.status === "ready"   → thumbnail + hover-×.
 */

import { FileCode, FileText, Folder, Globe, ImageIcon, Loader2 } from "lucide-react";
import type { ComponentType } from "react";
import type { ImportRow } from "../../api/imports";
import { classifyFileForUpload } from "../../lib/file-type-policy";
import { summarizeImport } from "../../lib/imports-helpers";
import { ExclamationTriangleIcon, XMarkIcon } from "../icons";
import { cn } from "../ui/cn";

export interface ImportChipProps {
  row: ImportRow;
  pending?: boolean;
  onRemove: (importId: string) => void;
  className?: string;
  /** When true, the × button is omitted and the chip is purely informational. */
  readOnly?: boolean;
  /** Object-URL preview for single-image chips — rendered as the thumbnail. */
  previewUrl?: string | null;
}

type IconComponent = ComponentType<{ className?: string }>;

/** Pick a thumbnail glyph from the import type + (for files) the extension. */
function thumbnailIcon(row: ImportRow): IconComponent {
  if (row.type === "web_grab") return Globe;
  if (row.type === "file_folder") {
    const files = Array.isArray(row.payload.files) ? (row.payload.files as { path: string }[]) : [];
    if (files.length > 1) return Folder;
    const path = files[0]?.path ?? row.label;
    const classification = classifyFileForUpload(path);
    if (classification.ok) {
      if (classification.family === "image") return ImageIcon;
      if (classification.family === "code") return FileCode;
    }
    return FileText;
  }
  return FileText;
}

export function ImportChip({ row, pending, onRemove, className, readOnly, previewUrl }: ImportChipProps) {
  const label = summarizeImport(row);
  const isPending = pending === true || row.status === "pending";
  const isFailed = row.status === "failed";
  const tooltip = isFailed && row.statusMessage ? `${label} — ${row.statusMessage}` : label;
  const Thumb = thumbnailIcon(row);
  const showImage = !isFailed && !!previewUrl;

  return (
    <span
      className={cn(
        "group inline-flex items-center gap-1.5 rounded-md border border-border bg-muted py-1 pl-1 pr-2 text-xs text-muted-foreground",
        isFailed && "border-destructive/50 text-destructive",
        className,
      )}
      title={tooltip}
    >
      {showImage ? (
        <img
          src={previewUrl ?? undefined}
          alt=""
          aria-hidden="true"
          className="size-7 shrink-0 rounded border border-border/60 object-cover"
        />
      ) : (
        <span
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded bg-background text-muted-foreground",
            isFailed && "text-destructive",
          )}
        >
          {isFailed ? <ExclamationTriangleIcon className="size-3.5" /> : <Thumb className="size-3.5" />}
        </span>
      )}
      <span className="max-w-[180px] truncate">{label}</span>
      {isPending ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin" />
      ) : readOnly ? null : (
        <button
          type="button"
          aria-label={`Remove import ${row.label}`}
          onClick={() => onRemove(row.id)}
          className={cn(
            "shrink-0 rounded text-muted-foreground transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none",
            isFailed ? "text-destructive opacity-100" : "opacity-0 group-hover:opacity-100",
          )}
        >
          <XMarkIcon className="size-3.5" />
        </button>
      )}
    </span>
  );
}
