import { Bot, Clapperboard, LayoutGrid, Sparkles, Star, Upload, WandSparkles } from "lucide-react";
import type { ComponentType } from "react";
import { Link, useLocation } from "react-router-dom";
import { type ExploreType, exploreCategoryHref, readExploreType } from "../../../lib/explore-url-state";
import { MADE_WITH_AWESOMIC_VISIBLE } from "../../../lib/hosted-surfaces";
import { useVideoStudioEnabled } from "../../../lib/video-studio-availability";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../../ui";

const ALL_CATEGORIES: ReadonlyArray<{ type: ExploreType; label: string; icon: ComponentType }> = [
  { type: "featured", label: "Featured", icon: Star },
  { type: "made", label: "Made with Awesomic", icon: Sparkles },
  { type: "agents", label: "Agents", icon: Bot },
  { type: "skills", label: "Skills", icon: WandSparkles },
  { type: "apps", label: "Apps", icon: LayoutGrid },
];
const CATEGORIES = ALL_CATEGORIES.filter(({ type }) => MADE_WITH_AWESOMIC_VISIBLE || type !== "made");

/** Level two for Explore: the catalog categories that used to be tabs on the page, plus Video Studio (while an admin has it on) and submissions. */
export function ExplorePanel() {
  const { pathname, search } = useLocation();
  const videoStudioEnabled = useVideoStudioEnabled();
  const onCatalog = pathname === "/explore";
  const params = new URLSearchParams(onCatalog ? search : "");
  const type = readExploreType(params);
  return (
    <nav aria-label="Explore sections">
      <SidebarMenu>
        {CATEGORIES.map(({ type: value, label, icon: Icon }) => (
          <SidebarMenuItem key={value}>
            <SidebarMenuButton asChild isActive={onCatalog && type === value} className="[&>svg]:size-3.5">
              <Link to={exploreCategoryHref(params, value)} viewTransition>
                <Icon />
                <span className="truncate">{label}</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
        <li aria-hidden="true" className="mx-2 my-2 h-px bg-sidebar-border" />
        {videoStudioEnabled && (
          <SidebarMenuItem>
            <SidebarMenuButton asChild isActive={pathname.startsWith("/video-studio")} className="[&>svg]:size-3.5">
              <Link to="/video-studio" viewTransition>
                <Clapperboard />
                <span className="truncate">Video Studio</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        )}
        {MADE_WITH_AWESOMIC_VISIBLE && (
          <SidebarMenuItem>
            <SidebarMenuButton asChild isActive={pathname.startsWith("/submissions")} className="[&>svg]:size-3.5">
              <Link to="/submissions" viewTransition>
                <Upload />
                <span className="truncate">My submissions</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        )}
      </SidebarMenu>
    </nav>
  );
}
