import { describe, expect, test } from "bun:test";
import {
  buildSettingsNav,
  buildSettingsPanelNav,
  canManageTeamSettings,
  isSettingsPanelItemActive,
  SETTINGS_INDEX_PATH,
  TEAM_SETTINGS_TABS,
} from "../settings-nav";

function paths(input: Parameters<typeof buildSettingsNav>[0]): string[] {
  return buildSettingsNav(input).flatMap((group) => group.items.map((item) => item.path));
}

describe("settings nav", () => {
  test("a regular member on the web sees every personal and plan section but not Team", () => {
    expect(paths({ user: { role: "user", teamRole: "member" }, nativeShell: false, talentLinked: false })).toEqual([
      "/settings/account",
      "/settings/agent",
      "/settings/models",
      "/settings/keychain",
      "/settings/connected",
      "/settings/billing",
      "/settings/usage",
    ]);
  });

  test("Black Friday sits right under Plans & pricing while the campaign is visible, and nowhere else", () => {
    const member = { user: { role: "user", teamRole: "member" }, talentLinked: false };
    const on = paths({ ...member, nativeShell: false, blackFridayVisible: true });
    expect(on.indexOf("/settings/black-friday")).toBe(on.indexOf("/settings/billing") + 1);
    expect(paths({ ...member, nativeShell: false })).not.toContain("/settings/black-friday");
    expect(paths({ ...member, nativeShell: true, blackFridayVisible: true })).not.toContain("/settings/black-friday");
    expect(paths({ ...member, nativeShell: false, billingVisible: false, blackFridayVisible: true })).not.toContain(
      "/settings/black-friday",
    );
  });

  test("team owners and global admins get the Team section", () => {
    expect(paths({ user: { role: "user", teamRole: "owner" }, nativeShell: false, talentLinked: false })).toContain(
      "/settings/team",
    );
    expect(paths({ user: { role: "admin", teamRole: "member" }, nativeShell: false, talentLinked: false })).toContain(
      "/settings/team",
    );
    expect(canManageTeamSettings({ role: "user", teamRole: "admin" })).toBe(false);
    expect(canManageTeamSettings(null)).toBe(false);
  });

  test("native shells hide Billing, matching the account menus", () => {
    const native = paths({ user: { role: "user", teamRole: "owner" }, nativeShell: true, talentLinked: false });
    expect(native).not.toContain("/settings/billing");
    expect(native).toContain("/settings/usage");
  });

  test("invite-only deployments hide billing even in a browser shell", () => {
    const superNav = paths({
      user: { role: "user", teamRole: "owner" },
      nativeShell: false,
      billingVisible: false,
      talentLinked: false,
    });
    expect(superNav).not.toContain("/settings/billing");
    expect(superNav).toContain("/settings/usage");
  });

  test("groups with no visible item are dropped", () => {
    const groups = buildSettingsNav({
      user: { role: "user", teamRole: "member" },
      nativeShell: false,
      talentLinked: false,
    });
    expect(groups.map((group) => group.id)).toEqual(["personal", "plans"]);
  });

  test("an account that works with talent gets Company profile, whatever the member's team role", () => {
    const member = buildSettingsNav({
      user: { role: "user", teamRole: "member" },
      nativeShell: false,
      talentLinked: true,
    });
    expect(member.find((group) => group.id === "team")?.items).toEqual([
      { id: "company", label: "Company profile", path: "/settings/company" },
    ]);

    const owner = paths({ user: { role: "user", teamRole: "owner" }, nativeShell: false, talentLinked: true });
    expect(owner).toEqual(expect.arrayContaining(["/settings/team", "/settings/company"]));
    expect(paths({ user: { role: "user", teamRole: "owner" }, nativeShell: false, talentLinked: false })).not.toContain(
      "/settings/company",
    );
  });

  test("the hub index is the parent of every section path", () => {
    for (const path of paths({ user: { role: "admin", teamRole: "owner" }, nativeShell: false, talentLinked: true })) {
      expect(path.startsWith(`${SETTINGS_INDEX_PATH}/`)).toBe(true);
    }
  });

  test("talent-work connections live on the Team page, so only a workspace owner or global admin reaches them", () => {
    // Product contract (2026-09-22): connecting Slack for talent work is a workspace-admin action,
    // even though the upstream API would accept any linked member.
    expect(canManageTeamSettings({ role: "user", teamRole: "member" })).toBe(false);
    expect(canManageTeamSettings({ role: "user", teamRole: "owner" })).toBe(true);
    expect(canManageTeamSettings({ role: "admin", teamRole: "member" })).toBe(true);
  });
  test("Settings → Awesomic appears only for the admin of a Studio that can connect", () => {
    const admin = { user: { role: "admin", teamRole: "owner" }, nativeShell: false, talentLinked: false };
    expect(paths({ ...admin, awesomicVisible: true })).toContain("/settings/awesomic");
    expect(paths(admin)).not.toContain("/settings/awesomic");
  });
});

describe("settings panel nav", () => {
  const owner = { user: { role: "user", teamRole: "owner" }, nativeShell: false, talentLinked: false };
  const keys = (input: Parameters<typeof buildSettingsPanelNav>[0]) =>
    buildSettingsPanelNav(input).flatMap((group) => group.items.map((item) => item.key));

  test("the Team page's tabs become panel items and Referrals joins Plans & spend", () => {
    expect(keys({ ...owner, referralsVisible: true })).toEqual([
      "account",
      "agent",
      "models",
      "keychain",
      "connected",
      ...TEAM_SETTINGS_TABS.map((tab) => `team:${tab.id}`),
      "billing",
      "usage",
      "referrals",
    ]);
  });

  test("a member has no Team items, and no Referrals where purchases are off", () => {
    const member = { user: { role: "user", teamRole: "member" }, nativeShell: true, talentLinked: false };
    expect(keys({ ...member, referralsVisible: false })).toEqual([
      "account",
      "agent",
      "models",
      "keychain",
      "connected",
      "usage",
    ]);
  });

  test("a team item is active for its own tab only; General is the page without a tab", () => {
    const [general, members] = buildSettingsPanelNav({ ...owner, referralsVisible: false })[1]?.items ?? [];
    if (!general || !members) throw new Error("missing team items");
    expect(isSettingsPanelItemActive(general, "/settings/team", "")).toBe(true);
    expect(isSettingsPanelItemActive(general, "/settings/team", "?tab=bogus")).toBe(true);
    expect(isSettingsPanelItemActive(general, "/settings/team", "?tab=members")).toBe(false);
    expect(isSettingsPanelItemActive(members, "/settings/team", "?tab=members")).toBe(true);
    expect(isSettingsPanelItemActive(members, "/settings/account", "?tab=members")).toBe(false);
  });

  test("a plain item is active on its page and below it", () => {
    const account = buildSettingsPanelNav({ ...owner, referralsVisible: false })[0]?.items[0];
    if (!account) throw new Error("missing account");
    expect(isSettingsPanelItemActive(account, "/settings/account", "")).toBe(true);
    expect(isSettingsPanelItemActive(account, "/settings/accounting", "")).toBe(false);
  });
});
