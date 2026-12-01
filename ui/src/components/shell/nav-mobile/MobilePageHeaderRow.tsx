import type { ReactElement, ReactNode } from "react";
import { SidebarTrigger } from "@/components/ui";

/**
 * The phone's top row on a main tab: the round menu button that opens the
 * sidebar, then whatever the page puts beside it. The row owns its 44px
 * height — the phone's search-field height — so the button sits on the same
 * spot on every tab, whether or not the page fills the rest of the row.
 */
export function MobilePageHeaderRow({ children }: { children?: ReactNode }): ReactElement {
  return (
    <div className="mb-4 flex h-11 items-center gap-3 not-phone:hidden">
      <SidebarTrigger className="size-10! shrink-0 rounded-full! border! border-border! bg-background! shadow-xs [&_svg]:size-5!" />
      {children}
    </div>
  );
}
