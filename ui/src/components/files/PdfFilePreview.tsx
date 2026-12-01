import { buildDownloadUrl, buildStreamUrl, type ProjectFile } from "@/api/files";
import { cn } from "@/components/ui/cn";

export interface PdfFilePreviewProps {
  file: ProjectFile;
  className?: string;
}

export function PdfFilePreview({ file, className }: PdfFilePreviewProps) {
  const src = `${buildStreamUrl(file.id)}#toolbar=1&navpanes=0&scrollbar=1`;
  const downloadUrl = buildDownloadUrl(file.id);

  return (
    <figure className={cn("flex flex-col overflow-hidden rounded-md border border-border bg-white", className)}>
      <object data={src} type="application/pdf" aria-label={file.name} className="block min-h-0 flex-1 bg-white">
        <div className="flex h-full flex-col items-center justify-center gap-3 bg-card px-6 text-center">
          <p className="max-w-sm text-sm font-medium text-foreground">{file.name}</p>
          <p className="max-w-sm text-xs leading-5 text-muted-foreground">
            PDF preview is unavailable in this browser.
          </p>
          <a
            href={downloadUrl}
            download={file.name}
            className="inline-flex h-8 items-center rounded-md bg-foreground px-3 text-xs font-medium text-white transition-colors hover:bg-accent-hover"
          >
            Download PDF
          </a>
        </div>
      </object>
      <figcaption className="flex h-10 shrink-0 items-center justify-between gap-3 border-t border-border bg-card px-3 text-xs">
        <span className="min-w-0 truncate font-medium text-foreground">{file.name}</span>
        <a
          href={downloadUrl}
          download={file.name}
          className="shrink-0 font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          Download
        </a>
      </figcaption>
    </figure>
  );
}
