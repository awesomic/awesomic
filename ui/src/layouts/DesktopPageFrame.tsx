import { ArrowLeft } from "lucide-react";
import { type CSSProperties, Suspense } from "react";
import { Outlet } from "react-router-dom";
import { Button } from "@/components/ui";
import { useLeavePage } from "@/hooks/use-leave-page";
import { useMacTrafficLightClearanceVars } from "@/hooks/use-mac-traffic-light-clearance";
import { isDesktopApp } from "@/lib/desktop-shell";

/**
 * Height of the frame's title bar. Read by `.h-app-screen` / `.min-h-app-screen`
 * (index.css), so a full-window page inside the frame fits under the bar instead
 * of running 56px past the bottom of the window.
 */
const TITLE_BAR_HEIGHT_VAR = "--desktop-title-bar-height";

function PageFallback() {
  return (
    <div className="flex h-full items-center justify-center" role="status" aria-label="Loading">
      <div className="size-6 animate-spin rounded-full border-2 border-foreground border-t-transparent" />
    </div>
  );
}

/**
 * Window chrome for full-window pages that render outside the studio shell
 * (settings, admin, profiles, showcase, share previews). The desktop app has no
 * browser URL bar or back button and macOS paints its traffic lights over the
 * top-left of the page, so in the ToDesktop shell these pages get a title bar
 * that drags the window, clears the traffic lights, and carries Back. In the
 * browser and the iOS shell the page renders untouched.
 */
export function DesktopPageFrame() {
  const leave = useLeavePage();
  const macTrafficLightClearance = useMacTrafficLightClearanceVars();
  if (!isDesktopApp()) return <Outlet />;

  return (
    <div className="flex h-app-screen flex-col bg-background">
      {/* Same height as the studio shell header, so the traffic lights sit centered in it too. */}
      <header
        data-desktop-page-title-bar
        style={macTrafficLightClearance}
        className="style-mira app-region-drag flex h-14 shrink-0 items-center border-b border-border/60 bg-background pr-3 pl-[max(0.75rem,var(--mac-traffic-light-clearance,0px))]"
      >
        <Button variant="ghost" size="sm" className="app-region-no-drag gap-2" onClick={leave}>
          <ArrowLeft className="size-4" />
          Back
        </Button>
      </header>
      <div
        className="relative min-h-0 flex-1 overflow-y-auto"
        style={{ [TITLE_BAR_HEIGHT_VAR]: "3.5rem" } as CSSProperties}
      >
        <Suspense fallback={<PageFallback />}>
          <Outlet />
        </Suspense>
      </div>
    </div>
  );
}
