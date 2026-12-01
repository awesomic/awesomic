import type { ReactElement } from "react";
import type { GeneratedImagePreview } from "../../lib/agent-image-previews";
import { GeneratedImageCard } from "./GeneratedImageCard";
import { ImageVariantsCard } from "./ImageVariantsCard";

export function GeneratedImagePreviewCard({
  sessionId,
  preview,
  onFolderClick,
}: {
  sessionId: string;
  preview: GeneratedImagePreview;
  onFolderClick?: (path: string) => void;
}): ReactElement {
  if (preview.kind === "variants") {
    return (
      <ImageVariantsCard
        sessionId={sessionId}
        payload={preview.payload}
        elapsedLabel={preview.elapsedLabel}
        durationLabel={preview.durationLabel}
        altText={preview.altText}
        {...(onFolderClick ? { onFolderClick } : {})}
      />
    );
  }

  return (
    <GeneratedImageCard
      sessionId={sessionId}
      payload={preview.payload}
      elapsedLabel={preview.elapsedLabel}
      durationLabel={preview.durationLabel}
      altText={preview.altText}
    />
  );
}
