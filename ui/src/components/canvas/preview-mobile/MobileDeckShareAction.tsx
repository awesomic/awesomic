import { Link as LinkIcon } from "lucide-react";
import { type ReactElement, useCallback } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui";

interface MobileDeckShareActionProps {
  /** Chatless preview link (/share/agent/:id/preview); null disables the action. */
  shareUrl: string | null;
  /** Deck title, used as the share sheet's subject. */
  title: string;
}

/**
 * Share, in the same header slot as desktop, handed to the operating system.
 * The desktop control is a popover, and a popover renders BELOW the fullscreen
 * preview layer — on a phone it would open invisibly.
 */
export function MobileDeckShareAction({ shareUrl, title }: MobileDeckShareActionProps): ReactElement {
  const share = useCallback(() => {
    if (!shareUrl) return;
    const copy = () => {
      // Undefined outside a secure context, where the call throws synchronously.
      if (!navigator.clipboard) {
        toast.error("Could not copy link");
        return;
      }
      void navigator.clipboard
        .writeText(shareUrl)
        .then(() => toast.success("Preview link copied"))
        .catch(() => toast.error("Could not copy link"));
    };

    if (typeof navigator.share !== "function") {
      copy();
      return;
    }
    void navigator.share({ title, url: shareUrl }).catch((error: unknown) => {
      // A cancelled sheet is a choice, not a failure.
      if (error instanceof DOMException && error.name === "AbortError") return;
      copy();
    });
  }, [shareUrl, title]);

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label="Share preview"
      disabled={!shareUrl}
      onClick={share}
      className="text-sidebar-foreground"
    >
      <LinkIcon aria-hidden />
    </Button>
  );
}
