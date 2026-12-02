import { AWESOMIC_SETTINGS_PATH } from "./awesomic-paths";
import { PLANS_GROUP_LABEL } from "./billing/billing-visible";
import { BLACK_FRIDAY_APP_PATH } from "./black-friday";

/** Sections of the settings hub. The hub layout and its mobile index read this one list. */

export const SETTINGS_INDEX_PATH = "/settings";
/** Settings → Models: personal AI plans, this server's AI keys and, for a setup-link owner, a sign-in email. */
export const MODELS_SETTINGS_PATH = "/settings/models";

export type SettingsSectionId =
  | "account"
  | "agent"
  | "models"
  | "keychain"
  | "connected"
  | "team"
  | "company"
  | "awesomic"
  | "billing"
  | "black-friday"
  | "usage";
/** The highlight on the Black Friday item, in Settings. */
export const BLACK_FRIDAY_BADGE = "Sale";

export type SettingsGroupId = "personal" | "team" | "plans";

export interface SettingsNavItem {
  id: SettingsSectionId;
  label: string;
  path: string;
  /** A short highlight beside the label, e.g. "Sale". */
  badge?: string;
}

export interface SettingsNavGroup {
  id: SettingsGroupId;
  label: string;
  items: SettingsNavItem[];
}

interface SettingsNavUser {
  role?: string | null;
  teamRole?: string | null;
}

/** Team settings are for the team owner and global admins; the page enforces the same rule. */
export function canManageTeamSettings(user: SettingsNavUser | null | undefined): boolean {
  return user?.teamRole === "owner" || user?.role === "admin";
}

export function buildSettingsNav(input: {
  user: SettingsNavUser | null | undefined;
  nativeShell: boolean;
  billingVisible?: boolean;
  /** The account works with talent. Any member of such an account may edit the company profile. */
  talentLinked: boolean;
  /** An admin of an open-source Studio that can connect to Awesomic. */
  awesomicVisible?: boolean;
  /** The Black Friday campaign is on and the person can see it (`useBlackFridayOffer`). */
  blackFridayVisible?: boolean;
}): SettingsNavGroup[] {
  const groups: SettingsNavGroup[] = [
    {
      id: "personal",
      label: "Personal",
      items: [
        { id: "account", label: "Account", path: "/settings/account" },
        { id: "agent", label: "Agent", path: "/settings/agent" },
        { id: "models", label: "Models", path: MODELS_SETTINGS_PATH },
        { id: "keychain", label: "Keychain", path: "/settings/keychain" },
        { id: "connected", label: "Connected", path: "/settings/connected" },
      ],
    },
    {
      id: "team",
      label: "Team",
      items: [
        ...(canManageTeamSettings(input.user) ? [{ id: "team" as const, label: "Team", path: "/settings/team" }] : []),
        ...(input.talentLinked
          ? [{ id: "company" as const, label: "Company profile", path: "/settings/company" }]
          : []),
        ...(input.awesomicVisible
          ? [{ id: "awesomic" as const, label: "Awesomic", path: AWESOMIC_SETTINGS_PATH }]
          : []),
      ],
    },
    {
      id: "plans",
      label: PLANS_GROUP_LABEL,
      items: [
        // Purchases are unavailable inside the native shells, so Billing is not offered there.
        ...(input.nativeShell || input.billingVisible === false
          ? []
          : [{ id: "billing" as const, label: "Plans & pricing", path: "/settings/billing" }]),
        ...(input.blackFridayVisible && !input.nativeShell && input.billingVisible !== false
          ? [
              {
                id: "black-friday" as const,
                label: "Black Friday",
                path: BLACK_FRIDAY_APP_PATH,
                badge: BLACK_FRIDAY_BADGE,
              },
            ]
          : []),
        { id: "usage", label: "Usage", path: "/settings/usage" },
      ],
    },
  ];
  return groups.filter((group) => group.items.length > 0);
}

/** The team settings page's own sections, in tab order. `general` is the page without a `tab`. */
export const TEAM_SETTINGS_TABS = [
  { id: "general", label: "General" },
  { id: "members", label: "Members" },
  { id: "groups", label: "Groups" },
  { id: "invites", label: "Invites" },
  { id: "connected", label: "Connected (team)" },
] as const;

export type TeamSettingsTabId = (typeof TEAM_SETTINGS_TABS)[number]["id"];

export interface SettingsPanelItem {
  /** Unique within the panel: a section id, or `team:<tab>` for a team tab. */
  key: string;
  label: string;
  path: string;
  /** Icon key: a settings section, or `referrals`. */
  icon: SettingsSectionId | "referrals";
  badge?: string;
}

export interface SettingsPanelGroup {
  id: SettingsGroupId;
  label: string;
  items: SettingsPanelItem[];
}

/**
 * The settings panel beside the icon rail. The Team page's tabs become panel items (the page then shows
 * no tab row of its own) and Referrals joins Plans & spend: it was only reachable from the account menu.
 */
export function buildSettingsPanelNav(
  input: Parameters<typeof buildSettingsNav>[0] & {
    referralsVisible: boolean;
  },
): SettingsPanelGroup[] {
  return buildSettingsNav(input).map((group) => {
    const items: SettingsPanelItem[] = group.items.flatMap((item): SettingsPanelItem[] => {
      if (item.id !== "team") {
        return [
          {
            key: item.id,
            label: item.label,
            path: item.path,
            icon: item.id,
            ...(item.badge ? { badge: item.badge } : {}),
          },
        ];
      }
      return TEAM_SETTINGS_TABS.map((tab) => ({
        key: `team:${tab.id}`,
        label: tab.label,
        path: teamSettingsTabPath(tab.id),
        icon: "team" as const,
      }));
    });
    if (group.id === "plans" && input.referralsVisible) {
      items.push({ key: "referrals", label: "Referrals", path: "/referrals", icon: "referrals" });
    }
    return { id: group.id, label: group.label, items };
  });
}

export function teamSettingsTabPath(tab: TeamSettingsTabId): string {
  return tab === "general" ? "/settings/team" : `/settings/team?tab=${tab}`;
}

/** Whether a panel item is the open page. Team items also compare the `tab` query; `general` is the one without it. */
export function isSettingsPanelItemActive(item: SettingsPanelItem, pathname: string, search: string): boolean {
  if (item.key.startsWith("team:")) {
    if (pathname !== "/settings/team") return false;
    const tab = new URLSearchParams(search).get("tab");
    const known = TEAM_SETTINGS_TABS.some((candidate) => candidate.id === tab);
    return `team:${known && tab ? tab : "general"}` === item.key;
  }
  return pathname === item.path || pathname.startsWith(`${item.path}/`);
}
