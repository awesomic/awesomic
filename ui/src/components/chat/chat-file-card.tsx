import { cva } from "class-variance-authority";
import type { ReactElement, ReactNode } from "react";
import { FileDocIcon, FileGenericIcon, FileImageIcon, FileVideoIcon, TrashIcon } from "../icons";

/**
 * The one file row both chats draw: kind icon, name, a `kind · size` line, and trailing actions.
 * Agent file writes and files shared in a Talent chat look the same.
 */

const SIZE_UNITS = ["B", "KB", "MB", "GB"];

function formatSize(bytes: number): string {
  let unit = 0;
  let value = bytes;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${SIZE_UNITS[unit]}`;
}

export function fileKindLabel(mime: string, deleted: boolean): string {
  if (deleted) return "deleted";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime === "text/html") return "page";
  if (mime === "text/markdown") return "doc";
  if (mime === "application/json") return "json";
  return "file";
}

/**
 * The `kind · size` line both chats print under the file name. A size of 0 is not a size:
 * the Marketplace and a pending Agent write both send it when the bytes are not known yet,
 * so the kind is printed alone rather than as an empty "0 B" file.
 */
export function fileMetaLabel(mime: string, deleted: boolean, size: number): string {
  const kind = fileKindLabel(mime, deleted);
  return size > 0 ? `${kind} · ${formatSize(size)}` : kind;
}

export function FileKindIcon({ mimeType, deleted }: { mimeType: string; deleted: boolean }): ReactElement {
  const Icon = deleted
    ? TrashIcon
    : mimeType.startsWith("image/")
      ? FileImageIcon
      : mimeType.startsWith("video/")
        ? FileVideoIcon
        : mimeType === "text/html" || mimeType === "text/markdown"
          ? FileDocIcon
          : FileGenericIcon;
  return <Icon className="h-4 w-4" />;
}

const chatFileCardVariants = cva(
  "flex w-full min-w-0 items-center gap-3 rounded-md border border-border px-3 py-2 text-xs phone:py-2.5 phone:text-sm",
  {
    variants: {
      deleted: { true: "bg-muted text-muted-foreground line-through", false: "bg-background text-foreground" },
      hoverable: { true: "hover:bg-muted", false: "" },
    },
  },
);

export function ChatFileCard({
  icon,
  children,
  trailing,
  deleted = false,
  hoverable = false,
}: {
  icon: ReactNode;
  /** The name and meta lines, usually `ChatFileCardInfo`, optionally wrapped in a button. */
  children: ReactNode;
  trailing?: ReactNode;
  deleted?: boolean;
  hoverable?: boolean;
}): ReactElement {
  return (
    <div className={chatFileCardVariants({ deleted, hoverable })}>
      <span aria-hidden="true" className="shrink-0 text-muted-foreground">
        {icon}
      </span>
      {children}
      {trailing ? <span className="flex shrink-0 items-center gap-2">{trailing}</span> : null}
    </div>
  );
}

export function ChatFileCardInfo({ name, meta, mono = false }: { name: string; meta: string; mono?: boolean }) {
  return (
    <>
      <span
        className={mono ? "block truncate font-mono text-foreground" : "block truncate text-foreground"}
        title={name}
      >
        {name}
      </span>
      <span className="mt-0.5 block text-xs text-muted-foreground">{meta}</span>
    </>
  );
}
