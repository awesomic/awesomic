import { buildDownloadUrl, buildStreamUrl, type ProjectFile } from "../../api/files";
import { streamedMediaKind } from "../../lib/audio-preview";
import { AudioFilePreview } from "./AudioFilePreview";
import { VideoFilePreview } from "./VideoFilePreview";

interface StreamedMediaPreviewProps {
  file: Pick<ProjectFile, "id" | "name" | "mimeType">;
  showChrome: boolean;
  className?: string;
}

/**
 * The one player for a video or audio project file, generated or uploaded: it streams
 * the file instead of loading it into a document. Renders nothing for other files.
 */
export function StreamedMediaPreview({ file, showChrome, className }: StreamedMediaPreviewProps) {
  const kind = streamedMediaKind(file);
  if (!kind) return null;
  const Player = kind === "audio" ? AudioFilePreview : VideoFilePreview;
  return (
    <Player
      src={buildStreamUrl(file.id)}
      title={file.name}
      mimeType={file.mimeType}
      downloadUrl={buildDownloadUrl(file.id)}
      showChrome={showChrome}
      {...(className ? { className } : {})}
    />
  );
}
