/**
 * A Composio-shaped toolkit list for the fake (`GET /api/v3.1/toolkits`): about
 * 1,600 entries in usage order, mixing the sign-in shapes the real catalog has
 * — Composio-managed OAuth, API keys, no sign-in, bring-your-own OAuth only,
 * key schemes that need auth-config fields, Instant Tools, deprecated — with
 * real slugs first (Stripe, Airtable, Linear, HubSpot, X, Meta Ads, …) and a
 * deterministic generated long tail behind them. Test/QA tooling only.
 */
import { createHash } from "node:crypto";
import { VERIFIED_APPS } from "../app-catalog-overlay.ts";

export interface FakeToolkit {
  slug: string;
  name: string;
  meta: {
    logo: string;
    description: string;
    categories: Array<{ id: string; name: string }>;
    tools_count: number;
  };
  auth_schemes: string[];
  composio_managed_auth_schemes: string[];
  no_auth: boolean;
  /** Composio's shape: a reference on every toolkit, retired or not — never a status. */
  deprecated: { toolkitId: string };
  /** The fake's own state: retired toolkits are listed only with `include_deprecated=true`, as at Composio. */
  retired: boolean;
  auth_config_details?: Array<{
    mode: string;
    fields: { auth_config_creation: { required: Array<{ name: string }> } };
  }>;
}

/** Stable detail payloads used by Explore app-detail QA. */
export const FAKE_GOOGLE_CALENDAR_DETAIL = {
  toolkit: "googlecalendar",
  actions: [
    { slug: "GOOGLECALENDAR_EVENTS_LIST", name: "List events", description: "List calendar events.", important: true },
    {
      slug: "GOOGLECALENDAR_CREATE_EVENT",
      name: "Create event",
      description: "Create a calendar event.",
      important: true,
    },
    {
      slug: "GOOGLECALENDAR_FIND_FREE_SLOTS",
      name: "Find free slots",
      description: "Find open calendar time.",
      important: true,
    },
    {
      slug: "GOOGLECALENDAR_UPDATE_EVENT",
      name: "Update event",
      description: "Update a calendar event.",
      important: false,
    },
    {
      slug: "GOOGLECALENDAR_DELETE_EVENT",
      name: "Delete event",
      description: "Delete a calendar event.",
      important: false,
    },
  ],
  triggers: [
    { slug: "GOOGLECALENDAR_EVENT_CREATED", name: "Event created", description: "Runs when an event is created." },
    { slug: "GOOGLECALENDAR_EVENT_UPDATED", name: "Event updated", description: "Runs when an event is updated." },
  ],
} as const;

/** A stable UUID-shaped id per slug, like Composio's `deprecated.toolkitId`. */
function fakeToolkitId(slug: string): string {
  const hex = createHash("sha256").update(slug).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type Shape = "managed" | "key" | "basic" | "bearer" | "none" | "byo" | "fields" | "deprecated";

const CATEGORY = {
  comms: "Collaboration & Communication",
  pm: "Productivity & Project Management",
  crm: "CRM",
  dev: "Developer Tools & DevOps",
  mkt: "Marketing & Social Media",
  data: "Analytics & Data",
  fin: "Finance & Accounting",
  docs: "Document & File Management",
  ai: "AI & Machine Learning",
  sched: "Scheduling & Booking",
  support: "Customer Support",
  shop: "E-commerce",
  hr: "HR & Recruiting",
  media: "Entertainment & Media",
} as const;
type CategoryKey = keyof typeof CATEGORY;

/** [slug, name, description, shape, categories] — real toolkits, most-used first. */
const REAL: ReadonlyArray<readonly [string, string, string, Shape, CategoryKey[]]> = [
  ["github", "GitHub", "Read repositories, issues and pull requests.", "managed", ["dev"]],
  ["stripe", "Stripe", "Look up customers, payments, invoices and subscriptions.", "key", ["fin"]],
  ["airtable", "Airtable", "Read and update bases, tables and records.", "key", ["pm", "data"]],
  ["linear", "Linear", "Create and update issues, read cycles and projects.", "managed", ["pm", "dev"]],
  ["outlook", "Outlook", "Read and send email, manage your Outlook calendar.", "managed", ["comms", "sched"]],
  ["asana", "Asana", "Create tasks, read projects and due dates.", "managed", ["pm"]],
  ["salesforce", "Salesforce", "Read and update leads, contacts and opportunities.", "managed", ["crm"]],
  ["twitter", "X (Twitter)", "Post and read on X.", "byo", ["mkt"]],
  ["microsoft_teams", "Microsoft Teams", "Read chats and post channel messages.", "managed", ["comms"]],
  ["jira", "Jira", "Create and update issues, read boards.", "managed", ["pm", "dev"]],
  ["shopify", "Shopify", "Read orders, products and customers.", "key", ["shop"]],
  ["zendesk", "Zendesk", "Read and reply to support tickets.", "managed", ["support"]],
  ["intercom", "Intercom", "Read conversations and contacts.", "managed", ["support"]],
  ["mailchimp", "Mailchimp", "Read audiences and draft campaigns.", "managed", ["mkt"]],
  ["calendly", "Calendly", "See bookings and share scheduling links.", "managed", ["sched"]],
  ["dropbox", "Dropbox", "Find, read and share files.", "managed", ["docs"]],
  ["clickup", "ClickUp", "Read and update tasks and lists.", "managed", ["pm"]],
  ["metaads", "Meta Ads", "Read ad campaigns and results on Facebook and Instagram.", "byo", ["mkt"]],
  ["trello", "Trello", "Read boards and create cards.", "key", ["pm"]],
  ["monday", "monday.com", "Read boards and update items.", "key", ["pm"]],
  ["zoom", "Zoom", "Schedule meetings and read recordings.", "managed", ["comms"]],
  ["typeform", "Typeform", "Read form responses.", "key", ["mkt", "data"]],
  ["pipedrive", "Pipedrive", "Read and update deals and contacts.", "key", ["crm"]],
  ["webflow", "Webflow", "Read and publish CMS items.", "managed", ["mkt"]],
  ["canva", "Canva", "Find designs and export them.", "managed", ["mkt"]],
  ["miro", "Miro", "Read boards and add sticky notes.", "managed", ["pm"]],
  ["figma", "Figma", "Read files, comments and components.", "managed", ["dev"]],
  ["sentry", "Sentry", "Read issues and error details.", "key", ["dev"]],
  ["posthog", "PostHog", "Query product analytics.", "key", ["data"]],
  ["confluence", "Confluence", "Search and write pages in your spaces.", "managed", ["docs"]],
  ["google_analytics", "Google Analytics", "Read website traffic reports.", "managed", ["data"]],
  ["googlemeet", "Google Meet", "Create meetings and read details.", "managed", ["comms"]],
  ["googletasks", "Google Tasks", "Read and add tasks.", "managed", ["pm"]],
  ["one_drive", "OneDrive", "Find and read files in OneDrive.", "managed", ["docs"]],
  ["box", "Box", "Find, read and share files.", "managed", ["docs"]],
  ["todoist", "Todoist", "Read and add tasks and projects.", "managed", ["pm"]],
  ["attio", "Attio", "Read and update records in your CRM.", "managed", ["crm"]],
  ["zoho", "Zoho CRM", "Read and update leads and deals.", "managed", ["crm"]],
  ["openai", "OpenAI", "Run models and manage files with your own key.", "key", ["ai"]],
  ["anthropic", "Anthropic", "Run Claude with your own key.", "key", ["ai"]],
  ["elevenlabs", "ElevenLabs", "Turn text into speech with your voices.", "key", ["ai", "media"]],
  ["perplexityai", "Perplexity", "Ask questions with web answers.", "key", ["ai"]],
  ["firecrawl", "Firecrawl", "Scrape and crawl websites to clean text.", "key", ["data", "ai"]],
  ["tavily", "Tavily", "Search the web for agents.", "key", ["ai"]],
  ["serpapi", "SerpApi", "Google search results as data.", "key", ["data"]],
  ["sendgrid", "SendGrid", "Send transactional email.", "key", ["comms", "mkt"]],
  ["resend", "Resend", "Send email from your domain.", "key", ["comms"]],
  ["twilio", "Twilio", "Send SMS and read message logs.", "basic", ["comms"]],
  ["freshdesk", "Freshdesk", "Read and reply to tickets.", "basic", ["support"]],
  ["square", "Square", "Read payments, orders and customers.", "managed", ["fin", "shop"]],
  ["quickbooks", "QuickBooks", "Read invoices, bills and customers.", "byo", ["fin"]],
  ["paypal", "PayPal", "Read transactions and invoices.", "byo", ["fin"]],
  ["xero", "Xero", "Read invoices and contacts.", "managed", ["fin"]],
  ["linkedin_ads", "LinkedIn Ads", "Read campaign performance.", "byo", ["mkt"]],
  ["tiktok", "TikTok", "Post videos and read insights.", "byo", ["mkt", "media"]],
  ["googlechat", "Google Chat", "Read spaces and post messages.", "byo", ["comms"]],
  ["vimeo", "Vimeo", "Read and manage your videos.", "bearer", ["media"]],
  ["supabase", "Supabase", "Query your database and storage.", "bearer", ["dev", "data"]],
  ["vercel", "Vercel", "Read deployments and projects.", "bearer", ["dev"]],
  ["netlify", "Netlify", "Read sites and deploys.", "bearer", ["dev"]],
  ["mixpanel", "Mixpanel", "Query events and funnels.", "basic", ["data"]],
  ["segment", "Segment", "Read sources and track events.", "bearer", ["data"]],
  ["jira_server", "Jira Data Center", "Issues on your own Jira server.", "fields", ["pm", "dev"]],
  ["sap_successfactors", "SAP SuccessFactors", "Read employee records.", "fields", ["hr"]],
  ["hackernews", "Hacker News", "Read stories and comments.", "none", ["media"]],
  ["wikipedia", "Wikipedia", "Search and read articles.", "none", ["docs"]],
  ["arxiv", "arXiv", "Search and read research papers.", "none", ["data"]],
  ["composio_search", "Composio Search", "Web search run on our partner's account.", "none", ["ai"]],
  ["codeinterpreter", "Code Interpreter", "Run Python in a hosted sandbox.", "none", ["dev"]],
  ["browser_tool", "Browser Tool", "Browse pages in a hosted browser.", "none", ["dev"]],
  ["googleplus", "Google+", "Retired social network.", "deprecated", ["mkt"]],
];

const SYLLABLES_A = ["Bright", "Cloud", "Swift", "Nova", "Pixel", "Lumen", "Orbit", "Vertex", "Ember", "Quartz"];
const SYLLABLES_B = ["desk", "note", "flow", "base", "stack", "ly", "hub", "sync", "forge", "track"];
const SUFFIXES = ["", " Pro", " Cloud", " CRM", " Analytics", " Mail", " Docs", " Pay", " AI", " Forms", " HQ", " One"];
const CATEGORY_KEYS = Object.keys(CATEGORY) as CategoryKey[];
const DESCRIPTIONS: Record<CategoryKey, string> = {
  comms: "Read and send messages from your account.",
  pm: "Read projects and update tasks.",
  crm: "Look up contacts, companies and deals.",
  dev: "Read projects, builds and errors.",
  mkt: "Read campaigns and audiences.",
  data: "Query your data and reports.",
  fin: "Read invoices, payments and balances.",
  docs: "Find and read your files.",
  ai: "Run models with your own key.",
  sched: "See bookings and availability.",
  support: "Read and answer tickets.",
  shop: "Read orders, products and customers.",
  hr: "Read people, roles and time off.",
  media: "Read and manage your media.",
};

/** The generated tail's sign-in mix, roughly the real catalog's proportions. */
function generatedShape(index: number): Shape {
  const bucket = index % 100;
  if (bucket < 6) return "managed";
  if (bucket < 8) return "none";
  if (bucket < 20) return "byo";
  if (bucket < 22) return "fields";
  if (bucket < 23) return "deprecated";
  if (bucket < 30) return "bearer";
  if (bucket < 34) return "basic";
  return "key";
}

function toolkit(slug: string, name: string, description: string, shape: Shape, cats: CategoryKey[], rank: number) {
  const schemes: Record<Shape, string[]> = {
    managed: ["OAUTH2"],
    key: ["API_KEY"],
    basic: ["BASIC"],
    bearer: ["BEARER_TOKEN"],
    none: [],
    byo: ["OAUTH2"],
    fields: ["API_KEY"],
    deprecated: ["OAUTH2"],
  };
  const entry: FakeToolkit = {
    slug,
    name,
    meta: {
      logo: `https://logos.composio.dev/api/${slug}`,
      description,
      categories: cats.map((key) => ({ id: CATEGORY[key].toLowerCase().replaceAll(" ", "-"), name: CATEGORY[key] })),
      tools_count: 5 + ((rank * 37) % 140),
    },
    auth_schemes: schemes[shape],
    composio_managed_auth_schemes: shape === "managed" || shape === "deprecated" ? ["OAUTH2"] : [],
    no_auth: shape === "none",
    deprecated: { toolkitId: fakeToolkitId(slug) },
    retired: shape === "deprecated",
  };
  if (shape === "fields") {
    entry.auth_config_details = [
      { mode: "API_KEY", fields: { auth_config_creation: { required: [{ name: "base_url" }] } } },
    ];
  }
  return entry;
}

/** The fake's whole catalog, in usage order (Verified apps on top, like the real ranking). */
export function fakeToolkitCatalog(size = 1600): FakeToolkit[] {
  const list: FakeToolkit[] = [];
  const taken = new Set<string>();
  const push = (entry: FakeToolkit) => {
    if (taken.has(entry.slug)) return;
    taken.add(entry.slug);
    list.push(entry);
  };
  for (const app of VERIFIED_APPS) {
    push(toolkit(app.toolkit, app.name, app.description, "managed", ["comms"], list.length + 1));
  }
  for (const [slug, name, description, shape, cats] of REAL) {
    push(toolkit(slug, name, description, shape, cats, list.length + 1));
  }
  for (let i = 0; list.length < size; i += 1) {
    const a = SYLLABLES_A[i % SYLLABLES_A.length] ?? "Nova";
    const b = SYLLABLES_B[Math.floor(i / SYLLABLES_A.length) % SYLLABLES_B.length] ?? "hub";
    const suffix = SUFFIXES[Math.floor(i / 100) % SUFFIXES.length] ?? "";
    const combos = SYLLABLES_A.length * SYLLABLES_B.length * SUFFIXES.length;
    const edition = i >= combos ? ` ${Math.floor(i / combos) + 1}` : "";
    const name = `${a}${b}${suffix}${edition}`;
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/_+$/, "");
    const category = CATEGORY_KEYS[i % CATEGORY_KEYS.length] ?? "pm";
    push(toolkit(slug, name, DESCRIPTIONS[category], generatedShape(i), [category], list.length + 1));
  }
  return list;
}
