import { Tag } from "lucide-react";
import { useEffect } from "react";
import { Link, useLocation } from "react-router-dom";
import { useBlackFridayOffer } from "../../hooks/use-black-friday-offer";
import { BLACK_FRIDAY_APP_PATH } from "../../lib/black-friday";
import { useBlackFridayFlag } from "../../lib/black-friday-ui-state";
import { useAuthStore } from "../../stores/auth-store";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui";
import { RailIcon, railItemClass } from "./NavRailItem";

/**
 * Black Friday's own rail item, shown only while the campaign is on for this person. A pulsing dot on the
 * icon draws the eye until the person opens the page for the first time; after that the dot never comes back.
 * The pulse stops under `prefers-reduced-motion`, leaving the solid dot.
 */
export function BlackFridayRailItem() {
  const { visible } = useBlackFridayOffer();
  const { pathname } = useLocation();
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const [seen, markSeen] = useBlackFridayFlag("pageSeen", userId);
  const active = pathname === BLACK_FRIDAY_APP_PATH;
  // Only a visit while the offer is on counts: the dot is for the first look at the packs.
  useEffect(() => {
    if (visible && active) markSeen();
  }, [visible, active, markSeen]);
  if (!visible) return null;
  return (
    <li className="w-full">
      <Tooltip>
        <TooltipTrigger asChild>
          <Link
            to={BLACK_FRIDAY_APP_PATH}
            viewTransition
            aria-label="Black Friday"
            aria-current={active ? "page" : undefined}
            data-active={active ? "true" : undefined}
            className={railItemClass}
          >
            <RailIcon active={active}>
              <Tag className="size-4.5 text-primary" />
              {seen ? null : (
                <span aria-hidden="true" className="absolute -top-0.5 -right-1 flex size-2.5">
                  <span className="absolute inline-flex size-full rounded-full bg-primary opacity-60 motion-safe:animate-ping" />
                  <span className="relative inline-flex size-2.5 rounded-full bg-primary ring-2 ring-sidebar" />
                </span>
              )}
            </RailIcon>
            {/* Two centred lines, so the name fits the rail's width like "Settings" does. */}
            <span className="flex flex-col items-center text-nav-rail leading-tight font-medium whitespace-nowrap">
              <span>Black</span>
              <span>Friday</span>
            </span>
          </Link>
        </TooltipTrigger>
        <TooltipContent side="right" sideOffset={8}>
          Black Friday packs
        </TooltipContent>
      </Tooltip>
    </li>
  );
}
