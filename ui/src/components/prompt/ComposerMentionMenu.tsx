import { cva } from "class-variance-authority";
import { ChevronRight } from "lucide-react";
import {
  type Dispatch,
  Fragment,
  type ReactElement,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { displayEmail } from "@/lib/display-email";
import { getAgentProviderLabel } from "../../lib/agent-models";
import {
  type ComposerMentionSection,
  type ComposerMentionSuggestion,
  composerMentionSection,
} from "../../lib/composer-mention-suggestions";
import { FolderIcon } from "../icons";
import { ChatPersonAvatar } from "../project/generation-byline";
import { AgentModelBrandIcon } from "../task-settings/agent-model-brand-icon";
import { Button, Item, ItemContent, ItemMedia, ItemTitle, Separator } from "../ui";
import { cn } from "../ui/cn";

export const COMPOSER_MENTION_LISTBOX_ID = "composer-mention-listbox";

const SECTION_LABELS: Record<ComposerMentionSection, string> = {
  agent: "Agents",
  person: "People",
  project: "Projects",
};

interface ComposerMentionMenuProps {
  listboxId?: string;
  suggestions: readonly ComposerMentionSuggestion[];
  activeIndex: number;
  onActiveIndexChange: Dispatch<SetStateAction<number>>;
  onSelect: (suggestion: ComposerMentionSuggestion) => void;
  /** Opens or closes an agent's model list (the row's model button). */
  humanLabel?: boolean;
  onToggleModels?: (suggestion: Extract<ComposerMentionSuggestion, { type: "agent" }>) => void;
}

type HorizontalKey = "ArrowLeft" | "ArrowRight";

interface ComposerMentionMenuNavigation {
  activeIndex: number;
  setActiveIndex: Dispatch<SetStateAction<number>>;
  onKeyDown: (key: string) => boolean;
}

type ComposerMentionMenuSide = "top" | "bottom";

const MENU_GAP_PX = 8;

const composerMentionMenuVariants = cva(
  "absolute right-2 left-2 z-20 w-auto overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10 sm:right-auto sm:w-88",
  {
    variants: {
      side: {
        top: "bottom-full mb-2",
        bottom: "top-full mt-2",
      },
    },
    defaultVariants: { side: "top" },
  },
);

/**
 * One row: the highlight lives on this wrapper, not on the `Item`, so it also spans an agent's
 * model button, which sits beside the option rather than inside it.
 */
// A phone row grows to a 44px tap target around the phone-sized model button.
const mentionRowVariants = cva("flex min-w-0 items-center gap-1 rounded-md pr-1 phone:py-1", {
  variants: {
    active: {
      true: "bg-muted text-foreground",
      false: "text-foreground",
    },
  },
  defaultVariants: { active: false },
});

const MENTION_OPTION_CLASS = "min-w-0 flex-1 cursor-default flex-nowrap select-none";
/** Every row is one line: the name, then its muted detail, which truncates first. */
const MENTION_TEXT_CLASS = "flex-row items-baseline";
const MENTION_DETAIL_CLASS = "ml-1.5 min-w-0 truncate text-xs text-muted-foreground";

/**
 * The leading 24px slot every row shares, so names line up down the whole menu. A hairline
 * tile on the popover colour, so the logo keeps its edge on the highlighted row too.
 */
const MENTION_MEDIA_CLASS = "size-6 rounded-md bg-background text-muted-foreground ring-1 ring-foreground/10";

/**
 * The menu opens above the composer, where the chat composer has room. A
 * composer near the top of the viewport (the home new-chat card) opens it below
 * instead, when the space above cannot hold it and the space below is larger.
 */
export function composerMentionMenuSide(
  anchor: { top: number; bottom: number },
  menuHeight: number,
  viewportHeight: number,
): ComposerMentionMenuSide {
  const above = anchor.top - MENU_GAP_PX;
  const below = viewportHeight - anchor.bottom - MENU_GAP_PX;
  return above < menuHeight && below > above ? "bottom" : "top";
}

export function composerMentionOptionId(
  suggestion: Pick<ComposerMentionSuggestion, "key">,
  listboxId = COMPOSER_MENTION_LISTBOX_ID,
): string {
  return `${listboxId}-${suggestion.key}`;
}

/**
 * Up/Down move across every section as one list; Enter/Tab pick the active row.
 * Left/Right go to `onHorizontalKey` (an agent's model list), which reports whether it
 * used the key; an unused one keeps moving the text caret. A key that leaves the list as
 * it is moves the highlight through `activateKey`, since no new list will pick a pending row up.
 */
export function useComposerMentionMenuNavigation<T extends { key: string }>(
  suggestions: readonly T[],
  onSelect: (suggestion: T) => void,
  options: {
    onHorizontalKey?: (key: HorizontalKey, active: T, activateKey: (rowKey: string) => void) => boolean;
    /** A row key the caller sets before changing the list; the new list starts on that row. */
    pendingActiveKeyRef?: RefObject<string | null>;
  } = {},
): ComposerMentionMenuNavigation {
  const { onHorizontalKey, pendingActiveKeyRef } = options;
  const [activeIndex, setActiveIndex] = useState(0);
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;

  // A new list starts at its first row, or at the row a model-list toggle asked for.
  // Typing after "@" rebuilds the list on every keystroke, so set state only when the
  // highlight actually moves (see useSkillSlashMenuNavigation).
  useEffect(() => {
    const pendingKey = pendingActiveKeyRef?.current ?? null;
    if (pendingActiveKeyRef) pendingActiveKeyRef.current = null;
    const current = activeIndexRef.current;
    const index = pendingKey === null ? 0 : suggestions.findIndex((suggestion) => suggestion.key === pendingKey);
    // A row the new list lacks keeps the highlight where it was rather than jumping to the top.
    const next = index >= 0 ? index : Math.max(0, Math.min(current, suggestions.length - 1));
    if (next !== current) setActiveIndex(next);
  }, [pendingActiveKeyRef, suggestions]);

  const activateKey = useCallback(
    (rowKey: string) => {
      const index = suggestions.findIndex((suggestion) => suggestion.key === rowKey);
      if (index >= 0) setActiveIndex(index);
    },
    [suggestions],
  );

  const onKeyDown = useCallback(
    (key: string): boolean => {
      if (suggestions.length === 0) return false;
      if (key === "ArrowDown") {
        setActiveIndex((current) => (current + 1) % suggestions.length);
        return true;
      }
      if (key === "ArrowUp") {
        setActiveIndex((current) => (current - 1 + suggestions.length) % suggestions.length);
        return true;
      }
      const active = suggestions[Math.min(activeIndex, suggestions.length - 1)];
      if (active === undefined) return false;
      if (key === "ArrowLeft" || key === "ArrowRight") return onHorizontalKey?.(key, active, activateKey) ?? false;
      if (key !== "Enter" && key !== "Tab") return false;
      onSelect(active);
      return true;
    },
    [activateKey, activeIndex, onHorizontalKey, onSelect, suggestions],
  );

  return { activeIndex, setActiveIndex, onKeyDown };
}

export function ComposerMentionMenu({
  listboxId = COMPOSER_MENTION_LISTBOX_ID,
  suggestions,
  activeIndex,
  onActiveIndexChange,
  onSelect,
  onToggleModels,
  humanLabel = false,
}: ComposerMentionMenuProps): ReactElement | null {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [side, setSide] = useState<ComposerMentionMenuSide>("top");
  const [moreBelow, setMoreBelow] = useState(false);
  // Rows change as the query narrows or a model list opens; recheck what hides below.
  useLayoutEffect(() => {
    if (listRef.current && suggestions) setMoreBelow(hasMoreBelow(listRef.current));
  }, [suggestions]);

  // Measured before paint, so a flipped menu never flashes on the cut-off side.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new suggestion list changes the menu height.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const anchor = menu?.parentElement?.getBoundingClientRect?.();
    if (!menu || !anchor) return;
    setSide(composerMentionMenuSide(anchor, menu.offsetHeight, window.innerHeight));
  }, [suggestions]);

  // Arrow keys move the active row; keep it visible inside the scrolling list.
  const activeKey = suggestions[activeIndex]?.key;
  useEffect(() => {
    if (activeKey === undefined) return;
    const option = listRef.current?.querySelector<HTMLElement>(
      `[id="${composerMentionOptionId({ key: activeKey }, listboxId)}"]`,
    );
    option?.scrollIntoView?.({ block: "nearest" });
  }, [activeKey, listboxId]);

  if (suggestions.length === 0) return null;

  const renderRow = (suggestion: ComposerMentionSuggestion, index: number): ReactElement => {
    const section = composerMentionSection(suggestion);
    const previous = suggestions[index - 1];
    const startsSection = previous === undefined || composerMentionSection(previous) !== section;
    const active = index === activeIndex;
    const optionProps = {
      id: composerMentionOptionId(suggestion, listboxId),
      role: "option",
      "aria-selected": active,
      onMouseMove: () => {
        if (!active) onActiveIndexChange(index);
      },
      onMouseDown: (event: { preventDefault: () => void }) => {
        // The editor keeps focus, so the caret stays where the tag goes.
        event.preventDefault();
        onSelect(suggestion);
      },
    } as const;
    return (
      <div key={suggestion.key}>
        {startsSection ? (
          <>
            {previous === undefined ? null : <Separator className="-mx-1 my-1 w-auto! bg-border/50" />}
            <div aria-hidden="true" className="px-2 pt-1.5 pb-1 text-xs font-medium text-muted-foreground">
              {humanLabel && section === "person" ? "Human" : SECTION_LABELS[section]}
            </div>
          </>
        ) : null}
        <div className={mentionRowVariants({ active })}>
          {suggestion.type === "agent" ? (
            <>
              <Item size="xs" {...optionProps} className={MENTION_OPTION_CLASS}>
                <ItemMedia className={MENTION_MEDIA_CLASS}>
                  <AgentModelBrandIcon model={{ id: suggestion.defaultModel.id, provider: suggestion.provider }} />
                </ItemMedia>
                <ItemContent className={MENTION_TEXT_CLASS}>
                  <ItemTitle className="shrink-0">@{suggestion.provider}</ItemTitle>
                  <span className={MENTION_DETAIL_CLASS}>{getAgentProviderLabel(suggestion.provider)}</span>
                </ItemContent>
              </Item>
              {suggestion.hasModels && onToggleModels ? (
                // A pointer shortcut only: a listbox holds options, and the keyboard opens the
                // list with Right, so the button stays out of the accessibility tree.
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  tabIndex={-1}
                  aria-hidden="true"
                  title="Choose a model (→)"
                  onMouseDown={(event) => {
                    event.preventDefault();
                    onToggleModels(suggestion);
                  }}
                  className="max-w-36 shrink-0 bg-background font-normal"
                >
                  <span className="truncate">{suggestion.defaultModel.label}</span>
                  <ChevronRight
                    data-icon="inline-end"
                    className={cn("text-muted-foreground transition-transform", suggestion.expanded && "rotate-90")}
                  />
                </Button>
              ) : null}
            </>
          ) : suggestion.type === "agent-model" ? (
            <Item size="xs" {...optionProps} className={MENTION_OPTION_CLASS}>
              {/* An empty media slot indents the model under its agent's name. */}
              <ItemMedia aria-hidden="true" className="size-6" />
              <ItemContent className={MENTION_TEXT_CLASS}>
                <ItemTitle className="block min-w-0 truncate font-normal">{suggestion.model.label}</ItemTitle>
                {suggestion.model.isDefault ? (
                  <span className={cn(MENTION_DETAIL_CLASS, "ml-auto shrink-0")}>Default</span>
                ) : null}
              </ItemContent>
            </Item>
          ) : suggestion.type === "person" ? (
            <Item size="xs" {...optionProps} className={MENTION_OPTION_CLASS}>
              <ItemMedia>
                <ChatPersonAvatar name={suggestion.name} avatarUrl={suggestion.avatarUrl} className="size-6!" />
              </ItemMedia>
              <ItemContent className={MENTION_TEXT_CLASS}>
                <ItemTitle className="block max-w-48 shrink-0 truncate">{suggestion.name}</ItemTitle>
                {displayEmail(suggestion.email) ? (
                  <span className={MENTION_DETAIL_CLASS}>{displayEmail(suggestion.email)}</span>
                ) : null}
              </ItemContent>
            </Item>
          ) : (
            <Item size="xs" {...optionProps} className={MENTION_OPTION_CLASS}>
              <ItemMedia className={MENTION_MEDIA_CLASS}>
                <FolderIcon className="size-3.5" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle className="block max-w-full truncate">{suggestion.name}</ItemTitle>
              </ItemContent>
            </Item>
          )}
        </div>
      </div>
    );
  };

  return (
    <div
      ref={menuRef}
      id={listboxId}
      role="listbox"
      aria-label="Mentions"
      data-side={side}
      className={composerMentionMenuVariants({ side })}
    >
      <div
        ref={listRef}
        onScroll={(event) => setMoreBelow(hasMoreBelow(event.currentTarget))}
        className="max-h-72 scroll-py-1 overflow-y-auto p-1"
      >
        {suggestions.map((suggestion, index) => {
          // A model row renders inside its agent's group below.
          if (suggestion.type === "agent-model") return null;
          const row = renderRow(suggestion, index);
          if (suggestion.type !== "agent" || !suggestion.expanded) return row;
          // An open model list is one group, so a screen reader names whose models these are.
          return (
            <Fragment key={suggestion.key}>
              {row}
              {/* biome-ignore lint/a11y/useSemanticElements: a listbox groups options with role="group"; a fieldset groups form controls. */}
              <div role="group" aria-label={`@${suggestion.provider} models`}>
                {suggestions.map((model, modelIndex) =>
                  model.type === "agent-model" && model.provider === suggestion.provider
                    ? renderRow(model, modelIndex)
                    : null,
                )}
              </div>
            </Fragment>
          );
        })}
      </div>
      {/* A fade while rows hide below, so a list that ends on a whole row still reads as scrollable. */}
      {moreBelow ? (
        <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-linear-to-t from-popover" />
      ) : null}
    </div>
  );
}

function hasMoreBelow(list: HTMLElement): boolean {
  return list.scrollTop + list.clientHeight < list.scrollHeight - 1;
}
