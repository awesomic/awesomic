import { cva } from "class-variance-authority";
import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Button, Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@/components/ui";
import { stashShareReturn } from "@/lib/share-return-intent";
import { TABLET_TOUCH_BUTTON } from "@/lib/tablet-touch";
import { useAuthStore } from "@/stores/auth-store";

const rowVariants = cva("flex-nowrap bg-card", {
  variants: { size: { default: "gap-2", lg: "gap-3 p-3" } },
  defaultVariants: { size: "default" },
});
const mediaVariants = cva("overflow-hidden rounded-lg", {
  variants: { size: { default: "size-8 rounded-md", lg: "size-14" } },
  defaultVariants: { size: "default" },
});
const descriptionVariants = cva("", {
  variants: { size: { default: "line-clamp-1", lg: "line-clamp-2 phone:line-clamp-1" } },
  defaultVariants: { size: "default" },
});

interface ExploreRowProps {
  title: string;
  description: string;
  media: ReactNode;
  onUse: () => void;
  useLabel: string;
  /** Opens the item's details popup over the current page. */
  previewHref?: string | undefined;
  leadingBadge?: ReactNode;
  /** One extra control beside Details, such as an app's Pause / Resume / Reconnect. */
  trailingAction?: ReactNode;
  /** `lg` gives the media a bigger tile and a two-line description, one line on a phone (skills, agents). */
  size?: "default" | "lg";
}

export function ExploreRow({
  title,
  description,
  media,
  onUse,
  useLabel,
  previewHref,
  leadingBadge,
  trailingAction,
  size = "default",
}: ExploreRowProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const user = useAuthStore((state) => state.user);
  const useItem = () => {
    if (!user) {
      stashShareReturn(`${location.pathname}${location.search}`);
      navigate("/login");
      return;
    }
    onUse();
  };
  return (
    <li>
      <Item variant="outline" size="sm" className={rowVariants({ size })}>
        <Button
          type="button"
          variant="ghost"
          onClick={useItem}
          // `!` outranks Mira's unlayered button size, which otherwise pins the row to one button height.
          className="h-auto! min-w-0 flex-1 justify-start gap-3! p-0! text-left whitespace-normal"
          aria-label={`${useLabel}: ${title}`}
        >
          <ItemMedia variant="icon" className={mediaVariants({ size })}>
            {media}
          </ItemMedia>
          <ItemContent className="min-w-0">
            {/* Full width with a truncating name, so a badge plus a row action still fit a 390px phone. */}
            <ItemTitle className="w-full">
              <span className="min-w-0 truncate">{title}</span>
              {leadingBadge ? <span className="ml-2 shrink-0 align-middle">{leadingBadge}</span> : null}
            </ItemTitle>
            <ItemDescription className={descriptionVariants({ size })}>{description}</ItemDescription>
          </ItemContent>
        </Button>
        {previewHref || trailingAction ? (
          <ItemActions>
            {trailingAction}
            {previewHref ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={TABLET_TOUCH_BUTTON}
                onClick={() => navigate(previewHref, { state: { backgroundLocation: location } })}
                aria-label={`Details: ${title}`}
              >
                Details
              </Button>
            ) : null}
          </ItemActions>
        ) : null}
      </Item>
    </li>
  );
}
