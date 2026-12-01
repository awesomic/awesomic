import { ArrowDownTrayIcon } from "@/components/icons";
import { Button } from "@/components/ui";

/** The list-view selection toolbar's "download the selection as one zip" control. */
export function ProjectFilesDownloadButton({
  isPreparing,
  onDownload,
}: {
  isPreparing: boolean;
  onDownload: () => void;
}) {
  return (
    <Button variant="outline" size="sm" className="gap-1.5" disabled={isPreparing} onClick={onDownload}>
      <ArrowDownTrayIcon className="size-3.5" />
      {isPreparing ? "Preparing…" : "Download"}
    </Button>
  );
}
