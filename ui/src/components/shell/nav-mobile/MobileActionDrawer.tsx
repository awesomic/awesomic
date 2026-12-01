import { ChevronRight, type LucideIcon } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle, DrawerTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";

/**
 * What a header control opens on a phone. A popover or a dropdown anchored to a
 * 36px glyph lands wherever it fits and hands over pointer-sized rows; the same
 * content in a bottom sheet arrives where the thumb is, the way the rest of the
 * mobile app already presents its menus.
 */
export function MobileActionDrawer({
  open,
  onOpenChange,
  title,
  trigger,
  children,
  contentClassName,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** Omitted when something else opens the sheet, such as a row in another menu. */
  trigger?: ReactNode;
  children: ReactNode;
  contentClassName?: string;
  /** Lets an action that moved focus (such as an opened rename field) keep it once the sheet closes. */
  onCloseAutoFocus?: (event: Event) => void;
}): ReactElement {
  return (
    <Drawer direction="bottom" open={open} onOpenChange={onOpenChange}>
      {trigger ? <DrawerTrigger asChild>{trigger}</DrawerTrigger> : null}
      <DrawerContent
        className={cn("max-h-[85dvh]", contentClassName)}
        {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
      >
        <DrawerHeader>
          <DrawerTitle>{title}</DrawerTitle>
        </DrawerHeader>
        <div className="min-h-0 overflow-y-auto px-2 pb-[calc(var(--app-inset-bottom)+1rem)]">{children}</div>
      </DrawerContent>
    </Drawer>
  );
}

/** A menu item at thumb size, matching the rows in the list pages' filter sheet. */
export function MobileActionRow({
  icon: Icon,
  label,
  value,
  disabled = false,
  onSelect,
}: {
  icon: LucideIcon | ((props: { className?: string }) => ReactElement);
  label: string;
  /** A selector row: the current choice sits at the right, before a chevron that says "opens a list". */
  value?: ReactNode;
  disabled?: boolean;
  onSelect: () => void;
}): ReactElement {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onSelect}
      className="flex min-h-12 w-full items-center gap-3 rounded-md px-3 text-left text-base text-foreground transition-colors hover:bg-muted active:bg-muted disabled:opacity-60"
    >
      <Icon className="size-5 shrink-0" />
      <span className={cn("min-w-0 truncate", value === undefined && "flex-1")}>{label}</span>
      {value === undefined ? null : (
        <>
          <span className="flex min-w-0 flex-1 items-center justify-end gap-2 text-muted-foreground">{value}</span>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
        </>
      )}
    </button>
  );
}
