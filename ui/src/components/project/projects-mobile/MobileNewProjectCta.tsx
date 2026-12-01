import { Plus } from "lucide-react";
import { Link } from "react-router-dom";
import { PlusSignIcon } from "@/components/maia/hugeicons";
import { DisabledReasonTooltip } from "@/components/team-plans/disabled-reason-tooltip";
import { Button, ScopedIcon } from "@/components/ui";

type MobileNewProjectCtaProps = ({ to: string; onClick?: never } | { onClick: () => void; to?: never }) & {
  /** Button copy; defaults to "New project". */
  label?: string;
  /** Why a project can't be created (a Free member); unset when it can. */
  disabledReason?: string | undefined;
};

/**
 * The phone header row's create button, for the one phone shell the floating CTA skips: a phone
 * held sideways. Pair it with `MobileNewProjectCta` so each phone screen shows exactly one.
 */
export const MOBILE_HEADER_CREATE_CLASS = "hidden h-11! shrink-0 font-normal! phone-landscape:inline-flex";

export function MobileNewProjectCta({ onClick, to, label = "New project", disabledReason }: MobileNewProjectCtaProps) {
  const className = "h-12! w-full rounded-full! font-normal! shadow-lg";
  // Same width as the bottom nav — its centred `max-w-xl` column on a wide phone shell
  // too — plus the Recents composer's 12px gap above it and pill shape.
  // Hidden by the shell question (`not-phone`), not a width. A phone held sideways (844-956px,
  // past `md`) keeps the phone shell but is only ~400-466px tall: a floating button stacked on
  // the tab bar would sit on the first row of tiles, so there the page puts its create button in
  // the phone header row instead (`MOBILE_HEADER_CREATE_CLASS`) and this one stays hidden.
  return (
    <div className="fixed right-[calc(var(--app-inset-right)+0.75rem)] bottom-[calc(var(--app-inset-bottom)+5rem)] left-[calc(var(--app-inset-left)+0.75rem)] z-40 phone-wide:mx-auto phone-wide:max-w-xl phone-landscape:hidden animate-in fade-in slide-in-from-bottom-4 duration-300 ease-[var(--ease-out)] motion-reduce:animate-none not-phone:hidden">
      <DisabledReasonTooltip reason={disabledReason} className="w-full">
        {to && !disabledReason ? (
          <Button asChild className={className}>
            <Link to={to}>
              <ScopedIcon lucide={Plus} hugeicons={PlusSignIcon} className="size-4" />
              {label}
            </Link>
          </Button>
        ) : (
          <Button type="button" onClick={onClick} disabled={!!disabledReason} className={className}>
            <ScopedIcon lucide={Plus} hugeicons={PlusSignIcon} className="size-4" />
            {label}
          </Button>
        )}
      </DisabledReasonTooltip>
    </div>
  );
}
