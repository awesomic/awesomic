export const SITE_MANAGEMENT_TOOL_NAMES = {
  status: "site_status",
  addOrUpdatePage: "add_or_update_page",
  setPageSource: "set_page_source",
  publish: "publish_site",
  setAccess: "set_site_access",
  renameLink: "rename_site_link",
} as const;

/** Wire values of `set_site_access`; the same closed set as `sites.platform_access`. */
export const SITE_MANAGEMENT_ACCESS_VALUES = ["project", "public"] as const;
export type SiteManagementAccess = (typeof SITE_MANAGEMENT_ACCESS_VALUES)[number];

/**
 * Tool descriptions are loaded into the agent's context on every turn, so each
 * one is also its search tags (the words users say) and a short prompt (when to
 * use it, what to ask the user first). The host server and the Vercel Sandbox
 * client both read them from here, so the two listings cannot drift.
 */
export const SITE_MANAGEMENT_TOOL_DESCRIPTIONS = {
  status:
    "Read this project's website: its live free site link, who can open it (platform_access: project = members only, public = anyone with the link), last publish or publish failure, and pages. Keywords: is my site live, website URL, share link, private or public, visibility. Call it first when unsure what is published or before changing pages, access, or the link.",
  addOrUpdatePage:
    "Add or replace one page of this project's website (free site link) from a workspace-relative generated HTML file_path; page_path defaults to `/`, the homepage. Keywords: add page, new page, homepage, landing page, route. Call publish_site afterwards to make the change live.",
  setPageSource:
    "Point an existing website page (page_path, such as `/` or `/about`) at a different workspace-relative generated HTML file_path. Keywords: swap page, replace homepage, use this version. Free site links only; call publish_site afterwards to make the change live.",
  publish:
    "Publish this project's website to its free site link — publish, deploy, go live, ship, update the site — optionally from a build output folder (publish_root, such as out, dist, or build). A new site opens only for project members. After a site's first publish, or whenever platform_access is still project and the user has not chosen yet, ask whether anyone with the link should be able to open it (set_site_access) and whether the generated link name suits them (rename_site_link). Custom domains, unpublishing, and deleting stay in Settings.",
  setAccess:
    'Change who can open this project\'s website on its free site link: project = only people the project is shared with (visitors must sign in to Studio, and non-members see a private page; the default), public = anyone with the link, no sign-in. Keywords: make public, make private, share with clients, visibility, access, who can see. Takes effect at once, no republish needed. The free site link stays hidden from Google and other search engines (noindex) unless the site is public and someone who can edit the project turns on "Show in search engines" in Settings; point SEO and Google questions there. When the result shows shows_in_search_engines true, tell the user the site will also appear in Google. Make a site public only when the user asked for it or agreed.',
  renameLink:
    "Rename this project's free website link — the first label of the free site address (slug: 3–48 lowercase letters, numbers, and single hyphens; `acme-launch` gives https://acme-launch.<sites domain>). Keywords: change URL, site address, subdomain, link name, nicer link. The old link stops working immediately, so confirm with the user before renaming a link they may have shared. A taken or reserved name is refused: offer a few alternatives and let the user pick; never choose a different name yourself. Custom domains stay in Settings.",
} as const satisfies Record<keyof typeof SITE_MANAGEMENT_TOOL_NAMES, string>;

export const SITE_MANAGEMENT_MCP_SERVER = "site_management" as const;
export const SITE_MANAGEMENT_PROXY_PREFIX = "/proxy/site-management" as const;

export const SITE_MANAGEMENT_ACTIONS = Object.values(SITE_MANAGEMENT_TOOL_NAMES);
export type SiteManagementAction = (typeof SITE_MANAGEMENT_ACTIONS)[number];

export const GATED_SITE_MANAGEMENT_ACTIONS = [
  "unpublish_site",
  "delete_page",
  "delete_site",
  "attach_domain",
  "set_custom_domain",
] as const;

export function isSiteManagementAction(value: unknown): value is SiteManagementAction {
  return typeof value === "string" && (SITE_MANAGEMENT_ACTIONS as readonly string[]).includes(value);
}

export function isGatedSiteManagementAction(value: unknown): boolean {
  return typeof value === "string" && (GATED_SITE_MANAGEMENT_ACTIONS as readonly string[]).includes(value);
}

export const SOMIC_SITE_MANAGEMENT_TOOL_NAMES: readonly string[] = SITE_MANAGEMENT_ACTIONS.map(
  (name) => `mcp__${SITE_MANAGEMENT_MCP_SERVER}__${name}`,
);

export const SITE_MANAGEMENT_PROMPT = [
  "Site publishing control:",
  "- Use site_status, add_or_update_page, set_page_source, and publish_site to configure and publish this project's generated HTML; set_site_access and rename_site_link change who can open the free site link and its name.",
  "- When a build step wrote the site into a folder (for example out, dist, or build), call publish_site with publish_root set to that workspace-relative folder; without it only registered pages and the files they reference publish.",
  "- A custom 404 page, a single-page-app fallback, or serving /about without the /about/ redirect is set in an optional somic.site.json at the top of that folder; load the site-management skill for its keys before writing it.",
  "- Page mutation tools accept workspace-relative file_path values. The server resolves them inside the current task project; never pass project IDs or storage paths.",
  "- After publishing, report the exact live_url and page list returned by the tool, including superseded or custom-domain refusal outcomes. After a site's first publish, or while platform_access is still project and the user has not chosen, ask whether the site should open for anyone with the link and whether its link name suits them.",
  "- Make a site public or rename its link only when the user asked or agreed; renaming breaks the old link. If a name is refused, offer alternatives and let the user pick.",
  "- These tools manage only the free subdomain site. They cannot unpublish, delete pages or sites, or attach/change custom domains; route those actions to manual Settings.",
].join("\n");
