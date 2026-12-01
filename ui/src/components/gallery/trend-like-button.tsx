import { Heart } from "lucide-react";
import { type ComponentProps, type MouseEvent, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { likeTrend, unlikeTrend } from "@/api/gallery";
import { Button } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { SIGNUP_PATH } from "@/lib/new-task-draft";
import { stashShareReturn } from "@/lib/share-return-intent";
import { buildTrendsReturnPath } from "@/lib/trends-return-path";
import { useAuthStore } from "@/stores/auth-store";
import { useGalleryStore } from "@/stores/gallery-store";

export interface TrendLikeButtonProps {
  itemId: string;
  liked: boolean;
  /** Ghost by default; the detail panel shows it as an outline icon button beside Remix. */
  variant?: ComponentProps<typeof Button>["variant"];
  size?: ComponentProps<typeof Button>["size"];
  className?: string;
}

const TREND_LIKE_ERROR = "Couldn't update your like. Try again.";

/**
 * The like toggle behind every heart. It flips before the request, adopts the server's answer
 * (and writes it into the gallery store's cached lists), and reverts with a toast on failure.
 * A signed-out visitor is sent to sign up and comes back to the same view; the like is not
 * replayed after sign-in.
 */
export function useTrendLikeToggle(itemId: string, liked: boolean) {
  const navigate = useNavigate();
  const location = useLocation();
  const signedIn = useAuthStore((state) => Boolean(state.user));
  const [state, setState] = useState(liked);
  const pendingRef = useRef(false);

  // A refreshed item (reload, list refetch) is the newer truth.
  useEffect(() => {
    if (!pendingRef.current) setState(liked);
  }, [liked]);

  async function toggle(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (!signedIn) {
      stashShareReturn(
        location.pathname === "/trends"
          ? buildTrendsReturnPath(new URLSearchParams(location.search))
          : `${location.pathname}${location.search}`,
      );
      navigate(SIGNUP_PATH);
      return;
    }
    if (pendingRef.current) return;
    pendingRef.current = true;
    const previous = state;
    const nextLiked = !previous;
    setState(nextLiked);
    try {
      const result = nextLiked ? await likeTrend(itemId) : await unlikeTrend(itemId);
      setState(result.liked);
      // Every cached list adopts the answer, so Back, a tab switch or Liked shows it without a refetch.
      useGalleryStore.getState().applyTrendLike(itemId, result);
    } catch {
      setState(previous);
      toast.error(TREND_LIKE_ERROR);
    } finally {
      pendingRef.current = false;
    }
  }

  return { liked: state, toggle };
}

/** Heart toggle, without a visible count. */
export function TrendLikeButton({ itemId, liked, variant = "ghost", size = "sm", className }: TrendLikeButtonProps) {
  const { liked: state, toggle } = useTrendLikeToggle(itemId, liked);

  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      aria-pressed={state}
      aria-label="Like"
      onClick={toggle}
      className={cn(
        // Compact visual, 44px touch target via the expanded hit area.
        "relative gap-1 px-1.5 text-muted-foreground after:absolute after:top-1/2 after:left-1/2 after:size-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']",
        state && "text-destructive hover:text-destructive",
        className,
      )}
    >
      <Heart className={cn("size-3.5", state && "fill-current")} aria-hidden="true" />
    </Button>
  );
}
