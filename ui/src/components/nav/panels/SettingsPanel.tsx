import {
  BarChart3,
  Building2,
  Cloud,
  Folder,
  Gift,
  KeyRound,
  type LucideIcon,
  Plug,
  Settings2,
  Tag,
  User,
  Wallet,
  Zap,
} from "lucide-react";
import { useEffect } from "react";
import { Link, useLocation } from "react-router-dom";
import { useBlackFridayOffer } from "../../../hooks/use-black-friday-offer";
import { useOpenPlanRequestCount } from "../../../hooks/use-open-plan-request-count";
import { useBillingVisible } from "../../../lib/internal-admission";
import { isNativeShell } from "../../../lib/runtime-platform";
import { buildSettingsPanelNav, isSettingsPanelItemActive, type SettingsPanelItem } from "../../../lib/settings-nav";
import { useAuthStore } from "../../../stores/auth-store";
import { useAwesomicConnectionStore } from "../../../stores/awesomic-connection-store";
import { useTalentLinked } from "../../settings/talent/use-talent-settings";
import {
  Badge,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../../ui";
import { sectionForPath } from "../section-for-path";

const ICONS: Record<SettingsPanelItem["icon"], LucideIcon> = {
  account: User,
  agent: Settings2,
  models: Zap,
  keychain: KeyRound,
  connected: Plug,
  team: Folder,
  company: Building2,
  awesomic: Cloud,
  billing: Wallet,
  "black-friday": Tag,
  usage: BarChart3,
  referrals: Gift,
};

/** Level two for Settings: the same panel as every other section, grouped Personal, Team, Plans & spend. */
export function SettingsPanel() {
  const { pathname, search } = useLocation();
  const user = useAuthStore((s) => s.user);
  const talentLinked = useTalentLinked();
  const billingVisible = useBillingVisible();
  const blackFriday = useBlackFridayOffer();
  const purchasesAvailable = billingVisible && !isNativeShell();
  const planRequests = useOpenPlanRequestCount(purchasesAvailable);
  // Moving between settings pages leaves no trail; the first page opened from another section keeps the one behind it.
  const inSettings = sectionForPath(pathname) === "settings";
  const awesomic = useAwesomicConnectionStore((s) => s.connection);
  const loadAwesomic = useAwesomicConnectionStore((s) => s.load);
  useEffect(() => {
    void loadAwesomic();
  }, [loadAwesomic]);
  const groups = buildSettingsPanelNav({
    user,
    nativeShell: isNativeShell(),
    talentLinked,
    billingVisible,
    awesomicVisible: awesomic?.enabled === true && awesomic.canManage,
    referralsVisible: purchasesAvailable,
    blackFridayVisible: blackFriday.visible,
  });
  return (
    <nav aria-label="Settings sections" className="flex flex-col gap-3">
      {groups.map((group) => (
        <SidebarGroup key={group.id} className="p-0">
          <SidebarGroupLabel className="phone:h-9 phone:text-sm">{group.label}</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {group.items.map((item) => {
                const Icon = ICONS[item.icon];
                const active = isSettingsPanelItemActive(item, pathname, search);
                return (
                  <SidebarMenuItem key={item.key}>
                    <SidebarMenuButton asChild isActive={active} className="[&>svg]:size-3.5">
                      <Link to={item.path} replace={inSettings} aria-current={active ? "page" : undefined}>
                        <Icon />
                        <span className="truncate">{item.label}</span>
                      </Link>
                    </SidebarMenuButton>
                    {item.badge ? (
                      <Badge variant="default" size="sm" className="absolute top-1.5 right-1.5 uppercase">
                        {item.badge}
                      </Badge>
                    ) : null}
                    {item.key === "billing" && planRequests > 0 ? (
                      <SidebarMenuBadge aria-label={`${planRequests} plan requests`}>{planRequests}</SidebarMenuBadge>
                    ) : null}
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      ))}
    </nav>
  );
}
