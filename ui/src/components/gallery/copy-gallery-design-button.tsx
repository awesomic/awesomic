import { Copy } from "lucide-react";
import { type ComponentProps, type MouseEvent, useCallback } from "react";
import { type NavigateFunction, useNavigate } from "react-router-dom";
import type { GalleryItem } from "@/api/gallery";
import { readStoredPromptDraft } from "@/components/project/new-chat-draft-helpers";
import { Button } from "@/components/ui";
import { queueExploreAttachment } from "@/lib/explore-cards";
import { dispatchNewTaskPromptFocus } from "@/lib/new-task-prompt-events";
import { startCreating } from "@/lib/signed-out-start";
import { stashCloneIntent } from "@/lib/trends-clone-intent";
import { useAuthStore } from "@/stores/auth-store";
import type { ComposerExploreAttachment } from "@/stores/composer-attachment-store";

/**
 * Remix is the only way to a trend's real files: the server copies them into the
 * viewer's own project. The server decides eligibility (free, frozen copy, published),
 * so the client never infers it from source links it no longer receives.
 */
export function canCopyGalleryItem(item: Pick<GalleryItem, "remixable">): boolean {
  return item.remixable === true;
}

/** Why Remix is off, in the words the disabled button's tooltip shows. */
export function remixUnavailableReason(item: Pick<GalleryItem, "accessType">): string {
  return item.accessType === "premium" ? "Premium — coming soon" : "This project can't be remixed";
}

/** The one label for the copy-into-composer action on every Trends surface. */
export const COPY_TREND_PROMPT_LABEL = "Remix";

type RemixItem = Pick<GalleryItem, "id" | "title" | "coverVideoUrl" | "coverPosterUrl" | "thumbnailUrl">;

export function trendRemixAttachment(item: RemixItem, description?: string | null): ComposerExploreAttachment {
  const posterUrl = item.coverPosterUrl ?? item.thumbnailUrl ?? null;
  return {
    kind: "project",
    ref: item.id,
    title: item.title,
    preview: {
      kind: item.coverVideoUrl ? "video" : posterUrl ? "image" : "none",
      url: item.coverVideoUrl ?? posterUrl,
      poster: posterUrl,
    },
    meta: { ...(description ? { description } : {}), href: `/explore/p/${encodeURIComponent(item.id)}` },
  };
}

/** Lets the detail dialog finish unmounting (and return its focus) before the composer takes focus. */
const COMPOSER_FOCUS_DELAY_MS = 120;

/**
 * Remix: queue the trend as the composer chip, go to the composer and focus it so the
 * visitor types what they want. Sending runs the server-side copy into their project.
 * A signed-out visitor signs up first and resumes from the stashed intent.
 */
export function startTrendRemix(
  item: RemixItem,
  { navigate, signedIn, description }: { navigate: NavigateFunction; signedIn: boolean; description?: string | null },
): void {
  if (!signedIn) {
    // What they typed before pressing Remix goes through sign-up with it.
    stashCloneIntent(item);
    startCreating(navigate, readStoredPromptDraft(null), undefined, { keepRemix: true });
    return;
  }
  queueExploreAttachment(trendRemixAttachment(item, description));
  navigate("/explore");
  window.setTimeout(() => dispatchNewTaskPromptFocus(), COMPOSER_FOCUS_DELAY_MS);
}

interface CopyGalleryDesignButtonProps extends Omit<ComponentProps<typeof Button>, "children" | "onClick"> {
  item: RemixItem;
  label?: string;
  onCopy?: () => void;
}

export function CopyGalleryDesignButton({
  item,
  label = COPY_TREND_PROMPT_LABEL,
  disabled,
  onCopy,
  ...buttonProps
}: CopyGalleryDesignButtonProps) {
  const navigate = useNavigate();
  const signedIn = useAuthStore((state) => Boolean(state.user));

  const handleCopy = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      event.preventDefault();
      if (signedIn && onCopy) onCopy();
      else startTrendRemix(item, { navigate, signedIn });
    },
    [item, navigate, onCopy, signedIn],
  );

  return (
    <Button {...buttonProps} type="button" onClick={handleCopy} disabled={disabled}>
      <Copy className="size-3.5" />
      {label}
    </Button>
  );
}
