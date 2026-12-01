import { type ReactElement, type ReactNode, useCallback, useState } from "react";
import { ResultFullscreenContext, ResultPublishContext } from "./result-publish";

/**
 * What a result card's Publish should publish. The preview panel's own Publish uses the open
 * preview; a card names its own file, which stays set until the dialog closes.
 */
export function useResultPublishTarget(openDialog: () => void) {
  const [filePath, setFilePath] = useState<string | null>(null);
  const publishPath = useCallback(
    (path: string) => {
      setFilePath(path);
      openDialog();
    },
    [openDialog],
  );
  const clear = useCallback(() => setFilePath(null), []);
  return { filePath, publishPath, clear };
}

/** Gives the cards under a chat their two page-level actions: Publish a file, and Open preview full screen. */
export function ResultCardActionsProvider({
  publishPath,
  openFullscreen,
  children,
}: {
  publishPath: (path: string) => void;
  openFullscreen: (path: string, sourceSessionId: string) => void;
  children: ReactNode;
}): ReactElement {
  return (
    <ResultPublishContext.Provider value={publishPath}>
      <ResultFullscreenContext.Provider value={openFullscreen}>{children}</ResultFullscreenContext.Provider>
    </ResultPublishContext.Provider>
  );
}
