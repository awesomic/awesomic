import { buildDownloadUrl, type ProjectFile } from "@/api/files";
import { cn } from "@/components/ui/cn";
import { getFontPreviewMeta } from "@/lib/font-preview";

export interface FontFilePreviewProps {
  file: ProjectFile;
  className?: string;
  compact?: boolean;
}

function cssString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function fontFormat(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".woff2")) return "woff2";
  if (lower.endsWith(".woff")) return "woff";
  if (lower.endsWith(".otf")) return "opentype";
  if (lower.endsWith(".ttf")) return "truetype";
  return "woff2";
}

export function fontPreviewFamily(fileId: string): string {
  return `Awesomic Studio Font Preview ${fileId}`;
}

export function FontFaceStyle({ file }: { file: ProjectFile }) {
  const family = fontPreviewFamily(file.id);
  const src = buildDownloadUrl(file.id);
  const meta = getFontPreviewMeta(file.name);

  return (
    <style>
      {`@font-face{font-family:"${cssString(family)}";src:url("${cssString(src)}") format("${fontFormat(file.name)}");font-weight:${meta.weight};font-style:${meta.style};font-display:swap;}`}
    </style>
  );
}

export function FontFilePreview({ file, className, compact = false }: FontFilePreviewProps) {
  const meta = getFontPreviewMeta(file.name);
  const family = fontPreviewFamily(file.id);
  const sample = "Aa Bb Cc 123";

  return (
    <article
      className={cn(
        "relative flex min-h-0 flex-col overflow-hidden rounded-md border border-border bg-muted",
        "transition-shadow duration-150 hover:shadow-hover",
        compact ? "aspect-video" : "h-96",
        className,
      )}
    >
      <FontFaceStyle file={file} />
      <div className="flex min-h-0 flex-1 flex-col justify-center gap-4 bg-background px-5 py-5">
        <p
          className={cn("whitespace-nowrap leading-none text-foreground", compact ? "text-2xl" : "text-4xl")}
          style={{ fontFamily: `"${family}", var(--font-heading)`, fontWeight: meta.weight, fontStyle: meta.style }}
        >
          {sample}
        </p>
        {!compact && (
          <p
            className="text-2xl leading-tight text-foreground"
            style={{ fontFamily: `"${family}", var(--font-heading)`, fontWeight: meta.weight, fontStyle: meta.style }}
          >
            Design systems need a real voice.
          </p>
        )}
      </div>
      <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border bg-card px-3 py-2">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground">{meta.family}</p>
          <p className="truncate text-xs text-muted-foreground">{meta.face}</p>
        </div>
        <p className="shrink-0 text-xs tabular-nums text-muted-foreground">{meta.weight}</p>
      </footer>
    </article>
  );
}
