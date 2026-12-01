import { ArrowLeft, Link as LinkIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { Button, Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui";
import { MobileBottomBackButton } from "@/components/ui/mobile-bottom-back-button";
import { MOBILE_SURFACE_TITLE_CLASS } from "@/components/ui/mobile-surface-title";

function canonicalDetailUrl(pathname: string): string {
  return typeof window === "undefined" ? pathname : new URL(pathname, window.location.origin).toString();
}

/** Closes an Explore detail popup back to the feed it was opened over (or Explore itself). */
export function useCloseExploreDetail(): () => void {
  const navigate = useNavigate();
  const location = useLocation();
  const hasBackground = Boolean((location.state as { backgroundLocation?: unknown } | null)?.backgroundLocation);
  return () => (hasBackground ? navigate(-1) : navigate("/explore"));
}

export function ExploreDetailDialog({ title, children }: { title: string; children: ReactNode }) {
  const location = useLocation();
  const close = useCloseExploreDetail();
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(canonicalDetailUrl(location.pathname));
      toast.success("Link copied");
    } catch {
      toast.error("Couldn't copy the link");
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && close()}>
      <DialogContent
        size="fullscreen-phone"
        className="flex! min-w-0 max-w-full! flex-col gap-0 overflow-x-hidden not-phone:max-h-[92dvh]! not-phone:max-w-6xl! not-phone:overflow-hidden! not-phone:p-0!"
        aria-describedby="explore-detail-description"
      >
        <DialogHeader className="w-full min-w-0 shrink-0 border-b border-border px-4 py-3 not-phone:px-6">
          <div className="flex w-full min-w-0 items-center gap-2 pr-12">
            <Button
              variant="ghost"
              size="icon-sm"
              className="not-phone:hidden"
              aria-label="Back to Explore"
              onClick={close}
            >
              <ArrowLeft className="size-4" />
            </Button>
            <DialogTitle className={`${MOBILE_SURFACE_TITLE_CLASS} min-w-0 flex-1 truncate not-phone:text-lg`}>
              {title}
            </DialogTitle>
            <Button variant="ghost" size="sm" className="shrink-0" onClick={() => void copyLink()}>
              <LinkIcon className="size-4" />
              Copy link
            </Button>
          </div>
          <p id="explore-detail-description" className="sr-only">
            Explore item details
          </p>
        </DialogHeader>
        {/* The bottom padding lives in --explore-detail-scroll-pb so a sticky footer bar inside (TrendDetailBody) can
            offset itself by exactly this amount at every breakpoint. */}
        <div className="min-h-0 w-full min-w-0 max-w-full flex-1 overflow-x-hidden overflow-y-auto px-4 pt-4 pb-(--explore-detail-scroll-pb) [--explore-detail-scroll-pb:calc(var(--app-inset-bottom)+5rem)] not-phone:px-6 not-phone:pt-6 not-phone:[--explore-detail-scroll-pb:--spacing(6)]">
          {children}
        </div>
        <MobileBottomBackButton label="Back to Explore" ariaLabel="Back to Explore" onClick={close} />
      </DialogContent>
    </Dialog>
  );
}
