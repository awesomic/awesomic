import { type ReactElement, useEffect, useMemo, useRef, useState } from "react";
import { buildDownloadUrl, buildStreamUrl, type ProjectFile } from "@/api/files";
import { type ImageViewerItem, ImageViewerModal } from "@/components/shared/image-viewer-modal";
import { isImageProjectFile, isSvgProjectFile } from "@/lib/canvas-layout";

/** Data attribute on a file row's open button, so the viewer can zoom back into it. */
export const FILE_ROW_ID_ATTRIBUTE = "data-file-row-id";

/** Raster images open in the full-screen viewer. SVG stays in the details dialog, which renders it safely. */
function opensInImageViewer(file: ProjectFile): boolean {
  return isImageProjectFile(file) && !isSvgProjectFile(file);
}

function fileRowButton(fileId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[${FILE_ROW_ID_ATTRIBUTE}="${CSS.escape(fileId)}"]`);
}

/**
 * The Files list's image viewer: opening an image pages through every image in the list as
 * shown (current folder, sort and search). Its Details button hands the image to `onOpenDetails`.
 */
export function useProjectImageGallery(
  files: readonly ProjectFile[],
  onOpenDetails: (file: ProjectFile) => void,
  onNavigationIntent?: () => void,
): { openFile: (file: ProjectFile) => void; viewer: ReactElement | null } {
  const [openId, setOpenId] = useState<string | null>(null);
  // The row that opened the viewer: focus goes back there when the current image's row is not rendered.
  const openerRef = useRef<HTMLElement | null>(null);
  const onOpenDetailsRef = useRef(onOpenDetails);
  onOpenDetailsRef.current = onOpenDetails;

  // The list re-renders often; the items only change with the files shown.
  const items = useMemo<ImageViewerItem[]>(
    () =>
      files.filter(opensInImageViewer).map((file) => ({
        id: file.id,
        url: buildStreamUrl(file.id),
        name: file.name,
        downloadUrl: buildDownloadUrl(file.id),
        openInNewTabUrl: buildStreamUrl(file.id),
        trigger: () => fileRowButton(file.id),
        onShowDetails: () => {
          setOpenId(null);
          // Once the viewer has unmounted: the row takes focus first, so the details dialog returns it there.
          window.setTimeout(() => {
            fileRowButton(file.id)?.focus();
            onOpenDetailsRef.current(file);
          });
        },
      })),
    [files],
  );

  const index = openId ? items.findIndex((item) => item.id === openId) : -1;
  // The open file left the list (deleted, moved): close for good, so it cannot reopen if it returns.
  useEffect(() => {
    if (openId && index < 0) setOpenId(null);
  }, [index, openId]);
  const viewer =
    index >= 0 ? (
      <ImageViewerModal
        items={items}
        index={index}
        onIndexChange={(next) => setOpenId(items[next]?.id ?? null)}
        onClose={() => setOpenId(null)}
        returnFocusRef={openerRef}
      />
    ) : null;

  return {
    openFile: (file) => {
      if (!opensInImageViewer(file)) {
        onOpenDetails(file);
        return;
      }
      // What `onOpenDetails` does for every other file: a pending folder open must not pull the user away.
      onNavigationIntent?.();
      openerRef.current = fileRowButton(file.id);
      setOpenId(file.id);
    },
    viewer,
  };
}
