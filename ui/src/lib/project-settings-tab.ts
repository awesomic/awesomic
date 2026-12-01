/** The sub-tabs of a project's Settings page, in order; each is a `?tab=` value, with `general` the default. */
const SITE_SETTINGS_TABS = ["general", "publishing", "domains", "keychain", "connected"] as const;

export type SiteSettingsTab = (typeof SITE_SETTINGS_TABS)[number];

/** The sub-tab a `?tab=` value selects; an absent or unknown value is the General tab. */
export function siteSettingsTabFromParam(raw: string | null | undefined): SiteSettingsTab {
  return SITE_SETTINGS_TABS.find((tab) => tab === raw) ?? "general";
}

/**
 * The query string after switching to `next`: General clears `?tab`, every other
 * tab sets it, and all other params are kept.
 */
export function withSiteSettingsTab(current: URLSearchParams, next: SiteSettingsTab): URLSearchParams {
  const params = new URLSearchParams(current);
  if (next === "general") params.delete("tab");
  else params.set("tab", next);
  return params;
}
