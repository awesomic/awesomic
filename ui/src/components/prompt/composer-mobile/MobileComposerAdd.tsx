import { cva } from "class-variance-authority";
import { Plus } from "lucide-react";
import { Fragment, memo, type ReactElement, type ReactNode, useMemo, useRef } from "react";
import { FileGenericIcon, FolderIcon } from "@/components/icons";
import { PlusSignIcon } from "@/components/maia/hugeicons";
import { Button, Popover, PopoverAnchor, PopoverContent, Separator } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import {
  composerCardAnchorRect,
  composerSurfaceRect,
  focusMovedToAnotherCard,
  MOBILE_COMPOSER_ADD_ATTR,
  PHONE_SE_CARD_CONTENT_CLASS,
  visibleComposerAddButton,
} from "./mobile-composer-surface";

// `ghost`: a bare icon, as in a chat's row. `ringed`: a soft filled circle while the
// composer is open, as in the phone's new-chat row; the collapsed pill keeps it bare.
// `!` because Mira's unlayered button radius outranks a plain utility.
const addButtonVariants = cva("h-9 min-h-9 w-9 min-w-9 shrink-0", {
  variants: {
    look: { ghost: "rounded-md", ringed: "rounded-full!" },
    expanded: { true: "", false: "" },
  },
  compoundVariants: [
    { look: "ghost", expanded: true, className: "-ml-1.5" },
    { look: "ringed", expanded: true, className: "border-transparent" },
  ],
});

/**
 * The composer's attach control, shared so a phone gets the same plus button and
 * the same card of things to attach on the outer pages and inside a chat.
 * Button and sheet are separate because the layout renders the button twice — in
 * the pill and in the expanded row — while the card is mounted once.
 */
export const MobileComposerAddButton = memo(function MobileComposerAddButton({
  busy,
  disabled,
  expanded,
  look = "ghost",
  onOpen,
}: {
  busy: boolean;
  disabled: boolean;
  expanded: boolean;
  look?: "ghost" | "ringed";
  onOpen: () => void;
}): ReactElement {
  return (
    <Button
      type="button"
      variant={look === "ringed" && expanded ? "secondary" : "ghost"}
      size="icon-sm"
      onClick={onOpen}
      disabled={disabled}
      aria-label="Add attachment"
      data-composer-icon-action
      {...{ [MOBILE_COMPOSER_ADD_ATTR]: "" }}
      className={addButtonVariants({ look, expanded })}
    >
      {busy ? (
        <span className="size-4 animate-spin rounded-full border-2 border-text-secondary border-t-transparent" />
      ) : (
        <ScopedIcon lucide={Plus} hugeicons={PlusSignIcon} className="size-4" />
      )}
    </Button>
  );
});

const ADD_OPTIONS: readonly { id: "file" | "folder"; label: string; icon: ReactNode }[] = [
  {
    id: "file",
    label: "Attach file",
    icon: <FileGenericIcon className="size-4" />,
  },
  {
    id: "folder",
    label: "Link code folder",
    icon: <FolderIcon className="size-4" />,
  },
];

/**
 * What the plus button adds, as a card above the composer — the settings card's surface, anchored
 * to the composer itself (the layout renders the button twice) and as wide — one row per action, a round icon tile beside its name, split by the Project list's hairline.
 * The tile sits 12px from the card's top, side and bottom edges alike; `!` because
 * Mira's unlayered popover padding outranks a plain utility.
 */
export const MobileComposerAddDrawer = memo(function MobileComposerAddDrawer({
  open,
  onOpenChange,
  onAttachFile,
  onLinkCodeFolder,
  onCloseFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAttachFile: () => void;
  onLinkCodeFolder: () => void;
  onCloseFocus: () => void;
}): ReactElement {
  // Mounted inside the composer, so the card finds its own composer's surface, never another one on the page.
  const markerRef = useRef<HTMLSpanElement>(null);
  const anchor = useMemo(() => {
    // While no plus button is laid out (a layout swap mid-frame), the card holds its last place
    // rather than jumping to the screen's corner.
    let last: DOMRect | null = null;
    return {
      current: {
        getBoundingClientRect: () => {
          const button = visibleComposerAddButton(markerRef.current);
          if (button) last = composerCardAnchorRect(button);
          return last ?? composerSurfaceRect(markerRef.current) ?? new DOMRect();
        },
      },
    };
  }, []);
  const pick = (id: "file" | "folder") => {
    onOpenChange(false);
    if (id === "file") onAttachFile();
    else onLinkCodeFolder();
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <span ref={markerRef} hidden />
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent
        side="top"
        align="start"
        sideOffset={10}
        collisionPadding={12}
        // iOS slides the composer down as the keyboard closes without a resize event, so the card
        // re-measures its anchor every frame instead of staying where the composer was.
        updatePositionStrategy="always"
        aria-label="Attachments"
        className="w-(--radix-popover-trigger-width) gap-0 rounded-3xl p-1!"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!focusMovedToAnotherCard()) onCloseFocus();
        }}
      >
        <div className={cn("flex flex-col", PHONE_SE_CARD_CONTENT_CLASS)}>
          {ADD_OPTIONS.map((option, index) => (
            <Fragment key={option.id}>
              {index > 0 ? <Separator className="mx-0.5 my-1 w-auto! bg-border/50" /> : null}
              {/* The Button's row variant, reshaped to the Project list's 52px pill rows; `!` because
                  Mira's unlayered variant rule outranks a plain utility. */}
              <Button
                type="button"
                variant="row"
                onClick={() => pick(option.id)}
                className="h-13! min-h-13 gap-3 rounded-full! pr-3! pl-2! font-normal! active:bg-accent"
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-foreground">
                  {option.icon}
                </span>
                <span className="truncate text-base text-foreground">{option.label}</span>
              </Button>
            </Fragment>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
});
