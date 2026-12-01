import { ChevronLeft } from "lucide-react";
import { Navigate, useNavigate, useParams } from "react-router-dom";
import { TrendPreviewLinkFrame, TrendPrivateBadge, useTrendPreviewLink } from "@/components/gallery/trend-live-preview";
import { useTrendDetailItem } from "@/components/gallery/use-trend-detail";
import { Button, Skeleton } from "@/components/ui";
import { MobileBottomBackButton } from "@/components/ui/mobile-bottom-back-button";
import { useAuthStore } from "@/stores/auth-store";

function detailPath(itemId: string): string {
  return `/explore/p/${encodeURIComponent(itemId)}`;
}

/** Signed in: ask the server for the private link. Anyone it refuses lands on the public page. */
function SignedInPreview({ itemId }: { itemId: string }) {
  const navigate = useNavigate();
  const { item } = useTrendDetailItem(itemId);
  const { state, retry } = useTrendPreviewLink(itemId);
  // The first link request already retried once; a refusal falls back to the public page.
  // A background refresh that fails later keeps the page and offers Retry instead.
  if (state.status === "error" && [401, 403, 404].includes(state.errorStatus ?? 0)) {
    return <Navigate to={detailPath(itemId)} replace />;
  }

  const title = item?.title ?? "Project";
  const back = () => navigate(detailPath(itemId));
  return (
    <div className="style-mira flex h-app-screen w-full flex-col overflow-hidden bg-background text-foreground">
      <header className="flex shrink-0 items-center gap-2 border-b border-border pt-[calc(var(--app-inset-top)+0.5rem)] pr-[max(1rem,var(--app-inset-right))] pb-2 pl-[max(1rem,var(--app-inset-left))]">
        <Button variant="ghost" size="icon-sm" className="phone:hidden" aria-label="Back to project" onClick={back}>
          <ChevronLeft className="size-4" />
        </Button>
        <h1 className="min-w-0 flex-1 truncate font-heading text-base font-semibold">{title}</h1>
        <TrendPrivateBadge className="shrink-0" />
      </header>
      <div className="relative min-h-0 flex-1" data-testid="trend-preview-stage">
        {state.status === "ready" ? (
          <TrendPreviewLinkFrame
            key={itemId}
            link={state.link}
            title={title}
            refreshFailed={state.refreshFailed}
            onRetry={retry}
          />
        ) : state.status === "error" ? (
          <div
            className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-muted px-6 text-center"
            role="alert"
          >
            <p className="text-sm text-muted-foreground">The live preview isn't available right now.</p>
            <Button variant="outline" size="sm" onClick={retry}>
              Retry
            </Button>
          </div>
        ) : (
          <Skeleton className="absolute inset-0 rounded-none" />
        )}
      </div>
      <MobileBottomBackButton label="Back to project" ariaLabel="Back to project" onClick={back} />
    </div>
  );
}

/** `/trends/:itemId/preview`: the owner's or an admin's full-screen live preview. */
export function TrendPreviewPage() {
  const { itemId } = useParams<{ itemId: string }>();
  const signedIn = useAuthStore((state) => Boolean(state.user));
  const authLoading = useAuthStore((state) => state.isLoading);
  if (!itemId) return <Navigate to="/explore" replace />;
  // A cold load restores the session first; deciding before that would bounce a signed-in owner.
  if (authLoading && !signedIn)
    return <Skeleton className="h-app-screen w-full rounded-none" data-trend-preview-auth />;
  if (!signedIn) return <Navigate to={detailPath(itemId)} replace />;
  return <SignedInPreview itemId={itemId} />;
}
