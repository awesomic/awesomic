import { cva } from "class-variance-authority";
import { Download, LifeBuoy } from "lucide-react";
import { type ComponentType, useEffect, useRef, useState } from "react";
import { SUPPORT_CHAT_INSTALLED, showSupportMessenger } from "../../lib/support-messenger";
import { useSupportMessengerStore } from "../../stores/support-messenger-store";
import { formatUnreadCount } from "../project/sidebar-navigation-helpers";
import { useNeedsYou } from "../recents/use-needs-you";
import { DownloadAppsDialog } from "../shell/DownloadAppsDialog";
import { shouldShowDownloadApps } from "../shell/download-apps-visibility";
import { Badge, Button } from "../ui";
import { SWIPE_CLOSE_EXEMPT_ATTR } from "../ui/use-swipe-to-close";
import { railBadge } from "./rail-badge";
import type { NavSectionId } from "./section-for-path";
import type { NavSection } from "./sections";

/**
 * One tile of the row, on a ghost `Button` of size `media`, which no size rule pins. The open section is
 * shown by its frame and fill, read from `data-active`; the weight stays the same. The frame is a ring, not
 * a border: the button's own border is transparent and unlayered, so only `!` could recolour it. `!` is left
 * on the corner radius alone, for the same reason.
 */
const tileVariants = cva(
  "relative h-19 min-w-22 shrink-0 snap-start flex-col gap-1 rounded-2xl! px-4 text-xs font-medium whitespace-nowrap text-sidebar-foreground/70 ring-1 ring-sidebar-border ring-inset data-[active=true]:bg-foreground/6 data-[active=true]:text-sidebar-foreground data-[active=true]:ring-foreground/6",
);

function Tile({
  icon: Icon,
  label,
  active = false,
  badge,
  ariaLabel,
  disabled,
  onClick,
}: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  active?: boolean;
  badge?: string | null;
  ariaLabel?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="media"
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel ?? label}
      aria-current={active ? "true" : undefined}
      data-active={active ? "true" : undefined}
      className={tileVariants()}
    >
      <span className="relative">
        <Icon className="size-5" />
        {badge ? (
          <Badge size="sm" aria-hidden="true" className="absolute -top-1.5 left-3 tabular-nums">
            {badge}
          </Badge>
        ) : null}
      </span>
      <span>{label}</span>
    </Button>
  );
}

/**
 * Level one of the navigation in the phone's Menu sheet: the rail laid flat. The same sections as the
 * desktop rail, then Help and Get app, as big buttons in a row that scrolls sideways. A tap changes the
 * panel under the row, not the page behind the sheet.
 */
export function MobileNavRail({
  sections,
  active,
  onSelect,
}: {
  sections: readonly NavSection[];
  active: NavSectionId;
  onSelect: (id: NavSectionId) => void;
}) {
  const counts = useNeedsYou().byZone;
  const supportReady = useSupportMessengerStore((state) => state.ready);
  // Inside the ToDesktop or iOS shells the visitor already has the app.
  const showDownload = shouldShowDownloadApps();
  const [downloadOpen, setDownloadOpen] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);

  // The open section is brought into view, so a section past the edge (Admin) is not left hidden.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `active` is the trigger
  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: "nearest", inline: "center" });
  }, [active]);

  return (
    <nav aria-label="Sections" className="shrink-0">
      <ul
        ref={listRef}
        {...{ [SWIPE_CLOSE_EXEMPT_ATTR]: "" }}
        className="no-scrollbar flex snap-x scroll-px-3 gap-1 overflow-x-auto px-3 py-2"
      >
        {sections.map((section) => {
          const badge = railBadge(section.id, counts);
          return (
            <li key={section.id} className="shrink-0">
              <Tile
                icon={section.icon}
                label={section.railLabel ?? section.label}
                active={section.id === active}
                badge={badge ? (formatUnreadCount(badge.count) ?? (badge.dot ? "•" : null)) : null}
                ariaLabel={badge?.ariaLabel ?? section.label}
                onClick={() => onSelect(section.id)}
              />
            </li>
          );
        })}
        {SUPPORT_CHAT_INSTALLED && (
          <li className="shrink-0">
            {/* Always listed, as on the desktop rail; disabled until the support messenger is booted for this user. */}
            <Tile icon={LifeBuoy} label="Help" disabled={!supportReady} onClick={() => showSupportMessenger()} />
          </li>
        )}
        {showDownload && (
          <li className="shrink-0">
            <Tile icon={Download} label="Get app" ariaLabel="Download apps" onClick={() => setDownloadOpen(true)} />
            <DownloadAppsDialog open={downloadOpen} onOpenChange={setDownloadOpen} />
          </li>
        )}
      </ul>
    </nav>
  );
}
