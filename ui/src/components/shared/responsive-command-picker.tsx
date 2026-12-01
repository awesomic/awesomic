import { cva } from "class-variance-authority";
import { type ReactElement, type ReactNode, useEffect, useState } from "react";
import {
  Command,
  CommandInput,
  CommandList,
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";

/** Where the list renders: a popover under the pointer, or a bottom sheet under the thumb. */
export type PickerSurface = "popover" | "sheet";

const commandVariants = cva("", {
  variants: {
    surface: {
      popover: "",
      // The sheet's search stays put while only the list scrolls under it.
      sheet: "min-h-0 flex-1 rounded-none bg-transparent px-2",
    },
  },
});

const listVariants = cva("", {
  variants: {
    surface: {
      popover: "max-h-80",
      sheet: "max-h-none min-h-0 flex-1 overscroll-contain pb-2",
    },
  },
});

/** A row in either surface: compact for the pointer, a 44px touch target in the sheet. */
export const pickerItemVariants = cva("gap-2.5", {
  variants: {
    surface: {
      popover: "min-h-9",
      sheet: "min-h-11 text-sm",
    },
  },
});

/**
 * A searchable picker that is a Popover + Command on desktop and a bottom sheet with the same list on a
 * phone. The search is focused on open with a pointer; in the sheet it waits for a tap, so the keyboard
 * never covers the list the moment it opens. The query resets whenever the picker closes, and the
 * list itself filters (`shouldFilter={false}`): callers own the ordering and sections.
 */
export function ResponsiveCommandPicker({
  mobile,
  open,
  onOpenChange,
  trigger,
  tooltip,
  title,
  searchPlaceholder,
  selectedValue,
  side = "bottom",
  align = "start",
  popoverClassName = "w-80",
  onCloseAutoFocus,
  searchable = true,
  children,
}: {
  mobile: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactElement;
  /** Shown on hover of the desktop trigger. */
  tooltip?: string | undefined;
  /** The sheet's heading, and the popover list's accessible name. */
  title: string;
  searchPlaceholder: string;
  /** The current pick's item value, so keyboard focus starts on it. */
  selectedValue?: string | undefined;
  side?: "top" | "bottom";
  align?: "start" | "end";
  popoverClassName?: string;
  onCloseAutoFocus?: ((event: Event) => void) | undefined;
  /** A short fixed list (a few levels) needs no search field. */
  searchable?: boolean;
  children: (query: string, surface: PickerSurface) => ReactNode;
}) {
  const [query, setQuery] = useState("");
  // Every opening starts from the full list, however the last one closed (a pick, Escape, a tap outside).
  // The popover opens on whichever side fits, then stays there while the query shrinks or grows the list,
  // so it never jumps between above and below the trigger mid-typing.
  const [openedSide, setOpenedSide] = useState<"top" | "bottom" | null>(null);
  useEffect(() => {
    if (!open) {
      setQuery("");
      setOpenedSide(null);
    }
  }, [open]);
  const rememberSide = (node: HTMLDivElement | null) => {
    if (!node || openedSide) return;
    // Radix writes the side it settled on once it has measured; read it after that frame.
    requestAnimationFrame(() => {
      const placed = node.getAttribute("data-side");
      if (placed === "top" || placed === "bottom") setOpenedSide(placed);
    });
  };
  const surface: PickerSurface = mobile ? "sheet" : "popover";
  const command = (
    <PickerCommand
      surface={surface}
      title={title}
      searchPlaceholder={searchPlaceholder}
      selectedValue={selectedValue}
      searchable={searchable}
      query={query}
      onQueryChange={setQuery}
    >
      {children}
    </PickerCommand>
  );

  if (mobile) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerTrigger asChild>{trigger}</DrawerTrigger>
        <DrawerContent
          className="flex flex-col pb-[calc(var(--app-inset-bottom)+0.5rem)]"
          onOpenAutoFocus={(event) => event.preventDefault()}
          {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
        >
          <DrawerHeader className="pb-1">
            <DrawerTitle>{title}</DrawerTitle>
          </DrawerHeader>
          {command}
        </DrawerContent>
      </Drawer>
    );
  }

  const popoverTrigger = <PopoverTrigger asChild>{trigger}</PopoverTrigger>;
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {tooltip ? (
        <Tooltip>
          <TooltipTrigger asChild>{popoverTrigger}</TooltipTrigger>
          <TooltipContent>{tooltip}</TooltipContent>
        </Tooltip>
      ) : (
        popoverTrigger
      )}
      <PopoverContent
        ref={rememberSide}
        side={openedSide ?? side}
        avoidCollisions={openedSide === null}
        align={align}
        collisionPadding={12}
        // `data-picker`: Maia (maia.css) draws this popover as its picker: one 12px inset, 14px rows.
        data-picker=""
        className={cn(popoverClassName, "p-0")}
        {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
      >
        {command}
      </PopoverContent>
    </Popover>
  );
}

/**
 * The searchable list itself — search field and filtered rows — without a surface around it, for
 * a picker that lives inside another surface (the new-chat settings card's tabs). The caller owns
 * the query, so it decides when it resets.
 */
export function PickerCommand({
  surface,
  title,
  searchPlaceholder,
  selectedValue,
  searchable = true,
  query,
  onQueryChange,
  children,
}: {
  surface: PickerSurface;
  /** The list's accessible name. */
  title: string;
  searchPlaceholder: string;
  selectedValue?: string | undefined;
  searchable?: boolean;
  query: string;
  onQueryChange: (query: string) => void;
  children: (query: string, surface: PickerSurface) => ReactNode;
}) {
  return (
    <Command
      shouldFilter={false}
      loop
      {...(selectedValue ? { defaultValue: selectedValue } : {})}
      label={title}
      className={commandVariants({ surface })}
    >
      {searchable ? <CommandInput placeholder={searchPlaceholder} value={query} onValueChange={onQueryChange} /> : null}
      <CommandList className={listVariants({ surface })}>{children(query, surface)}</CommandList>
    </Command>
  );
}
