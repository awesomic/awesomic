import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { fetchGalleryItem } from "@/api/gallery";
import { trendRemixAttachment } from "@/components/gallery/copy-gallery-design-button";
import { queueExploreAttachment } from "@/lib/explore-cards";
import { TREND_COPY_PARAM } from "@/lib/trends-url-state";

/**
 * Finish a Remix started before sign-up: load the trend named by `?copy=`, queue it as the composer chip,
 * then drop the parameter so a reload or Back does not queue it again. A trend that can no longer be
 * loaded says so instead of failing silently.
 *
 * It waits for the session check (`sessionSettled`): a social sign-in comes back through this link before
 * the account is known, and adopting the account resets the composer's attachments, which would drop a chip
 * queued a moment earlier with neither the link nor the stash left to bring it back.
 */
export function useTrendCopyParam(sessionSettled: boolean): void {
  const [searchParams, setSearchParams] = useSearchParams();
  const copyId = searchParams.get(TREND_COPY_PARAM);
  useEffect(() => {
    if (!copyId || !sessionSettled) return;
    let active = true;
    void fetchGalleryItem(copyId)
      .then(({ item }) => {
        if (active) queueExploreAttachment(trendRemixAttachment(item));
      })
      .catch(() => {
        if (active) toast.error("This project can't be remixed anymore");
      })
      .finally(() => {
        if (!active) return;
        setSearchParams(
          (current) => {
            const next = new URLSearchParams(current);
            next.delete(TREND_COPY_PARAM);
            return next;
          },
          { replace: true },
        );
      });
    return () => {
      active = false;
    };
  }, [copyId, sessionSettled, setSearchParams]);
}
