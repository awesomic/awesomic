import { ArrowLeft, X } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { OpenInTabIcon } from "@/components/icons";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  Button,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { MOBILE_SURFACE_TITLE_CLASS } from "@/components/ui/mobile-surface-title";
import { TABLET_TOUCH_TOOLBAR } from "@/lib/tablet-touch";

interface RightPanelToolbarProps {
  /** Current panel label (e.g. "Preview") — rendered breadcrumb-style on the left. */
  title: string;
  /** When provided, renders instead of the string `title` (e.g. a clickable
   *  folder breadcrumb). The string title is the fallback. */
  titleNode?: ReactNode;
  /** Controls rendered next to the title (e.g. the preview viewport / version /
   *  slide cluster). Sits 16px from the title — matching the title's gap to the
   *  panel edge. Drops to a second row when the panel is too narrow. */
  afterTitle?: ReactNode;
  /** Context actions for the active panel (rendered left of the hide button). */
  actions?: ReactNode;
  /** Expands this panel into its own Studio tab. Desktop only — a phone has no
   *  tab strip. Omitted by the preview, whose header carries its own control. */
  onOpenInTab?: () => void;
  /** Present only in a full-view tab, where the panel owns the whole view and
   *  the way out is the chat's own tab rather than hiding a split. */
  onBackToChat?: () => void;
  onHide: () => void;
  /**
   * The panel is an inner tab of its chat's split: the tab row above already names it and holds the close
   * button for the whole split. The plain title and the hide button go; what is left (the Preview's
   * controls, a folder trail) stays, and a bar with nothing left is not drawn at all.
   */
  inInnerTabs?: boolean;
  /** Phone-only leading back arrow, for a panel presented as a pushed page. */
  onBack?: () => void;
  /** Overrides the phone title when the desktop title reads differently. */
  mobileTitle?: string;
  backRef?: Ref<HTMLButtonElement>;
}

/**
 * Top toolbar of the split-view right panel. Tab switching lives in the shell's
 * right rail, so this bar only shows a breadcrumb-style title for the active
 * panel (left) + context actions and a hide button (right). Height matches the
 * chat header (min-h-14) so the hide button lines up with the header's icons.
 *
 * Responsive: it's a `@container`, so when the panel is squeezed past the point
 * where the controls would overlap, the bar splits into two rows — the title
 * and the hide button stay on the first row, everything else drops below.
 */
export function RightPanelToolbar({
  title,
  titleNode,
  afterTitle,
  actions,
  onOpenInTab,
  onBackToChat,
  onHide,
  inInnerTabs = false,
  onBack,
  mobileTitle,
  backRef,
}: RightPanelToolbarProps): ReactNode {
  if (inInnerTabs && !titleNode && !afterTitle && !actions && !onOpenInTab) return null;
  const titleEl =
    titleNode ??
    (inInnerTabs ? null : (
      <Breadcrumb>
        <BreadcrumbList>
          <BreadcrumbItem>
            <BreadcrumbPage>{title}</BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
    ));

  const openInTabButton = onOpenInTab ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Open in new tab"
          onClick={onOpenInTab}
          className="hidden size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground not-phone:inline-flex"
        >
          <OpenInTabIcon className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Open in new tab</TooltipContent>
    </Tooltip>
  ) : null;

  const backToChatButton = onBackToChat ? (
    <Button type="button" variant="ghost" size="sm" onClick={onBackToChat} className="-ml-2 shrink-0">
      <ArrowLeft className="size-3.5" />
      Back to chat
    </Button>
  ) : null;

  // A full-view tab has no split to hide; its way out is Back to chat.
  const closeButton =
    onBackToChat || inInnerTabs ? null : (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Hide panel"
            onClick={onHide}
            className="ml-0.5 hidden size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground not-phone:inline-flex"
          >
            <X className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Hide panel</TooltipContent>
      </Tooltip>
    );

  // On a phone the panel is a pushed page, so it is named the way every other
  // mobile surface is named — arrow, then the surface's own title. The desktop
  // breadcrumb (and the folder / skill trail it can carry) stays for md and up.
  const mobileTitleEl = onBack ? (
    <span className={cn(MOBILE_SURFACE_TITLE_CLASS, "min-w-0 truncate not-phone:hidden")}>{mobileTitle ?? title}</span>
  ) : null;

  const backButton = onBack ? (
    <Button
      ref={backRef}
      type="button"
      variant="ghost"
      size="icon"
      aria-label="Back to chat"
      onClick={onBack}
      className="-ml-2 size-11! shrink-0 text-sidebar-foreground not-phone:hidden"
    >
      <ArrowLeft className="size-5" />
    </Button>
  ) : null;

  return (
    // Docked in a pane this resolves to 0; inside a full-window panel the surface
    // publishes the clearance and the back button clears the traffic lights.
    <div
      className={cn(
        "@container/toolbar shrink-0 border-b border-border pt-[var(--app-inset-top)] pl-[var(--mac-traffic-light-clearance,0px)] not-phone:pt-0",
        TABLET_TOUCH_TOOLBAR,
      )}
    >
      {/* Wide: single row — title + cluster on the left, actions + close on the right. */}
      <div className="hidden min-h-14 items-center justify-between gap-3 px-4 py-2 @[34rem]/toolbar:flex">
        <div className="flex min-w-0 items-center gap-4">
          {backToChatButton}
          {backButton}
          {mobileTitleEl}
          <span className={cn("flex min-w-0 items-center", mobileTitleEl && "phone:hidden")}>{titleEl}</span>
          {afterTitle}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {actions}
          {openInTabButton}
          {closeButton}
        </div>
      </div>

      {/* Narrow: two rows — title + close on top, all other controls below. */}
      <div className="flex flex-col gap-2 px-4 py-2 @[34rem]/toolbar:hidden">
        {(titleEl || backToChatButton || backButton || mobileTitleEl || openInTabButton || closeButton) && (
          <div className="flex min-h-9 items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-1">
              {backToChatButton}
              {backButton}
              {mobileTitleEl}
              <span className={cn("flex min-w-0 items-center", mobileTitleEl && "phone:hidden")}>{titleEl}</span>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              {openInTabButton}
              {closeButton}
            </div>
          </div>
        )}
        {/* The folder / skill trail is navigation, not decoration: on a phone it
            moves under the title instead of disappearing with the breadcrumb. */}
        {mobileTitleEl && titleNode ? (
          <div className="flex min-w-0 items-center overflow-x-auto not-phone:hidden">{titleNode}</div>
        ) : null}
        {(afterTitle || actions) && (
          <div className="flex flex-wrap items-center gap-2">
            {afterTitle}
            {/* Keep the action icons pinned to the right of the row while there's
                room; once the row can't fit them, they wrap to their own line
                (still right-aligned) rather than crowding the left cluster. */}
            {actions && <div className="ml-auto flex items-center gap-2">{actions}</div>}
          </div>
        )}
      </div>
    </div>
  );
}
