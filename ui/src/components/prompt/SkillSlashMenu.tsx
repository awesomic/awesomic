import { type Dispatch, type ReactElement, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import type { Skill } from "../../api/skills";
import { cn } from "../ui/cn";
import { appScopeLabel, type ComposerApp } from "./AppChip";

export const SKILL_SLASH_LISTBOX_ID = "skill-slash-listbox";

/** One `/` menu row. Skills and installed apps share the menu, the keyboard
 *  ring, and the composer's selection limit. */
export type SlashMenuItem = { kind: "skill"; skill: Skill } | { kind: "app"; app: ComposerApp };

interface SkillSlashMenuProps {
  items: readonly SlashMenuItem[];
  activeIndex: number;
  onActiveIndexChange: Dispatch<SetStateAction<number>>;
  onSelect: (item: SlashMenuItem) => void;
}

interface SkillSlashMenuNavigation {
  activeIndex: number;
  setActiveIndex: Dispatch<SetStateAction<number>>;
  onKeyDown: (key: string, shiftKey: boolean) => boolean;
}

function slashMenuItemId(item: SlashMenuItem): string {
  return item.kind === "skill" ? item.skill.id : item.app.installationId;
}

export function slashMenuOptionId(item: SlashMenuItem): string {
  return `${SKILL_SLASH_LISTBOX_ID}-${item.kind}-${slashMenuItemId(item)}`;
}

export function useSkillSlashMenuNavigation(
  items: readonly SlashMenuItem[],
  onSelect: (item: SlashMenuItem) => void,
): SkillSlashMenuNavigation {
  const [activeIndex, setActiveIndex] = useState(0);
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;

  // A new list starts on its first row. The composer rebuilds the list on every
  // keystroke, so set state only when the highlight actually moves: an
  // unconditional reset queued one more render per keystroke, and a burst of
  // typing on a busy page stacked those into "Maximum update depth exceeded".
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new list is the trigger.
  useEffect(() => {
    if (activeIndexRef.current !== 0) setActiveIndex(0);
  }, [items]);

  const onKeyDown = useCallback(
    (key: string, shiftKey: boolean): boolean => {
      if (items.length === 0) return false;
      if (key === "ArrowDown") {
        setActiveIndex((current) => (current + 1) % items.length);
        return true;
      }
      if (key === "ArrowUp") {
        setActiveIndex((current) => (current - 1 + items.length) % items.length);
        return true;
      }
      if (shiftKey || (key !== "Enter" && key !== "Tab")) return false;

      const selected = items[Math.min(activeIndex, items.length - 1)];
      if (!selected) return false;
      onSelect(selected);
      return true;
    },
    [activeIndex, items, onSelect],
  );

  return { activeIndex, setActiveIndex, onKeyDown };
}

export function SkillSlashMenu({
  items,
  activeIndex,
  onActiveIndexChange,
  onSelect,
}: SkillSlashMenuProps): ReactElement | null {
  if (items.length === 0) return null;

  // Arrow keys walk `items` as one flat ring, so the group headers are drawn
  // from the same array the navigation indexes — never a second ordering.
  const skillRows = items.filter((item) => item.kind === "skill");
  const appRows = items.filter((item) => item.kind === "app");
  const groups = [
    { label: "Skills", from: 0, rows: skillRows },
    { label: "Apps", from: skillRows.length, rows: appRows },
  ].filter((group) => group.rows.length > 0);

  return (
    <div
      id={SKILL_SLASH_LISTBOX_ID}
      role="listbox"
      aria-label="Project skills and apps"
      className="absolute right-2 bottom-full left-2 mb-2 w-auto overflow-hidden rounded-md border border-border bg-popover shadow-lg sm:right-auto sm:w-80"
    >
      <div className="max-h-56 overflow-y-auto">
        {groups.map((group) => (
          <div key={group.label} role="group" aria-label={group.label}>
            <div className="border-b border-border px-3 py-2 text-xs font-medium text-muted-foreground">
              {group.label}
            </div>
            <div className="p-1">
              {group.rows.map((item, rowIndex) => {
                const index = group.from + rowIndex;
                return (
                  <button
                    key={slashMenuOptionId(item)}
                    id={slashMenuOptionId(item)}
                    role="option"
                    aria-selected={index === activeIndex}
                    type="button"
                    onFocus={() => onActiveIndexChange(index)}
                    onMouseMove={() => onActiveIndexChange(index)}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      onSelect(item);
                    }}
                    className={cn(
                      "flex w-full flex-col rounded-sm px-3 py-2 text-left transition-colors",
                      index === activeIndex ? "bg-accent text-accent-foreground" : "text-foreground hover:bg-muted",
                    )}
                  >
                    {item.kind === "skill" ? (
                      <>
                        <span className="text-sm font-medium">{`/${item.skill.slug}`}</span>
                        <span className="line-clamp-1 text-xs text-muted-foreground">{item.skill.description}</span>
                      </>
                    ) : (
                      <>
                        <span className="text-sm font-medium">{item.app.displayName}</span>
                        <span className="line-clamp-1 text-xs text-muted-foreground">
                          {appScopeLabel(item.app.scopeType)}
                        </span>
                      </>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
