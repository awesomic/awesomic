import { appConnectsVia, CURATED_APPS, findCuratedApp } from "./app-catalog-curated.ts";
import {
  type AppCapability,
  type AppEntry,
  type AppPreset,
  appLogoPath,
  type ComingSoonApp,
  type ConnectKind,
} from "./app-wire.ts";

/**
 * What Studio says about the apps it has tested end to end (the Verified set):
 * names, one-line descriptions, our categories, sign-in labels, what agents can
 * do there, and which actions ask first. Composio supplies the connection; this
 * file supplies the product truth. A Verified app that fails its checks is
 * removed here and ships as Beta with the long-tail catalog.
 */

/**
 * Our categories, in chip order. The long-tail sync maps Composio's own
 * categories onto these (`mapComposioCategories`); an app none of them fits is
 * filed under `MORE_CATEGORY`.
 */
export const APP_CATEGORIES = [
  "Communication",
  "Productivity",
  "Calendar",
  "Files & docs",
  "CRM & sales",
  "Marketing & ads",
  "Social media",
  "Support",
  "Developer",
  "Data & analytics",
  "Finance",
  "Design",
  "AI",
] as const;
const MORE_CATEGORY = "More";
export type AppCategory = (typeof APP_CATEGORIES)[number] | typeof MORE_CATEGORY;
/** Every value a catalog row's `categories` may hold, "More" last. */
export const CATALOG_CATEGORIES: readonly AppCategory[] = [...APP_CATEGORIES, MORE_CATEGORY];
/** The chips Explore shows: our categories that hold a curated app, in chip order. */
export const LISTED_CATEGORIES: readonly AppCategory[] = CATALOG_CATEGORIES.filter((category) =>
  CURATED_APPS.some((app) => app.categories.includes(category)),
);

/** Name, line and categories come from the curated list (`app-catalog-curated.ts`), so the two can't drift. */
interface VerifiedAppSpec {
  toolkit: string;
  connectKind: ConnectKind;
  signInLabel: string | null;
  /** What agents can do, reads listed before writes; every action runs when the agent calls it. */
  reads: string[];
  writes: string[];
  spendsMoney?: boolean;
}

const GOOGLE = "Sign in with Google";

const VERIFIED_APP_SPECS: VerifiedAppSpec[] = [
  {
    toolkit: "gmail",
    connectKind: "oauth",
    signInLabel: GOOGLE,
    reads: ["Search and read your email", "Summarize threads"],
    writes: ["Send email", "Create drafts", "Label and archive email"],
  },
  {
    toolkit: "googlecalendar",
    connectKind: "oauth",
    signInLabel: GOOGLE,
    reads: ["See your events", "Find free time"],
    writes: ["Create and update events", "Respond to invitations"],
  },
  {
    toolkit: "googledrive",
    connectKind: "oauth",
    signInLabel: GOOGLE,
    reads: ["Search your files", "Read file contents"],
    writes: ["Upload files", "Share files"],
  },
  {
    toolkit: "googlesheets",
    connectKind: "oauth",
    signInLabel: GOOGLE,
    reads: ["Read sheets and ranges"],
    writes: ["Update cells", "Create spreadsheets"],
  },
  {
    toolkit: "googledocs",
    connectKind: "oauth",
    signInLabel: GOOGLE,
    reads: ["Read documents"],
    writes: ["Create documents", "Edit documents"],
  },
  {
    toolkit: "slack",
    connectKind: "oauth",
    signInLabel: "Sign in with Slack",
    reads: ["Read channels and threads", "Search messages"],
    writes: ["Send messages", "React to messages"],
  },
  {
    toolkit: "notion",
    connectKind: "oauth",
    signInLabel: "Sign in with Notion",
    reads: ["Search pages", "Read pages and databases"],
    writes: ["Create pages", "Update database rows"],
  },
  {
    toolkit: "hubspot",
    connectKind: "oauth",
    signInLabel: "Sign in with HubSpot",
    reads: ["Look up contacts and companies", "Read deals"],
    writes: ["Create and update contacts", "Update deals"],
  },
  {
    toolkit: "linkedin",
    connectKind: "oauth",
    signInLabel: "Sign in with LinkedIn",
    reads: ["Read your profile"],
    writes: ["Publish posts on your profile"],
  },
  {
    toolkit: "facebook",
    connectKind: "oauth",
    signInLabel: "Sign in with Facebook",
    reads: ["Read your Pages' posts and comments"],
    writes: ["Publish posts", "Reply to comments"],
  },
  {
    toolkit: "instagram",
    connectKind: "oauth",
    signInLabel: "Sign in with Facebook",
    reads: ["Read posts and insights"],
    writes: ["Publish posts", "Reply to comments"],
  },
  {
    toolkit: "whatsapp",
    connectKind: "oauth",
    signInLabel: "Sign in with Facebook",
    reads: ["Read message templates"],
    writes: ["Send messages"],
  },
  {
    toolkit: "youtube",
    connectKind: "oauth",
    signInLabel: GOOGLE,
    reads: ["Read your channel and videos", "Search videos"],
    writes: ["Update video details", "Manage playlists"],
  },
  {
    toolkit: "googleads",
    connectKind: "oauth",
    signInLabel: GOOGLE,
    reads: ["Read campaigns and performance"],
    writes: ["Pause or resume campaigns"],
    spendsMoney: true,
  },
  {
    toolkit: "discord",
    connectKind: "oauth",
    signInLabel: "Sign in with Discord",
    reads: ["Read your servers and channels"],
    writes: ["Send messages"],
  },
  {
    toolkit: "reddit",
    connectKind: "oauth",
    signInLabel: "Sign in with Reddit",
    reads: ["Search posts", "Read posts and comments"],
    writes: ["Submit posts", "Reply to comments"],
  },
];

function capabilities(spec: VerifiedAppSpec): AppCapability[] {
  return [...spec.reads.map((label) => ({ label })), ...spec.writes.map((label) => ({ label }))];
}

export const VERIFIED_APPS: readonly AppEntry[] = VERIFIED_APP_SPECS.map((spec) => {
  const curated = findCuratedApp(spec.toolkit);
  if (!curated) throw new Error(`Verified app ${spec.toolkit} is missing from the curated list`);
  return {
    toolkit: spec.toolkit,
    name: curated.name,
    description: curated.line,
    logo_url: appLogoPath(spec.toolkit),
    categories: [...curated.categories],
    trust: "verified",
    connect_kind: spec.connectKind,
    connects_via: appConnectsVia(spec.toolkit),
    sign_in_label: spec.signInLabel,
    capabilities: capabilities(spec),
    spends_money: spec.spendsMoney === true,
    use_cases: [...curated.useCases],
  };
});

/**
 * The curated apps Awesomic connects itself (GitHub, and its own MCP apps), sent with every
 * catalog page like `verified`: Explore's Connected row for them follows the person's own
 * connection whatever search, category or page is loaded. An MCP app is not an
 * `app_catalog` row, so `search` lists it from here.
 */
export const FIRST_PARTY_APPS: readonly AppEntry[] = CURATED_APPS.flatMap((app) =>
  app.connectsVia
    ? [
        {
          toolkit: app.toolkit,
          name: app.name,
          description: app.line,
          // Studio ships an MCP app's logo itself; the partner logo route never serves that slug.
          logo_url: app.connectsVia === "mcp" ? "" : appLogoPath(app.toolkit),
          categories: [...app.categories],
          // Awesomic's own MCP apps are ours, so Verified; GitHub keeps the Beta it had.
          trust: app.connectsVia === "mcp" ? ("verified" as const) : ("beta" as const),
          connect_kind: app.connectKind ?? "oauth",
          connects_via: app.connectsVia,
          sign_in_label: null,
          capabilities: betaCapabilities(app.name),
          spends_money: false,
          use_cases: [...app.useCases],
        },
      ]
    : [],
);

export const APP_PRESETS: readonly AppPreset[] = [
  {
    id: "google_workspace",
    name: "Google Workspace",
    description: "Gmail, Calendar, Drive, Sheets and Docs — 5 sign-ins.",
    toolkits: ["gmail", "googlecalendar", "googledrive", "googlesheets", "googledocs"],
  },
];

export const COMING_SOON_APPS: readonly ComingSoonApp[] = [
  {
    toolkit: "twitter",
    name: "X",
    logo_url: appLogoPath("twitter"),
    reason: "X needs our own developer app. We're setting it up.",
  },
  {
    toolkit: "threads",
    name: "Threads",
    logo_url: appLogoPath("threads"),
    reason: "Threads isn't available through our connection partner yet.",
  },
  {
    toolkit: "tiktok",
    name: "TikTok",
    logo_url: appLogoPath("tiktok"),
    reason: "TikTok needs our own developer app. We're setting it up.",
  },
  {
    toolkit: "metaads",
    name: "Meta Ads",
    logo_url: appLogoPath("metaads"),
    reason: "Meta Ads needs our own Meta app review. We're setting it up.",
  },
  {
    toolkit: "linkedin_company_pages",
    name: "LinkedIn company pages",
    logo_url: appLogoPath("linkedin"),
    reason: "Posting as a company page needs LinkedIn partner approval. Personal profiles work today.",
  },
];

const VERIFIED_BY_TOOLKIT = new Map(VERIFIED_APPS.map((app) => [app.toolkit, app]));

/** The Verified app a person may connect, or null for anything else (coming soon included). */
export function findVerifiedApp(toolkit: string): AppEntry | null {
  return VERIFIED_BY_TOOLKIT.get(toolkit) ?? null;
}

const COMING_SOON_BY_TOOLKIT = new Map(COMING_SOON_APPS.map((app) => [app.toolkit, app]));

/** The overlay's coming-soon entry for a toolkit; the sync never makes these connectable. */
export function findComingSoonApp(toolkit: string): ComingSoonApp | null {
  return COMING_SOON_BY_TOOLKIT.get(toolkit) ?? null;
}

/**
 * Composio category → ours. Composio names its categories freely ("Collaboration
 * & Communication", "CRM", "Developer Tools & DevOps", …), so each of ours is a
 * keyword rule over the lower-cased category id and name. An app may land in
 * several of ours (at most `MAX_APP_CATEGORIES`); none → "More".
 */
const CATEGORY_RULES: ReadonlyArray<readonly [AppCategory, RegExp]> = [
  ["Communication", /communication|e-?mail|inbox|messag|chat|\bsms\b|voice|phone|telephon|meeting|conferenc/],
  ["Productivity", /productivity|project management|task|to-?do|workflow|automation|collaboration|forms?\b|survey/],
  ["Calendar", /calendar|scheduling|booking|appointment/],
  ["Files & docs", /document|\bfiles?\b|file management|storage|drive|wiki|knowledge|notes|\bpdf\b/],
  ["CRM & sales", /\bcrm\b|sales|lead|customer relationship|deal/],
  ["Marketing & ads", /marketing|advertis|\bads?\b|\bseo\b|campaign|newsletter/],
  ["Social media", /social|video|streaming|entertainment|community|media\b/],
  ["Support", /support|help ?desk|ticket|customer service|customer success/],
  ["Developer", /developer|devops|\bcode\b|coding|monitoring|infrastructure|cloud|deploy|security|testing|\bapi\b/],
  ["Data & analytics", /analytic|\bdata\b|database|business intelligence|\bbi\b|spreadsheet|report|scraping/],
  ["Finance", /financ|accounting|payment|billing|invoice|bank|e-?commerce|commerce|\btax\b|crypto|payroll/],
  ["AI", /\bai\b|artificial intelligence|machine learning|\bllm\b|generative/],
];
const MAX_APP_CATEGORIES = 3;

export function mapComposioCategories(composioCategories: readonly string[]): AppCategory[] {
  const ours: AppCategory[] = [];
  for (const raw of composioCategories) {
    const text = raw.toLowerCase().replaceAll("-", " ").replaceAll("_", " ");
    for (const [category, rule] of CATEGORY_RULES) {
      if (ours.length < MAX_APP_CATEGORIES && !ours.includes(category) && rule.test(text)) ours.push(category);
    }
  }
  return ours.length > 0 ? ours : [MORE_CATEGORY];
}

/**
 * What people type → the toolkits they mean. Search adds these toolkits to the
 * text matches and ranks them first ("email" finds Gmail and Outlook,
 * "twitter" finds X under coming soon).
 */
export const SEARCH_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  email: ["gmail", "outlook", "mailchimp"],
  mail: ["gmail", "outlook"],
  twitter: ["twitter"],
  x: ["twitter"],
  crm: ["hubspot", "salesforce", "pipedrive", "attio"],
  calendar: ["googlecalendar", "outlook", "calendly"],
  chat: ["slack", "discord", "microsoft_teams", "whatsapp"],
  teams: ["microsoft_teams"],
  docs: ["googledocs", "notion"],
  sheets: ["googlesheets", "airtable"],
  spreadsheet: ["googlesheets", "airtable"],
  drive: ["googledrive", "dropbox", "one_drive"],
  payments: ["stripe", "shopify"],
  ads: ["googleads", "metaads", "linkedin_ads"],
  meta: ["facebook", "instagram", "whatsapp", "metaads"],
  tasks: ["asana", "linear", "jira", "trello", "clickup", "todoist"],
  issues: ["linear", "jira", "github"],
  video: ["youtube", "zoom"],
  meetings: ["zoom", "googlemeet", "microsoft_teams"],
  support: ["zendesk", "intercom", "freshdesk"],
};

/** Normalized search text: lower case, trimmed, inner whitespace collapsed. */
export function normalizeAppQuery(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

export function synonymToolkits(query: string): readonly string[] {
  return SEARCH_SYNONYMS[normalizeAppQuery(query)] ?? [];
}

/**
 * Instant Tools: toolkits that run on Composio's own provider accounts and bill
 * that provider's cost to our Composio balance. Held back until that cost is
 * billable (plan §8). Composio's toolkit list carries no flag for this
 * [check in the Day-0 spike], so they are named here; anything Composio-hosted
 * under its own `composio` prefix counts too.
 */
const INSTANT_TOOL_TOOLKITS: ReadonlySet<string> = new Set([
  "composio",
  "composio_search",
  "codeinterpreter",
  "browser_tool",
  "browserbase_tool",
  "image_analyser",
  "text_to_pdf",
]);

export function isInstantToolToolkit(toolkit: string): boolean {
  return INSTANT_TOOL_TOOLKITS.has(toolkit) || toolkit.startsWith("composio_");
}

/** The tile's sign-in label for a Beta app: only Google's is worth saying ("One-click sign-in" otherwise). */
export function betaSignInLabel(toolkit: string, connectKind: ConnectKind): string | null {
  if (connectKind !== "oauth") return null;
  return toolkit.startsWith("google") || toolkit === "youtube" || toolkit === "gmail" ? GOOGLE : null;
}

/** Beta apps are untested by us: one line. */
export function betaCapabilities(name: string): AppCapability[] {
  return [{ label: `Read and act in ${name}` }];
}
