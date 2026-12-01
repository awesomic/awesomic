import type { LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import { cn } from "@/components/ui/cn";

export interface MobileNavRowItem {
  key: string;
  label: string;
  icon: LucideIcon;
  active?: boolean;
  onSelect: () => void;
}

interface MobileSurfaceNavRowProps {
  ariaLabel: string;
  /** Views this surface opens and returns from. */
  views: MobileNavRowItem[];
  /** Ways off this surface, kept at the end of the row. */
  exits: MobileNavRowItem[];
}

/**
 * A desktop rail laid on its side under a mobile header: the views this surface
 * can open, then the ways out, at the end of the row. The surface you are
 * already on is not in the row, so nothing is highlighted at rest.
 *
 * Every control is the same fixed 44px, which is what makes the rhythm a
 * property of the row rather than of how many buttons a given page happens to
 * have. Stretching them to fill the width instead made the step depend on the
 * count — five panels and two exits stepped 58.4px, then 52.2, then 46, and
 * the header above ran at 36px on a 40px step, so the two rows never lined up.
 * The 44px floor itself was never breached (`min-w-11` held it); what broke
 * was the rhythm. The views scroll when they no longer fit; the ways out keep
 * their place at the end where a thumb can always reach them.
 */
export function MobileSurfaceNavRow({ ariaLabel, views, exits }: MobileSurfaceNavRowProps): ReactElement {
  return (
    <nav
      aria-label={ariaLabel}
      className="flex shrink-0 items-stretch gap-1 border-b border-border px-1 py-1 not-phone:hidden"
    >
      <div className="no-scrollbar -mx-1 flex min-w-0 flex-1 items-stretch gap-1 overflow-x-auto px-1">
        {views.map((item) => (
          <RowButton key={item.key} item={item} />
        ))}
      </div>
      {exits.map((item) => (
        <RowButton key={item.key} item={item} />
      ))}
    </nav>
  );
}

function RowButton({ item }: { item: MobileNavRowItem }): ReactElement {
  const { label, icon: Icon, active, onSelect } = item;
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active === undefined ? undefined : active}
      onClick={onSelect}
      className={cn(
        "flex size-11 shrink-0 items-center justify-center rounded-lg text-sidebar-foreground transition-colors active:bg-sidebar-accent [&_svg]:size-5",
        active && "bg-sidebar-accent text-sidebar-accent-foreground",
      )}
    >
      <Icon />
    </button>
  );
}
