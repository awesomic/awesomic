import type { ReactElement } from "react";
import type { PreviewRendererProps } from "./renderer-utils";
import { buildFileUrl } from "./renderer-utils";

export function PdfPreview({ sessionId, path }: PreviewRendererProps): ReactElement {
  const src = buildFileUrl(sessionId, path);
  return (
    <object data={src} type="application/pdf" className="h-full w-full">
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        PDF preview is not supported in this browser.{" "}
        <a href={src} target="_blank" rel="noreferrer" className="ml-1 underline">
          Open file
        </a>
      </div>
    </object>
  );
}
