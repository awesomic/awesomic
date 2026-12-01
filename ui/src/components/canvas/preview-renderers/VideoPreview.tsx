import type { ReactElement } from "react";
import { VideoFilePreview } from "../../files/VideoFilePreview";
import type { PreviewRendererProps } from "./renderer-utils";
import { buildFileUrl } from "./renderer-utils";

export function VideoPreview({ sessionId, path }: PreviewRendererProps): ReactElement {
  const src = buildFileUrl(sessionId, path);
  return (
    <div className="flex h-full w-full items-center justify-center bg-canvas-bg p-2">
      <VideoFilePreview src={src} title={path} showChrome={false} className="h-full max-h-full w-full min-h-0" />
    </div>
  );
}
