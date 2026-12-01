/**
 * The brief planner's playbook (AWE-242) — the brief's table as data.
 *
 * The product team edits this file, not the flow: a new deliverable is a new
 * entry in `BRIEF_PLANNER_PLAYBOOK`, a new topic is a new entry in
 * `BRIEF_PLANNER_TOPICS`. The planner harness (`modules/planner`, #4715) reads
 * them as its catalog (`planner.ts`): the deliverables other than the remix and
 * "Something else" are the design task types, and their topics are hints, not
 * a gate. The model writes each question and its options.
 *
 * Two things the tables encode:
 *   - `mustAsk` / `niceToHave`: the topics a deliverable usually needs, the
 *     ones it needs first, which the model is given as hints;
 *   - `answeredBy`: the markers that say the client's prompt already answers
 *     a topic, so the planner never asks about it (the rule lives in code, not
 *     only in the prompt).
 */

export interface BriefTopic {
  id: string;
  /** The topic's short label, as the model is told it. */
  header: string;
  /** `url` when the answer is a web address: its card takes one, and a URL typed in the composer lands on it. */
  kind?: "url";
  /**
   * Lower-case markers that say the client's prompt already answers this topic.
   * A prompt carrying one of them is never asked about it again.
   */
  answeredBy: string[];
}

export interface BriefDeliverable {
  id: string;
  label: string;
  /** The topics this deliverable cannot be built without. */
  mustAsk: string[];
  /** The topics that sharpen the result when they are known. */
  niceToHave: string[];
  /** Client basics (name, website, about the business) this deliverable never asks. */
  skipBasics?: string[];
  /** The basics are asked only when the model proposes them: personal work needs none (copy, #4884). */
  basicsOptional?: boolean;
}

export const BRIEF_PLANNER_TOPICS: readonly BriefTopic[] = [
  {
    id: "goal",
    header: "Goal",
    answeredBy: [
      "goal",
      "purpose",
      "objective",
      "aim",
      "to collect",
      "to sell",
      "to promote",
      "to book",
      "to inform",
      "to explain",
      "to launch",
      "to drive",
      "leads",
      "sign ups",
      "signups",
      "bookings",
      "demo requests",
    ],
  },
  {
    id: "audience",
    header: "Audience",
    answeredBy: [
      "audience",
      "customers",
      "clients",
      "users",
      "target group",
      "for professionals",
      "for teams",
      "for founders",
      "for students",
      "b2b",
      "b2c",
    ],
  },
  {
    id: "sections",
    header: "Sections",
    answeredBy: [
      "hero",
      "pricing",
      "features",
      "testimonials",
      "faq",
      "contact",
      "footer",
      "navbar",
      "nav bar",
      "sections",
      "one-pager",
      "one pager",
    ],
  },
  {
    id: "style",
    header: "Style",
    answeredBy: [
      "style",
      "minimal",
      "bold",
      "playful",
      "corporate",
      "editorial",
      "vibe",
      "aesthetic",
      "look and feel",
      "dark theme",
      "light theme",
      "colors",
      "colours",
      "palette",
      "typography",
    ],
  },
  {
    id: "content",
    header: "Content",
    answeredBy: ["copy", "text", "content", "words", "blog posts", "articles", "our story", "founder story"],
  },
  {
    id: "website",
    header: "Website",
    kind: "url",
    // A URL in the prompt answers this topic by itself; the planner also drops
    // the question when a brand is already saved.
    answeredBy: [],
  },
  {
    id: "brand",
    header: "Brand",
    answeredBy: ["brand", "logo", "brand kit", "our palette", "our colours", "our colors", "our typography"],
  },
  {
    // A remix's own question (AWE-245): what to change in the template.
    id: "changes",
    header: "What to change",
    answeredBy: ["change the", "replace the", "swap the"],
  },
  {
    id: "reference",
    header: "Reference",
    kind: "url",
    answeredBy: ["reference", "inspiration", "similar to", "like this", "example site"],
  },
  // The approved question playbook (Agent Brief Planner, Nov 2026): the topics the
  // deliverables below need beyond a page's goal and audience.
  {
    // A deck's purpose: its own menu, because a page's goals (sell, leads)
    // are not why a deck is made.
    id: "purpose",
    header: "Purpose",
    answeredBy: [
      "purpose",
      "investor",
      "investors",
      "fundraise",
      "fundraising",
      "raising",
      "seed round",
      "series a",
      "pitch deck",
      "sales deck",
      "sales pitch",
      "internal",
      "board meeting",
      "all-hands",
      "conference",
      "keynote",
    ],
  },
  {
    id: "slides",
    header: "Slides",
    answeredBy: ["slides", "slide"],
  },
  {
    // Where a video is shown; the format follows from it (TikTok is 9:16).
    id: "placement",
    header: "Where it's shown",
    answeredBy: [
      "tiktok",
      "reels",
      "instagram",
      "youtube",
      "shorts",
      "hero video",
      "website hero",
      "ad",
      "ads",
      "linkedin",
    ],
  },
  {
    id: "length",
    header: "Length",
    answeredBy: ["seconds", "second", "secs", "sec", "minute", "minutes", "6s", "10s", "15s", "30s", "60s", "90s"],
  },
  {
    id: "audio",
    header: "Sound",
    answeredBy: ["voiceover", "voice-over", "voice over", "narration", "music", "soundtrack", "no sound", "silent"],
  },
  {
    id: "subject",
    header: "Subject",
    answeredBy: [
      "subject",
      "featuring",
      "showing",
      "photo of",
      "image of",
      "picture of",
      "illustration of",
      "portrait of",
    ],
  },
  {
    // Where an image is used, which also sets its size.
    id: "usage",
    header: "Where it's used",
    answeredBy: [
      "print",
      "poster",
      "flyer",
      "banner",
      "instagram",
      "social",
      "website",
      "blog header",
      "hero image",
      "square",
      "vertical",
      "horizontal",
      "landscape",
      "16:9",
      "9:16",
      "1:1",
      "4:5",
      "a4",
    ],
  },
  // The name and what the business does are client basics now (#4876):
  // `name` and `about_business` in `modules/planner/domain/catalog.ts`.
  {
    // Three words for the brand's personality.
    id: "personality",
    header: "Personality",
    answeredBy: ["personality", "should feel", "feel like", "words that describe"],
  },
  {
    id: "logo_type",
    header: "Logo type",
    answeredBy: ["wordmark", "word mark", "symbol", "monogram", "lettermark", "emblem", "mascot"],
  },
  {
    id: "platform",
    header: "Platform",
    answeredBy: [
      "instagram",
      "linkedin",
      "tiktok",
      "facebook",
      "twitter",
      "pinterest",
      "youtube",
      "google ads",
      "meta ads",
      "stories",
    ],
  },
  {
    // The offer or message a post, ad or banner carries.
    id: "offer",
    header: "Offer",
    // Only words that carry the offer itself. A word that merely names a kind
    // of post ("a promo post", "a sale banner", "an offer") says nothing about
    // what is on offer, so it never answers the question.
    answeredBy: [
      "percent off",
      "off everything",
      "free shipping",
      "buy one get one",
      "bogo",
      "promo code",
      "discount code",
      "coupon code",
      "announcing",
    ],
  },
  {
    id: "email_type",
    header: "Email type",
    answeredBy: [
      "newsletter",
      "promo",
      "promotional",
      "onboarding",
      "welcome email",
      "welcome series",
      "announcement",
      "drip",
      "nurture",
      "abandoned cart",
    ],
  },
  {
    id: "cta",
    header: "Call to action",
    answeredBy: [
      "call to action",
      "cta",
      "sign up",
      "signup",
      "book a",
      "buy now",
      "shop now",
      "learn more",
      "register",
      "download",
    ],
  },
  {
    id: "email_tool",
    header: "Email tool",
    answeredBy: ["mailchimp", "klaviyo", "hubspot", "sendgrid", "convertkit", "beehiiv", "brevo", "resend"],
  },
  {
    // The two or three things an app's people need to do in it.
    id: "jobs",
    header: "Main tasks",
    answeredBy: [
      "track",
      "manage",
      "monitor",
      "to see",
      "to add",
      "to create",
      "to edit",
      "to upload",
      "should let",
      "let users",
      "lets users",
      "can see",
      "can add",
    ],
  },
  {
    id: "data",
    header: "Data",
    answeredBy: ["data", "metrics", "kpis", "kpi", "charts", "analytics", "database", "spreadsheet", "csv", "api"],
  },
  {
    id: "login",
    header: "Login",
    answeredBy: ["login", "log in", "sign in", "signin", "accounts", "authentication", "auth"],
  },
  // The Web/UI designer persona's topics (#4877, from the task form's Landing
  // Page, Website & App and Mobile App questions). How to ask them lives in
  // the persona's guide (`modules/planner/guides/web-ui-designer.md`).
  {
    // A new product, a redesign of what exists, or a first version to test.
    id: "scope",
    header: "Scope",
    answeredBy: ["mvp", "redesign", "re-design", "revamp", "rebuild", "full product", "from scratch", "first version"],
  },
  {
    // What a site or app is built on or runs on. Not `platform`: that one is where a post or an ad is shown.
    id: "build_platform",
    header: "Platform",
    answeredBy: [
      "ios",
      "android",
      "iphone",
      "ipad",
      "webflow",
      "wordpress",
      "framer",
      "shopify",
      "wix",
      "squarespace",
      "react native",
      "flutter",
    ],
  },
  // The other personas' topics (#4879–#4884). How each is asked lives in the
  // persona's guide (`modules/planner/guides/*.md`); here only its id, label and
  // the words that say a request already answers it.
  {
    // Colours to use or avoid, with the studio's own palette ("Pick for me") as
    // the first option, when no website or saved brand gives them (#4879).
    id: "colors",
    header: "Colours",
    answeredBy: ["our colors", "our colours", "brand colors", "brand colours", "color palette", "colour palette"],
  },
  {
    // Dimensions, format or resolution of a print, post, banner or video.
    id: "size",
    header: "Size",
    answeredBy: ["a3", "a4", "a5", "us letter", "1080x1080", "1080x1920", "1920x1080", "300x250", "728x90", "4k"],
  },
  {
    id: "medium",
    header: "Print or digital",
    answeredBy: ["printed", "for print", "to print", "digital only", "ebook", "e-book", "pdf"],
  },
  {
    // Photos, logos, manuscript or copy the client already has.
    id: "assets",
    header: "What you have",
    answeredBy: ["our photos", "product shots", "product photos", "manuscript", "we have the copy", "copy is ready"],
  },
  {
    // Photo edits: retouching, background removal, colour correction.
    id: "edits",
    header: "Edits",
    answeredBy: [
      "remove the background",
      "background removal",
      "retouch",
      "retouching",
      "colour correct",
      "color correct",
    ],
  },
  {
    id: "footage",
    header: "Footage",
    answeredBy: ["footage", "b-roll", "our clips", "existing video", "existing videos"],
  },
  {
    // Where a human shoot happens: the place, the country and the city (the Talent handoff, #4882).
    id: "location",
    header: "Location",
    // No markers: "at their store" names a place, not the country and city the crew needs.
    answeredBy: [],
  },
  {
    // The design a no-code build implements: a Figma or other link.
    id: "design_file",
    header: "Design",
    kind: "url",
    answeredBy: ["figma.com", "figma link"],
  },
  {
    id: "languages",
    header: "Languages",
    answeredBy: ["multilingual", "multi-language", "single language", "one language", "bilingual"],
  },
  {
    id: "animations",
    header: "Animations",
    answeredBy: ["animation", "animations", "no animations", "interactions"],
  },
  {
    id: "integrations",
    header: "Integrations",
    answeredBy: ["calendly", "typeform", "stripe", "zapier", "airtable", "hubspot", "mailchimp", "booking plugin"],
  },
  {
    // The CMS and who edits the content after launch.
    id: "cms",
    header: "Content editing",
    answeredBy: ["cms", "blog collection", "we will edit", "we'll edit"],
  },
  {
    id: "hosting",
    header: "Domain & hosting",
    answeredBy: ["domain", "hosting", "hosted on"],
  },
  {
    // Whether a paid font may be licensed for a wordmark (#4879, the task form's Logo & Identity question).
    id: "font_license",
    header: "Font licence",
    answeredBy: ["font licence", "font license", "free fonts only", "google fonts only"],
  },
  {
    // The length of a text (a video's length is `length`).
    id: "copy_length",
    header: "Length",
    answeredBy: ["word count", "words long", "long-form", "long form", "short post"],
  },
  {
    id: "keywords",
    header: "Keywords",
    answeredBy: ["main keyword", "target keyword", "target keywords", "keywords:"],
  },
  {
    // Proper names, terms to use, and words to avoid.
    id: "word_choice",
    header: "Words to use or avoid",
    answeredBy: ["avoid the word", "don't say", "do not use the word"],
  },
];

export const BRIEF_PLANNER_PLAYBOOK: readonly BriefDeliverable[] = [
  // The nine deliverables of the approved question playbook, then "Something else".
  // "Must" is `mustAsk`; "Nice to have" is `niceToHave`. The client basics
  // (name, website, about the business) come before both for every design
  // task (#4876); the website stays in the rows that had it, where it also
  // decides who gets the no-website stand-ins (`planner.ts`). A `website` plan is a
  // landing page's sibling: the id stays so a plan stored before this table
  // still reads as one.
  {
    id: "landing_page",
    label: "Landing page",
    mustAsk: ["website", "goal"],
    niceToHave: ["audience", "sections", "reference", "build_platform", "colors"],
  },
  {
    id: "website",
    label: "Website",
    mustAsk: ["website", "goal"],
    niceToHave: ["audience", "scope", "sections", "jobs", "reference", "build_platform", "colors"],
  },
  {
    id: "deck",
    label: "Pitch deck or presentation",
    mustAsk: ["website", "purpose", "audience"],
    niceToHave: ["content", "slides", "assets", "reference", "colors"],
  },
  {
    id: "video",
    label: "Video or motion",
    mustAsk: ["placement", "length"],
    niceToHave: ["audio", "content", "footage", "size", "style", "reference", "location", "colors"],
  },
  {
    id: "image",
    label: "Illustration or image",
    mustAsk: ["subject", "usage"],
    niceToHave: ["style", "edits", "size", "assets", "reference", "colors"],
  },
  {
    // The id predates the playbook's name for it: a plan stored as a brand kit still reads.
    id: "brand_kit",
    label: "Logo or identity",
    // The name and the business come first as client basics; a logo has no
    // website to read a brand from yet (colours they like ship with the
    // Brand designer persona).
    mustAsk: ["personality", "colors"],
    skipBasics: ["website"],
    niceToHave: ["logo_type", "usage", "style", "reference", "font_license"],
  },
  {
    id: "social",
    label: "Social posts, ads or banners",
    mustAsk: ["platform", "offer"],
    niceToHave: ["cta", "size", "assets", "brand", "reference", "colors"],
  },
  {
    id: "email",
    label: "Email",
    mustAsk: ["email_type", "cta"],
    niceToHave: ["audience", "email_tool", "assets", "reference", "colors"],
  },
  {
    id: "app",
    label: "App, dashboard or tool",
    mustAsk: ["audience", "jobs"],
    niceToHave: ["build_platform", "scope", "sections", "data", "login", "reference", "colors"],
  },
  // The rows the later personas brought (#4880, #4883, #4884).
  {
    id: "print",
    label: "Print, packaging or book",
    mustAsk: ["medium", "size"],
    niceToHave: ["assets", "style", "reference", "colors"],
  },
  {
    // A site built in Webflow, WordPress or Framer from a design that exists.
    id: "site_build",
    label: "Website build (Webflow, WordPress or Framer)",
    mustAsk: ["design_file", "build_platform"],
    niceToHave: ["languages", "animations", "integrations", "cms", "hosting"],
  },
  {
    // Text the person wants written: copy, a blog post, SEO content. No website
    // card: its brand is not what the words need.
    id: "copy",
    label: "Copywriting or SEO content",
    mustAsk: ["goal", "audience"],
    niceToHave: ["copy_length", "keywords", "word_choice", "reference"],
    skipBasics: ["website"],
    basicsOptional: true,
  },
  {
    id: "remix",
    label: "Remix of a template",
    // A remix never asks what to build: the template is the starting point
    // (AWE-245). Its topics are `REMIX_TOPICS` in `remix.ts`.
    mustAsk: ["website", "goal"],
    niceToHave: ["changes", "brand"],
  },
  {
    id: "other",
    label: "Something else",
    mustAsk: ["goal", "audience"],
    niceToHave: ["reference", "content"],
  },
];

export function briefDeliverable(id: string): BriefDeliverable | undefined {
  return BRIEF_PLANNER_PLAYBOOK.find((deliverable) => deliverable.id === id);
}
