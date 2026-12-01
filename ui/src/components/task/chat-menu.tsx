import { Check, ChevronLeft, MoreHorizontal } from "lucide-react";
import { type ReactElement, type ReactNode, useState } from "react";
import { MobileActionDrawer, MobileActionRow } from "@/components/shell/nav-mobile/MobileActionDrawer";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";

/** A row that opens a choice of one: its options as radio items (a desktop submenu), rows on a phone. */
export interface ChatMenuSubmenu {
  /** The heading of the options on a phone, where they are rows of the sheet rather than a submenu. */
  title?: string;
  value: string;
  options: { value: string; label: string; indicator?: ReactNode }[];
  onChange: (value: string) => void;
  /** Disables every option, e.g. while a change saves. */
  disabled?: boolean;
}

export interface ChatMenuItem {
  key: string;
  label: string;
  icon: Parameters<typeof MobileActionRow>[0]["icon"];
  onSelect: () => void;
  /**
   * A phone shows a choice as one selector row: `label` on the left, the current `value` (with its
   * `indicator`, e.g. a status dot) on the right, a chevron after it. The row opens the choice
   * (a submenu's options, or the picker `onSelect` opens). A desktop keeps the full `label`.
   */
  row?: { label: string; value: string; indicator?: ReactNode };
  /** Turns the row into a submenu; `onSelect` is then not called. */
  submenu?: ChatMenuSubmenu;
  disabled?: boolean;
  /** Marks the row as the current one of a set (the open view): a check after the label. */
  active?: boolean;
  /** Leaves the menu open, so a slow action can show its progress in the row. */
  keepOpen?: boolean;
  /**
   * Runs the action once the menu has closed and let go of focus. A field the
   * action opens with focus (Search) would otherwise be focused while the
   * closing sheet still traps focus, and end up with none.
   */
  afterClose?: boolean;
}

export interface ChatMenuGroup {
  key: string;
  label: string;
  items: ChatMenuItem[];
}

interface ChatMenuProps {
  mobile: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: ChatMenuGroup[];
  /** What the menu is about, for its button's name and a phone sheet's title. A chat by default. */
  subject?: string;
}

/**
 * What choosing a menu action does, around the menu closing. A chosen action
 * owns focus next (Rename opens the title field): returning focus to the
 * trigger once the menu has animated out would blur that field and close it,
 * so only Escape or an outside click hands focus back. A keep-open item
 * (Duplicate) leaves the menu up, so a later Escape still returns focus. An
 * `afterClose` action runs only once the closing menu lets go of focus.
 */
export function createChatMenuChoice(): {
  choose: (item: ChatMenuItem) => void;
  handleCloseAutoFocus: (event: Event) => void;
} {
  let actionChosen = false;
  let pendingAfterClose: (() => void) | null = null;
  return {
    choose: ({ onSelect, keepOpen, afterClose }) => {
      if (!keepOpen) actionChosen = true;
      if (afterClose && !keepOpen) pendingAfterClose = onSelect;
      else onSelect();
    },
    handleCloseAutoFocus: (event) => {
      if (actionChosen) event.preventDefault();
      actionChosen = false;
      const action = pendingAfterClose;
      pendingAfterClose = null;
      action?.();
    },
  };
}

/**
 * One row of a chat menu in a desktop dropdown: an action, or a submenu of radio options. Another
 * page's menu (the group chat's) reuses it for the task rows.
 */
export function ChatMenuDropdownItem({
  item,
  onChoose,
}: {
  item: ChatMenuItem;
  onChoose?: (item: ChatMenuItem) => void;
}): ReactElement {
  if (item.submenu)
    return (
      <DropdownMenuSub>
        <DropdownMenuSubTrigger disabled={item.disabled ?? false}>
          <item.icon className="size-4" />
          <span className="whitespace-nowrap">{item.label}</span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <DropdownMenuRadioGroup value={item.submenu.value} onValueChange={item.submenu.onChange}>
            {item.submenu.options.map((option) => (
              <DropdownMenuRadioItem
                key={option.value}
                value={option.value}
                disabled={item.submenu?.disabled ?? false}
                // Picking a stage keeps the menu open: the value changes in place and the person closes it.
                onSelect={(event) => event.preventDefault()}
              >
                {option.indicator}
                <span className="whitespace-nowrap">{option.label}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    );
  return (
    <DropdownMenuItem
      disabled={item.disabled ?? false}
      {...(item.active ? { "aria-current": "true" as const } : {})}
      onSelect={(event) => {
        if (item.keepOpen) event.preventDefault();
        if (onChoose) onChoose(item);
        else item.onSelect();
      }}
    >
      <item.icon className="size-4" />
      <span className="whitespace-nowrap">{item.label}</span>
      {item.active ? <Check className="ml-auto size-4" aria-hidden="true" /> : null}
    </DropdownMenuItem>
  );
}

/**
 * The chat's one menu: every action that is not a view, each with its name.
 * It replaced a row of bare glyphs and a second "skills and apps" menu that
 * repeated what the view rail already offered. A phone gets it as a bottom
 * sheet in thumb-sized rows; a desktop as a dropdown.
 */
export function ChatMenu({ mobile, open, onOpenChange, groups, subject = "Chat" }: ChatMenuProps): ReactElement | null {
  const [{ choose, handleCloseAutoFocus }] = useState(createChatMenuChoice);
  // The phone sheet's open choice (a submenu's key), or null for the list.
  const [view, setView] = useState<string | null>(null);
  const visible = groups.filter((group) => group.items.length > 0);
  if (visible.length === 0) return null;

  // The phone header sizes its own buttons, so the trigger matches Back and Share there.
  const trigger = mobile ? (
    <Button variant="ghost" size="icon" aria-label={`${subject} menu`}>
      <MoreHorizontal />
    </Button>
  ) : (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={`${subject} menu`}
      className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
    >
      <MoreHorizontal className="size-3.5" />
    </Button>
  );

  if (mobile) {
    // A choice opens in place of the list, with a way back; picking returns to the list with the new value on its row.
    const drilled = visible.flatMap((group) => group.items).find((item) => item.key === view && item.submenu);
    const closeSheet = (next: boolean) => {
      if (!next) setView(null);
      onOpenChange(next);
    };
    return (
      <MobileActionDrawer
        open={open}
        onOpenChange={closeSheet}
        title={drilled ? (drilled.submenu?.title ?? drilled.label) : subject}
        trigger={trigger}
        onCloseAutoFocus={handleCloseAutoFocus}
      >
        {drilled?.submenu ? (
          <section aria-label={drilled.submenu.title ?? drilled.label}>
            <MobileActionRow icon={ChevronLeft} label="Back" onSelect={() => setView(null)} />
            {drilled.submenu.options.map((option) => (
              <MobileActionRow
                key={option.value}
                icon={
                  option.value === drilled.submenu?.value
                    ? Check
                    : () => <span className="flex size-5 items-center justify-center">{option.indicator}</span>
                }
                label={option.label}
                disabled={drilled.disabled || drilled.submenu?.disabled || false}
                onSelect={() => {
                  drilled.submenu?.onChange(option.value);
                  setView(null);
                }}
              />
            ))}
          </section>
        ) : (
          visible.map((group) => (
            <section
              key={group.key}
              aria-label={group.label || undefined}
              className="not-first:mt-2 not-first:border-t not-first:border-border not-first:pt-2"
            >
              {group.label ? (
                <h3 className="px-3 pt-1 pb-1 font-medium text-muted-foreground text-xs">{group.label}</h3>
              ) : null}
              {group.items.map((item) => {
                const selector = item.row
                  ? {
                      label: item.row.label,
                      value: (
                        <>
                          {item.row.indicator}
                          <span className="truncate">{item.row.value}</span>
                        </>
                      ),
                    }
                  : null;
                return (
                  <MobileActionRow
                    key={item.key}
                    icon={item.icon}
                    label={selector?.label ?? item.label}
                    {...(selector ? { value: selector.value } : {})}
                    disabled={item.disabled ?? false}
                    onSelect={() => {
                      if (item.submenu) return setView(item.key);
                      if (!item.keepOpen) closeSheet(false);
                      choose(item);
                    }}
                  />
                );
              })}
            </section>
          ))
        )}
      </MobileActionDrawer>
    );
  }

  return (
    <DropdownMenu modal={false} open={open} onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>More</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="min-w-64!" onCloseAutoFocus={handleCloseAutoFocus}>
        {visible.map((group, index) => (
          <DropdownMenuGroup key={group.key}>
            {index > 0 ? <DropdownMenuSeparator /> : null}
            {visible.length > 1 && group.label ? <DropdownMenuLabel>{group.label}</DropdownMenuLabel> : null}
            {group.items.map((item) => (
              <ChatMenuDropdownItem key={item.key} item={item} onChoose={choose} />
            ))}
          </DropdownMenuGroup>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
