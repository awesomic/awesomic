import type { AppCategory } from "./app-catalog-overlay.ts";
import type { AppConnectsVia, ConnectKind } from "./app-wire.ts";

/**
 * The apps Explore lists, in the order it lists them: our name, one line on
 * what the agent does for you, our categories and a few "Try asking" requests.
 * Every Verified app is here; the rest of Composio's catalog is not listed but
 * search finds it. Copy rules: `line` starts with a verb, at most 70
 * characters, no trailing period; 3–5 first-person `useCases` of at most 60
 * characters, reads before writes, only what the app's normal API supports.
 */
export interface CuratedApp {
  toolkit: string;
  name: string;
  line: string;
  categories: AppCategory[];
  useCases: string[];
  /** Set when the app signs in through Awesomic instead of Composio; Composio cannot connect it then. */
  connectsVia?: Exclude<AppConnectsVia, "partner">;
  /** How an Awesomic app signs in: `none` when it needs no sign-in (it may still need adding). Composio apps take theirs from the catalog. */
  connectKind?: ConnectKind;
}

export const CURATED_APPS: readonly CuratedApp[] = [
  // Communication
  {
    toolkit: "gmail",
    name: "Gmail",
    line: "Triage your inbox, summarize threads and draft replies",
    categories: ["Communication"],
    useCases: [
      "Summarize unread email from today",
      "Find the last invoice from Stripe",
      "Draft a reply to Anna's thread",
      "Archive newsletters older than a week",
    ],
  },
  {
    toolkit: "outlook",
    name: "Outlook",
    line: "Sort your Outlook email and keep your calendar in order",
    categories: ["Communication", "Calendar"],
    useCases: [
      "Summarize email I got this morning",
      "What meetings do I have tomorrow?",
      "Draft a reply to the latest email from my manager",
    ],
  },
  {
    toolkit: "slack",
    name: "Slack",
    line: "Catch you up on channels and post updates for you",
    categories: ["Communication"],
    useCases: [
      "What did I miss in #general today?",
      "Find the thread where we discussed pricing",
      "Post the release notes to #announcements",
    ],
  },
  {
    toolkit: "microsoft_teams",
    name: "Microsoft Teams",
    line: "Catch you up on Teams chats and post channel updates",
    categories: ["Communication"],
    useCases: [
      "Summarize today's messages in the Design channel",
      "Find who mentioned the budget this week",
      "Post a status update to the Marketing channel",
    ],
  },
  {
    toolkit: "discord",
    name: "Discord",
    line: "Read your server's channels and post messages for you",
    categories: ["Communication"],
    useCases: [
      "Which Discord servers am I in?",
      "List the channels on my server",
      "Post the event reminder in #announcements",
    ],
  },
  {
    toolkit: "whatsapp",
    name: "WhatsApp Business",
    line: "Send messages to customers from your business number",
    categories: ["Communication"],
    useCases: [
      "Show my approved message templates",
      "Send the order-ready template to this customer",
      "Send the appointment reminder template to Sam",
    ],
  },
  {
    toolkit: "zoom",
    name: "Zoom",
    line: "Schedule your Zoom meetings and pull up past recordings",
    categories: ["Communication"],
    useCases: [
      "List my Zoom meetings this week",
      "Find the recording of Monday's team call",
      "Schedule a 30-minute Zoom with Alex tomorrow at 3",
    ],
  },
  {
    toolkit: "googlemeet",
    name: "Google Meet",
    line: "Set up Google Meet calls and share the links for you",
    categories: ["Communication"],
    useCases: [
      "Show details of my next Meet call",
      "Create a Meet link for a quick sync",
      "Set up a Meet call for Thursday at 10",
    ],
  },
  // Calendar
  {
    toolkit: "googlecalendar",
    name: "Google Calendar",
    line: "Check your schedule, find free time and book meetings",
    categories: ["Calendar"],
    useCases: [
      "What's on my calendar tomorrow?",
      "Find a free hour this week for deep work",
      "Book a call with Sam on Friday at 2pm",
      "Move my 4pm meeting to next Monday",
    ],
  },
  {
    toolkit: "calendly",
    name: "Calendly",
    line: "See who booked time with you and share your booking links",
    categories: ["Calendar"],
    useCases: [
      "Who booked a call with me this week?",
      "Show my Calendly event types",
      "Give me my 30-minute booking link",
    ],
  },
  // Productivity
  {
    toolkit: "browser",
    name: "Browser",
    line: "Open web pages, read them and take screenshots for you",
    categories: ["Productivity"],
    useCases: [
      "Summarize the pricing page of linear.app",
      "Take a screenshot of our homepage on mobile",
      "Compare the features listed on these two sites",
    ],
    connectsVia: "mcp",
    connectKind: "none",
  },
  {
    toolkit: "notion",
    name: "Notion",
    line: "Find answers in your Notion pages and keep databases updated",
    categories: ["Productivity"],
    useCases: [
      "Find our onboarding checklist in Notion",
      "Summarize the Q3 planning page",
      "Add a row to the Content calendar database",
      "Create a meeting notes page for today",
    ],
  },
  {
    toolkit: "asana",
    name: "Asana",
    line: "Track your Asana tasks and keep projects moving",
    categories: ["Productivity"],
    useCases: [
      "What tasks are due this week?",
      "Show overdue tasks in the Launch project",
      "Create a task to review the landing page",
    ],
  },
  {
    toolkit: "linear",
    name: "Linear",
    line: "Triage your Linear issues and file new ones for you",
    categories: ["Productivity", "Developer"],
    useCases: [
      "What's assigned to me in the current cycle?",
      "List open bugs labeled urgent",
      "File an issue for the broken signup button",
    ],
  },
  {
    toolkit: "jira",
    name: "Jira",
    line: "Look up Jira issues, track sprints and file new tickets",
    categories: ["Productivity", "Developer"],
    useCases: [
      "Show my open issues in this sprint",
      "Summarize the blockers on the board",
      "Create a bug ticket for the checkout error",
    ],
  },
  {
    toolkit: "trello",
    name: "Trello",
    line: "Review your Trello boards and add cards for you",
    categories: ["Productivity"],
    useCases: [
      "What's in the Doing list on my board?",
      "Find cards due this week",
      "Add a card for the newsletter draft",
    ],
  },
  {
    toolkit: "clickup",
    name: "ClickUp",
    line: "Keep track of your ClickUp tasks and update them for you",
    categories: ["Productivity"],
    useCases: [
      "List my ClickUp tasks due today",
      "Show tasks in progress for the website list",
      "Create a task to update the pricing page",
    ],
  },
  {
    toolkit: "monday",
    name: "monday.com",
    line: "Check your monday.com boards and update items for you",
    categories: ["Productivity"],
    useCases: [
      "Show items marked Stuck on my board",
      "What's due this week on the Marketing board?",
      "Add an item for the new campaign brief",
    ],
  },
  {
    toolkit: "todoist",
    name: "Todoist",
    line: "Plan your day from Todoist and add tasks as you go",
    categories: ["Productivity"],
    useCases: [
      "What's on my Todoist list today?",
      "Show overdue tasks in my Work project",
      "Add a task to call the accountant on Monday",
    ],
  },
  {
    toolkit: "googletasks",
    name: "Google Tasks",
    line: "Keep your Google Tasks lists up to date",
    categories: ["Productivity"],
    useCases: ["Show my open Google Tasks", "What's on my Errands list?", "Add a task to renew my passport"],
  },
  {
    toolkit: "airtable",
    name: "Airtable",
    line: "Look up records in your Airtable bases and update them",
    categories: ["Productivity", "Data & analytics"],
    useCases: [
      "Find records in my CRM base with status Lead",
      "Summarize this week's entries in the Orders table",
      "Add a new row to the Content tracker",
    ],
  },
  {
    toolkit: "miro",
    name: "Miro",
    line: "Read your Miro boards and add sticky notes for you",
    categories: ["Productivity"],
    useCases: [
      "List my Miro boards",
      "Summarize the sticky notes on the retro board",
      "Add a sticky note with today's ideas",
    ],
  },
  // Files & docs
  {
    toolkit: "googledrive",
    name: "Google Drive",
    line: "Find files in your Drive, read them and share them for you",
    categories: ["Files & docs"],
    useCases: [
      "Find the latest pitch deck in my Drive",
      "Summarize the contract PDF from last week",
      "Share the Q3 report folder with Maria",
    ],
  },
  {
    toolkit: "googledocs",
    name: "Google Docs",
    line: "Read your documents and write new ones for you",
    categories: ["Files & docs"],
    useCases: [
      "Summarize the product brief doc",
      "Pull the action items from my meeting notes",
      "Create a doc with a draft blog post outline",
    ],
  },
  {
    toolkit: "googlesheets",
    name: "Google Sheets",
    line: "Pull numbers from your spreadsheets and update cells for you",
    categories: ["Files & docs", "Data & analytics"],
    useCases: [
      "What were total sales in the May tab?",
      "Find rows where the status is Pending",
      "Add today's signups to the tracker sheet",
    ],
  },
  {
    toolkit: "dropbox",
    name: "Dropbox",
    line: "Find files in your Dropbox and share them for you",
    categories: ["Files & docs"],
    useCases: [
      "Find the brand guidelines PDF in Dropbox",
      "List files added to the Clients folder this week",
      "Create a share link for the final logo files",
    ],
  },
  {
    toolkit: "box",
    name: "Box",
    line: "Find files in your Box and share them for you",
    categories: ["Files & docs"],
    useCases: [
      "Find the signed NDA in Box",
      "List recent files in the Legal folder",
      "Share the onboarding folder with the new hire",
    ],
  },
  {
    toolkit: "one_drive",
    name: "OneDrive",
    line: "Find and read files in your OneDrive",
    categories: ["Files & docs"],
    useCases: [
      "Find the budget spreadsheet in OneDrive",
      "Summarize the proposal document from Monday",
      "List files I changed this week",
    ],
  },
  {
    toolkit: "confluence",
    name: "Confluence",
    line: "Find answers in your Confluence spaces and write pages",
    categories: ["Files & docs"],
    useCases: [
      "Find our deployment runbook in Confluence",
      "Summarize the architecture page",
      "Create a page with this week's release notes",
    ],
  },
  // CRM & sales
  {
    toolkit: "hubspot",
    name: "HubSpot",
    line: "Look up contacts and deals and keep your CRM current",
    categories: ["CRM & sales"],
    useCases: [
      "Show deals closing this month",
      "Find the contact record for Acme's CEO",
      "Update the Acme deal stage to Negotiation",
      "Add a contact for the lead I met today",
    ],
  },
  {
    toolkit: "salesforce",
    name: "Salesforce",
    line: "Look up leads and opportunities and update your records",
    categories: ["CRM & sales"],
    useCases: [
      "List my open opportunities over $10k",
      "Find the account owner for Globex",
      "Create a lead for the person I just met",
    ],
  },
  {
    toolkit: "pipedrive",
    name: "Pipedrive",
    line: "Review your Pipedrive pipeline and update deals for you",
    categories: ["CRM & sales"],
    useCases: [
      "Which deals haven't moved in two weeks?",
      "Show my pipeline by stage",
      "Add a note to the Initech deal",
    ],
  },
  {
    toolkit: "attio",
    name: "Attio",
    line: "Look up people and companies in Attio and update records",
    categories: ["CRM & sales"],
    useCases: [
      "Find the company record for Acme",
      "List people added this week",
      "Update the stage on the Globex record",
    ],
  },
  // Marketing & ads
  {
    toolkit: "googleads",
    name: "Google Ads",
    line: "Report on your campaigns and pause or resume them",
    categories: ["Marketing & ads"],
    useCases: [
      "How did my campaigns perform last week?",
      "Which campaign has the highest cost per click?",
      "Pause the Summer Sale campaign",
    ],
  },
  {
    toolkit: "mailchimp",
    name: "Mailchimp",
    line: "Check your audiences and campaign results in Mailchimp",
    categories: ["Marketing & ads"],
    useCases: [
      "What was the open rate of my last campaign?",
      "How many subscribers joined this month?",
      "Draft a campaign for the product launch",
    ],
  },
  {
    toolkit: "linkedin_ads",
    name: "LinkedIn Ads",
    line: "Report on how your LinkedIn ad campaigns perform",
    categories: ["Marketing & ads"],
    useCases: [
      "How did my LinkedIn campaigns do last month?",
      "Which ad got the most clicks?",
      "Compare spend across my active campaigns",
    ],
  },
  {
    toolkit: "typeform",
    name: "Typeform",
    line: "Read your form responses and sum them up for you",
    categories: ["Marketing & ads", "Data & analytics"],
    useCases: [
      "Summarize responses to my feedback form",
      "How many people filled out the signup form today?",
      "List answers that mention pricing",
    ],
  },
  {
    toolkit: "webflow",
    name: "Webflow",
    line: "Manage your Webflow CMS items and publish your site",
    categories: ["Marketing & ads"],
    useCases: [
      "List the posts in my Blog collection",
      "Find CMS items that are still drafts",
      "Add a new blog post item from this draft",
    ],
  },
  // Social media
  {
    toolkit: "ordinal",
    name: "Ordinal",
    line: "Draft social posts, review approvals and schedule them for you",
    categories: ["Social media"],
    useCases: [
      "Show posts waiting for my approval",
      "Draft three LinkedIn posts about our launch",
      "Schedule this post for Tuesday at 9am",
    ],
    connectsVia: "mcp",
    connectKind: "oauth",
  },
  {
    toolkit: "linkedin",
    name: "LinkedIn",
    line: "Publish posts on your personal LinkedIn profile",
    categories: ["Social media"],
    useCases: [
      "Show my LinkedIn profile details",
      "Draft a post about our product launch",
      "Publish this announcement on my profile",
    ],
  },
  {
    toolkit: "facebook",
    name: "Facebook Pages",
    line: "Read and publish posts on the Facebook Pages you manage",
    categories: ["Social media"],
    useCases: [
      "Show the latest comments on my Page",
      "Which of my recent posts got the most reactions?",
      "Publish this update on my Page",
      "Reply to the latest comment with a thank-you",
    ],
  },
  {
    toolkit: "instagram",
    name: "Instagram Business",
    line: "Track your business account's posts and insights",
    categories: ["Social media"],
    useCases: [
      "How did my last five posts perform?",
      "Show new comments on my latest post",
      "Reply to questions in the comments",
    ],
  },
  {
    toolkit: "youtube",
    name: "YouTube",
    line: "Check your channel's videos and keep playlists organized",
    categories: ["Social media"],
    useCases: [
      "List my most-viewed videos",
      "Search YouTube for reviews of standing desks",
      "Update the description of my latest video",
      "Add my newest video to the Tutorials playlist",
    ],
  },
  {
    toolkit: "reddit",
    name: "Reddit",
    line: "Search Reddit, read threads and post for you",
    categories: ["Social media"],
    useCases: [
      "What are people saying about our product on Reddit?",
      "Find top posts in r/startups this week",
      "Summarize the comments on this thread",
      "Reply to this comment with our docs link",
    ],
  },
  // Support
  {
    toolkit: "zendesk",
    name: "Zendesk",
    line: "Triage your support tickets and draft replies",
    categories: ["Support"],
    useCases: [
      "Show open urgent tickets",
      "Summarize the ticket from Acme",
      "Reply to ticket 1234 with the refund steps",
    ],
  },
  {
    toolkit: "intercom",
    name: "Intercom",
    line: "Catch up on customer conversations in Intercom",
    categories: ["Support"],
    useCases: [
      "Summarize today's open conversations",
      "Find conversations about billing this week",
      "Look up the contact who wrote about the bug",
    ],
  },
  {
    toolkit: "freshdesk",
    name: "Freshdesk",
    line: "Sort your Freshdesk tickets and reply to customers",
    categories: ["Support"],
    useCases: [
      "List unresolved tickets from this week",
      "Summarize the latest high-priority ticket",
      "Reply to the ticket about login issues",
    ],
  },
  // Developer
  {
    toolkit: "github",
    name: "GitHub",
    // Our GitHub App: the agent clones with full history and pushes as the person.
    connectsVia: "github_app",
    line: "Clone your repos, commit, push and open pull requests as you",
    categories: ["Developer"],
    useCases: [
      "Clone my repo and summarize the last 20 commits",
      "Which pull requests are waiting on my review?",
      "Fix the failing test and open a pull request",
    ],
  },
  {
    toolkit: "sentry",
    name: "Sentry",
    line: "Dig into your Sentry errors and explain what broke",
    categories: ["Developer"],
    useCases: [
      "What are the top errors this week?",
      "Explain the latest unresolved issue",
      "Show errors from the last release",
    ],
  },
  {
    toolkit: "vercel",
    name: "Vercel",
    line: "Check your Vercel projects and deployment status",
    categories: ["Developer"],
    useCases: [
      "Did my last deployment succeed?",
      "List my Vercel projects",
      "Show the build logs of the failed deploy",
    ],
  },
  {
    toolkit: "supabase",
    name: "Supabase",
    line: "Query your Supabase database and inspect your projects",
    categories: ["Developer", "Data & analytics"],
    useCases: ["List the tables in my database", "How many users signed up this week?", "Show my Supabase projects"],
  },
  // Data & analytics
  {
    toolkit: "google_analytics",
    name: "Google Analytics",
    line: "Report on your website traffic and top pages",
    categories: ["Data & analytics"],
    useCases: [
      "How many visitors did my site get last week?",
      "What are my top pages this month?",
      "Where does most of my traffic come from?",
    ],
  },
  {
    toolkit: "posthog",
    name: "PostHog",
    line: "Answer questions about how people use your product",
    categories: ["Data & analytics"],
    useCases: [
      "How many people used the new feature this week?",
      "Show signups by day for the last month",
      "Which events grew the most this week?",
    ],
  },
  {
    toolkit: "mixpanel",
    name: "Mixpanel",
    line: "Query your Mixpanel events and funnels for you",
    categories: ["Data & analytics"],
    useCases: [
      "What's the signup conversion this month?",
      "Show daily active users for the last 30 days",
      "Which step loses the most users in onboarding?",
    ],
  },
  // Finance
  {
    toolkit: "stripe",
    name: "Stripe",
    line: "Look up payments, customers and subscriptions in Stripe",
    categories: ["Finance"],
    useCases: [
      "How much revenue did we make last week?",
      "Find the latest payment from Acme",
      "List subscriptions that were canceled this month",
    ],
  },
  {
    toolkit: "quickbooks",
    name: "QuickBooks",
    line: "Look up invoices, bills and customers in QuickBooks",
    categories: ["Finance"],
    useCases: ["Which invoices are overdue?", "Show bills due this month", "Find the customer record for Globex"],
  },
  {
    toolkit: "xero",
    name: "Xero",
    line: "Look up invoices and contacts in your Xero books",
    categories: ["Finance"],
    useCases: [
      "List unpaid invoices",
      "Find invoices for Acme this year",
      "Show the contact details for my accountant",
    ],
  },
  {
    toolkit: "shopify",
    name: "Shopify",
    line: "Check your store's orders, products and customers",
    categories: ["Finance"],
    useCases: [
      "How many orders came in today?",
      "Which products are low in stock?",
      "Find the latest order from this customer",
    ],
  },
  // Design
  {
    toolkit: "imagegen",
    name: "Image Generation",
    line: "Create and edit images and short videos for your work",
    categories: ["Design"],
    useCases: [
      "Make a hero image for a coffee shop website",
      "Remove the background from this product photo",
      "Turn this image into a 5-second looping video",
    ],
    connectsVia: "mcp",
    connectKind: "none",
  },
  {
    toolkit: "templates",
    name: "Templates",
    line: "Start your work from Awesomic design templates",
    categories: ["Design"],
    useCases: [
      "Find a landing page template for a SaaS launch",
      "Show me pitch deck templates",
      "Start a portfolio site from a template",
    ],
    connectsVia: "mcp",
    connectKind: "none",
  },
  {
    toolkit: "video-studio",
    name: "Video Studio",
    line: "Turn your project content into real rendered videos",
    categories: ["Design"],
    useCases: [
      "Make a 30-second promo video from this project",
      "Render a product walkthrough from these screenshots",
      "Create a vertical teaser for Instagram Reels",
    ],
    connectsVia: "mcp",
    connectKind: "none",
  },
  {
    toolkit: "figma",
    name: "Figma",
    line: "Read your Figma files and catch up on comments",
    categories: ["Design"],
    useCases: [
      "List the pages in my design file",
      "Summarize the comments on the homepage design",
      "Reply to the latest comment on this file",
    ],
  },
  {
    toolkit: "canva",
    name: "Canva",
    line: "Find your Canva designs and export them for you",
    categories: ["Design"],
    useCases: [
      "List my recent Canva designs",
      "Find my designs with launch in the title",
      "Export the event poster as a PDF",
    ],
  },
];

const CURATED_BY_TOOLKIT = new Map(CURATED_APPS.map((app) => [app.toolkit, app]));

/** Every curated slug, in listing order (search orders by position here). */
export const CURATED_TOOLKITS: readonly string[] = CURATED_APPS.map((app) => app.toolkit);

/** The curated entry for a toolkit, or null for the long tail. */
export function findCuratedApp(toolkit: string): CuratedApp | null {
  return CURATED_BY_TOOLKIT.get(toolkit) ?? null;
}

/** Who a toolkit's sign-in goes through; everything not curated otherwise is Composio's. */
export function appConnectsVia(toolkit: string): AppConnectsVia {
  return findCuratedApp(toolkit)?.connectsVia ?? "partner";
}
