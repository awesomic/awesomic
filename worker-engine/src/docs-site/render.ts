import { REQUIRED_CAPABILITY_IDS } from "../docs-catalog/catalog";
import {
  DOCS_CHANGELOG_ROUTE,
  DOCS_PILOT_CATEGORIES,
  docsCapabilityRoute,
  docsRawCapabilityRoute,
} from "../docs-catalog/pilot";
import { type PublicRegistry, serializePublicRegistry } from "../docs-catalog/registry";
import { instanceDefaults } from "../shared/instance-defaults";
import type { DocsChangelog } from "./changelog";
import type { DocsContentSection, ParsedDocsPage } from "./content";

export const DOCS_SEARCH_MAX_CORPUS_BYTES = 256 * 1024;
export const DOCS_SEARCH_MAX_QUERY_BYTES = 256;
export const DOCS_SEARCH_MAX_RESULTS = 4;

export const DOCS_BUNDLE_PATHS: readonly string[] = [
  "docs/index.html",
  ...REQUIRED_CAPABILITY_IDS.map((id) => `docs/capabilities/${id}.html`),
  "docs/changelog.html",
  ...REQUIRED_CAPABILITY_IDS.map((id) => `docs/raw/capabilities/${id}.md`),
  "docs/raw/changelog.md",
  "docs/search-index.json",
  "docs/capabilities.json",
  "docs/site.css",
  "llms.txt",
  "studio/docs/llms.txt",
] as const;

export type DocsBundlePath = string;
export type DocsBundle = Map<DocsBundlePath, string>;

type SearchRecord = {
  id: string;
  title: string;
  summary: string;
  url: string;
  terms: string;
};

const INDEX_CANONICAL_URL = "/docs";
/** The Studio app (`instance-defaults.ts`); without a configured app host the link stays on the docs origin. */
const DOCS_STUDIO_ORIGIN = instanceDefaults.appOriginHosts[0] ? `https://${instanceDefaults.appOriginHosts[0]}` : null;
const DOCS_STUDIO_NEW_PATH = "/new";
const DOCS_STUDIO_REFERRER = "docs";
const DOCS_STUDIO_REFERRER_QUERY = "ref";
const DOCS_STUDIO_TOPIC_QUERY = "topic";
const DOCS_STUDIO_FALLBACK_TOPIC = "what-is-studio";

export class DocsRenderError extends Error {
  constructor(
    readonly code:
      | "RENDER_CORPUS_INVALID"
      | "RENDER_LINK_UNSAFE"
      | "RENDER_MARKDOWN_INVALID"
      | "RENDER_SEARCH_CORPUS_TOO_LARGE",
  ) {
    super(code);
    this.name = "DocsRenderError";
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeLinkTarget(value: string): { href: string; external: boolean } | undefined {
  if (
    value === INDEX_CANONICAL_URL ||
    REQUIRED_CAPABILITY_IDS.some((id) => value === docsCapabilityRoute(id) || value === docsRawCapabilityRoute(id))
  ) {
    return { href: value, external: false };
  }
  if (!value.startsWith("https://") || value.includes("%") || value.includes("\\")) return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash ||
      url.hostname !== url.hostname.toLowerCase() ||
      url.hostname === "localhost" ||
      url.hostname.includes(":") ||
      /^\d+(?:\.\d+){3}$/u.test(url.hostname) ||
      url.href !== value
    ) {
      return undefined;
    }
    return { href: value, external: true };
  } catch {
    return undefined;
  }
}

function renderInline(markdown: string): string {
  let cursor = 0;
  let html = "";
  const tokenPattern = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\))/gu;
  for (const match of markdown.matchAll(tokenPattern)) {
    const index = match.index;
    if (index > cursor) html += escapeHtml(markdown.slice(cursor, index));
    const token = match[0];
    if (token.startsWith("**")) {
      html += `<strong>${escapeHtml(token.slice(2, -2))}</strong>`;
    } else if (token.startsWith("`")) {
      html += `<code>${escapeHtml(token.slice(1, -1))}</code>`;
    } else {
      const separator = token.indexOf("](");
      const label = token.slice(1, separator);
      const destination = token.slice(separator + 2, -1);
      const safe = safeLinkTarget(destination);
      if (!safe) throw new DocsRenderError("RENDER_LINK_UNSAFE");
      html += safe.external
        ? `<a href="${escapeHtml(safe.href)}" rel="noreferrer noopener">${escapeHtml(label)}</a>`
        : `<a href="${escapeHtml(safe.href)}">${escapeHtml(label)}</a>`;
    }
    cursor = index + token.length;
  }
  return html + escapeHtml(markdown.slice(cursor));
}

function renderMarkdown(markdown: string): string {
  const blocks = markdown.trim().split(/\n{2,}/u);
  return blocks
    .map((block) => {
      const lines = block.split("\n");
      if (/^\d+\.\s+/u.test(lines[0] ?? "")) {
        const items: string[] = [];
        let expectedNumber = 1;
        let current = "";
        for (const line of lines) {
          const marker = /^(\d+)\.\s+(.+)$/u.exec(line);
          if (marker) {
            if (current) items.push(current);
            if (Number(marker[1]) !== expectedNumber || !marker[2]?.trim()) {
              throw new DocsRenderError("RENDER_MARKDOWN_INVALID");
            }
            current = marker[2].trim();
            expectedNumber += 1;
            continue;
          }
          if (!current || /^\d+\./u.test(line) || line.trim().length === 0) {
            throw new DocsRenderError("RENDER_MARKDOWN_INVALID");
          }
          current = `${current} ${line.trim()}`;
        }
        if (!current) throw new DocsRenderError("RENDER_MARKDOWN_INVALID");
        items.push(current);
        return `<ol>${items.map((item) => `<li>${renderInline(item)}</li>`).join("")}</ol>`;
      }
      if (lines.some((line) => /^\d+\.\s+/u.test(line))) {
        throw new DocsRenderError("RENDER_MARKDOWN_INVALID");
      }
      return `<p>${renderInline(lines.map((line) => line.trim()).join(" "))}</p>`;
    })
    .join("\n");
}

function renderSection(section: DocsContentSection): string {
  const id = section.heading
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "");
  return `<section class="article-section" aria-labelledby="${id}">
<h2 id="${id}">${escapeHtml(section.heading)}</h2>
${renderMarkdown(section.markdown)}
</section>`;
}

function escapeRawMarkdownHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function orderedPages(pages: readonly ParsedDocsPage[]): ParsedDocsPage[] {
  if (pages.length !== REQUIRED_CAPABILITY_IDS.length) throw new DocsRenderError("RENDER_CORPUS_INVALID");
  const byId = new Map(pages.map((page) => [page.capabilityId, page]));
  if (byId.size !== REQUIRED_CAPABILITY_IDS.length) throw new DocsRenderError("RENDER_CORPUS_INVALID");
  return REQUIRED_CAPABILITY_IDS.map((id) => {
    const page = byId.get(id);
    if (!page) throw new DocsRenderError("RENDER_CORPUS_INVALID");
    if (page.canonicalUrl !== `/docs/capabilities/${id}` || page.rawMarkdownUrl !== `/docs/raw/capabilities/${id}.md`) {
      throw new DocsRenderError("RENDER_CORPUS_INVALID");
    }
    return page;
  });
}

function markdownSearchText(markdown: string): string {
  return markdown
    .replaceAll(/\s+/gu, " ")
    .replaceAll(/\*\*([^*]+)\*\*/gu, "$1")
    .replaceAll(/`([^`]+)`/gu, "$1")
    .replaceAll(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replaceAll(/(?:^|\s)\d+\.\s+/gu, " ")
    .trim();
}

function searchRecords(pages: readonly ParsedDocsPage[]): SearchRecord[] {
  const records = pages.map((page) => ({
    id: page.capabilityId,
    title: page.title,
    summary: page.summary,
    url: `/docs/capabilities/${page.capabilityId}`,
    terms: [
      page.capabilityId,
      page.title,
      page.summary,
      ...page.prerequisites,
      ...page.userFlow,
      ...page.sections.map(({ heading, markdown }) => `${heading} ${markdownSearchText(markdown)}`),
    ].join(" "),
  }));
  const bytes = Buffer.byteLength(JSON.stringify(records), "utf8");
  if (bytes > DOCS_SEARCH_MAX_CORPUS_BYTES) throw new DocsRenderError("RENDER_SEARCH_CORPUS_TOO_LARGE");
  return records;
}

function safeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export const DOCS_SEARCH_SCRIPT = `(()=>{"use strict";
const MAX_QUERY_BYTES=${DOCS_SEARCH_MAX_QUERY_BYTES};
const MAX_RESULTS=${DOCS_SEARCH_MAX_RESULTS};
const input=document.getElementById("docs-search");
const output=document.getElementById("docs-search-results");
const status=document.getElementById("docs-search-status");
const data=document.getElementById("docs-search-data");
const encoder=new TextEncoder();
if(!input||!output||!status||!data)return;
const setStatus=(message,tone="normal")=>{status.textContent=message;status.dataset.tone=tone;};
const clearResults=()=>{while(output.firstChild)output.removeChild(output.firstChild);};
const boundedQuery=(value)=>{let result="";for(const character of value){if(encoder.encode(result+character).byteLength>MAX_QUERY_BYTES)break;result+=character;}return result;};
try{
const records=JSON.parse(data.textContent||"[]");
if(!Array.isArray(records)||records.length!==${REQUIRED_CAPABILITY_IDS.length + 1})throw new Error("SEARCH_DATA_INVALID");
const run=()=>{
const bounded=boundedQuery(input.value);
if(bounded!==input.value)input.value=bounded;
const query=bounded.trim().toLowerCase();
clearResults();
if(!query){setStatus("Search by a goal or feature.");return;}
const matches=records.filter((record)=>String(record.terms).toLowerCase().includes(query)).slice(0,MAX_RESULTS);
if(matches.length===0){setStatus("No results for \u201c"+bounded.trim()+"\u201d.","empty");return;}
for(const record of matches){
const item=document.createElement("li");
const link=document.createElement("a");
const title=document.createElement("strong");
const summary=document.createElement("span");
link.href=record.url;
title.textContent=record.title;
summary.textContent=record.summary;
link.append(title,summary);
item.append(link);
output.append(item);
}
setStatus(matches.length+" "+(matches.length===1?"result":"results")+".");
};
input.addEventListener("input",run);
run();
}catch{clearResults();setStatus("Search is unavailable. Use Browse docs to continue.","error");}
})();`;

function navigation(pages: readonly ParsedDocsPage[], currentId?: string, label = "Documentation pages"): string {
  const byId = new Map(pages.map((page) => [page.capabilityId, page]));
  const groups = DOCS_PILOT_CATEGORIES.map(({ label: categoryLabel, capabilityIds }) => {
    const links = capabilityIds
      .map((id) => {
        const page = byId.get(id);
        if (!page) throw new DocsRenderError("RENDER_CORPUS_INVALID");
        return `<li><a href="${page.canonicalUrl}"${page.capabilityId === currentId ? ' aria-current="page"' : ""}>${escapeHtml(page.title)}</a></li>`;
      })
      .join("\n");
    return `<section class="nav-group"><h2>${escapeHtml(categoryLabel)}</h2><ol>${links}</ol></section>`;
  }).join("\n");
  return `<nav class="docs-nav" aria-label="${label}">
<a class="nav-home" href="/docs">Documentation index</a>
${groups}
<a class="nav-changelog" href="${DOCS_CHANGELOG_ROUTE}"${currentId === "changelog" ? ' aria-current="page"' : ""}>Changelog</a>
</nav>`;
}

function mobileNavigation(pages: readonly ParsedDocsPage[], currentId?: string): string {
  return `<details class="mobile-docs-nav">
<summary>Browse docs <span aria-hidden="true">+</span></summary>
${navigation(pages, currentId, "Mobile documentation pages")}
</details>`;
}

function searchMarkup(records: readonly SearchRecord[]): string {
  return `<section class="search" aria-labelledby="search-heading">
<h2 id="search-heading">Search documentation</h2>
<label for="docs-search">Search by a goal or feature</label>
<input id="docs-search" name="q" type="search" maxlength="${DOCS_SEARCH_MAX_QUERY_BYTES}" autocomplete="off" spellcheck="false">
<p id="docs-search-status" class="search-status" role="status" aria-live="polite">Search by a goal or feature.</p>
<ol id="docs-search-results" class="search-results"></ol>
<noscript><p class="search-status">Search needs JavaScript. Browse all ${REQUIRED_CAPABILITY_IDS.length} guides using the documentation navigation.</p></noscript>
</section>
<script type="application/json" id="docs-search-data">${safeScriptJson(records)}</script>
<script>${DOCS_SEARCH_SCRIPT}</script>`;
}

function pageShell(input: {
  title: string;
  description: string;
  canonicalUrl: string;
  currentId?: string;
  pages: readonly ParsedDocsPage[];
  search: readonly SearchRecord[];
  content: string;
  footer: string;
}): string {
  const studioUrl = docsStudioUrl(input.currentId);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(input.title)} · Studio Docs</title>
<meta name="description" content="${escapeHtml(input.description)}">
<link rel="canonical" href="${escapeHtml(input.canonicalUrl)}">
<link rel="stylesheet" href="/docs/site.css">
</head>
<body>
<a class="skip-link" href="#main-content">Skip to content</a>
<header class="site-header">
<div class="brand-row"><a class="brand" href="/" aria-label="Awesomic home">Awesomic</a><span aria-hidden="true">/</span><a href="/docs">Docs</a></div>
<a class="studio-link" href="${studioUrl}" rel="noreferrer">Open Studio</a>
</header>
${mobileNavigation(input.pages, input.currentId)}
<div class="docs-layout">
<aside>${navigation(input.pages, input.currentId)}</aside>
<main id="main-content" tabindex="-1">
${input.content}
${searchMarkup(input.search)}
</main>
</div>
<footer class="site-footer">${input.footer}<a href="${studioUrl}" rel="noreferrer">Continue in Studio <span aria-hidden="true">↗</span></a></footer>
</body>
</html>
`;
}

function docsStudioUrl(currentId?: string): string {
  const topic = REQUIRED_CAPABILITY_IDS.find((id) => id === currentId) ?? DOCS_STUDIO_FALLBACK_TOPIC;
  const url = new URL(DOCS_STUDIO_NEW_PATH, DOCS_STUDIO_ORIGIN ?? "https://docs.invalid");
  url.searchParams.set(DOCS_STUDIO_REFERRER_QUERY, DOCS_STUDIO_REFERRER);
  url.searchParams.set(DOCS_STUDIO_TOPIC_QUERY, topic);
  return DOCS_STUDIO_ORIGIN ? url.toString() : `${url.pathname}${url.search}`;
}

function relatedPages(page: ParsedDocsPage, pages: readonly ParsedDocsPage[]): ParsedDocsPage[] {
  const byId = new Map<string, ParsedDocsPage>(pages.map((candidate) => [candidate.capabilityId, candidate]));
  const related = page.relationships
    .map(({ capabilityId }) => byId.get(capabilityId))
    .filter((candidate): candidate is ParsedDocsPage => candidate !== undefined);
  if (related.length > 0) return related;
  const index = pages.findIndex(({ capabilityId }) => capabilityId === page.capabilityId);
  const next = pages[index + 1];
  if (next) return [next];
  const first = pages[0];
  if (!first) throw new DocsRenderError("RENDER_CORPUS_INVALID");
  return [first];
}

function articleHtml(page: ParsedDocsPage, pages: readonly ParsedDocsPage[], search: readonly SearchRecord[]): string {
  const sections = page.sections.map(renderSection).join("\n");
  const related = relatedPages(page, pages)
    .map(
      (candidate) =>
        `<li><a href="${candidate.canonicalUrl}"><span>${escapeHtml(candidate.title)}</span><span aria-hidden="true">→</span></a></li>`,
    )
    .join("");
  const content = `<article class="article">
<header class="article-header">
<p class="eyebrow">Studio Docs · ${escapeHtml(page.productStatus)}</p>
<h1>${escapeHtml(page.title)}</h1>
<p class="lede">${escapeHtml(page.summary)}</p>
</header>
<div class="article-body">${sections}</div>
<section class="related" aria-labelledby="related-heading">
<p class="eyebrow">Continue reading</p>
<h2 id="related-heading">Related documentation</h2>
<ul>${related}</ul>
</section>
</article>`;
  const footer = `<div><span>Last verified ${escapeHtml(page.lastVerified)}</span><a href="${page.rawMarkdownUrl}">Read raw Markdown</a></div>`;
  return pageShell({
    title: page.title,
    description: page.summary,
    canonicalUrl: page.canonicalUrl,
    currentId: page.capabilityId,
    pages,
    search,
    content,
    footer,
  });
}

function indexHtml(pages: readonly ParsedDocsPage[], search: readonly SearchRecord[]): string {
  const entries = pages
    .map(
      (page) => `<li>
<a href="${page.canonicalUrl}">
<span class="index-copy"><strong>${escapeHtml(page.title)}</strong><span>${escapeHtml(page.summary)}</span></span>
<span class="index-arrow" aria-hidden="true">→</span>
</a>
</li>`,
    )
    .join("\n");
  const content = `<article class="index">
<header class="index-header">
<p class="eyebrow">Documentation</p>
<h1>Studio Docs</h1>
<p class="lede">Grounded guides for starting work, creating, publishing, extending Studio, and recovering from errors.</p>
</header>
<section class="index-list" aria-labelledby="index-heading">
<div class="section-rule"><h2 id="index-heading">Guides</h2><span>${pages.length} pages</span></div>
<ol>${entries}</ol>
</section>
</article>`;
  return pageShell({
    title: "Awesomic documentation",
    description: "Grounded guides for starting work, creating, publishing, extending, and troubleshooting Awesomic.",
    canonicalUrl: INDEX_CANONICAL_URL,
    pages,
    search,
    content,
    footer: `<div><span>${pages.length} capability guides</span><a href="/llms.txt">Read llms.txt</a></div>`,
  });
}

function rawMarkdown(page: ParsedDocsPage): string {
  const metadata = [
    `# ${escapeRawMarkdownHtml(page.title)}`,
    "",
    escapeRawMarkdownHtml(page.summary),
    "",
    `Canonical URL: ${page.canonicalUrl}`,
    `Product status: ${page.productStatus}`,
    `Publication state: ${page.publicationState}`,
    "",
    "## Prerequisites",
    "",
    ...page.prerequisites.map((item) => `- ${escapeRawMarkdownHtml(item)}`),
    "",
    "## Product flow",
    "",
    ...page.userFlow.map((item, index) => `${index + 1}. ${escapeRawMarkdownHtml(item)}`),
    "",
  ];
  const body = page.sections.flatMap((section) => [
    `## ${escapeRawMarkdownHtml(section.heading)}`,
    "",
    escapeRawMarkdownHtml(section.markdown),
    "",
  ]);
  const relationships =
    page.relationships.length > 0
      ? [
          "## Related capabilities",
          "",
          ...page.relationships.map(({ type, capabilityId }) => `- ${type}: /docs/capabilities/${capabilityId}`),
          "",
        ]
      : [];
  return `${[...metadata, ...body, ...relationships]
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trimEnd()}\n`;
}

function rawChangelog(changelog: DocsChangelog): string {
  return `# ${changelog.title}\n\n${changelog.entries
    .map(({ date, items }) => `## ${date}\n\n${items.map((item) => `- ${item}`).join("\n")}`)
    .join("\n\n")}\n`;
}

function changelogHtml(
  changelog: DocsChangelog,
  pages: readonly ParsedDocsPage[],
  search: readonly SearchRecord[],
): string {
  const sections = changelog.entries
    .map(
      ({ date, items }) => `<section class="article-section" aria-labelledby="changelog-${date}">
<h2 id="changelog-${date}">${escapeHtml(date)}</h2>
<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>
</section>`,
    )
    .join("\n");
  return pageShell({
    title: changelog.title,
    description: "User-facing changes to Studio Docs and documented Studio capabilities.",
    canonicalUrl: DOCS_CHANGELOG_ROUTE,
    currentId: "changelog",
    pages,
    search,
    content: `<article class="article">
<header class="article-header">
<p class="eyebrow">Documentation</p>
<h1>${escapeHtml(changelog.title)}</h1>
<p class="lede">A dated summary of user-facing documentation changes.</p>
</header>
<div class="article-body">${sections}</div>
</article>`,
    footer:
      '<div><span>Public documentation history</span><a href="/docs/raw/changelog.md">Read raw Markdown</a></div>',
  });
}

function llmsText(pages: readonly ParsedDocsPage[]): string {
  return [
    "# Awesomic Docs",
    "",
    "> Public capability documentation for Awesomic.",
    "",
    "Use one relevant raw page at a time:",
    "",
    ...pages.flatMap((page) => [`- [${page.title}](${page.rawMarkdownUrl}): ${page.summary}`]),
    "",
    "Structured public capability data: /docs/capabilities.json",
    "",
  ].join("\n");
}

export const DOCS_SITE_CSS = `:root {
  color-scheme: light;
  --radius: 0.625rem;
  --background: #ffffff;
  --foreground: #171717;
  --card: #ffffff;
  --card-foreground: #171717;
  --primary: #262626;
  --primary-foreground: #fafafa;
  --secondary: #f5f5f5;
  --secondary-foreground: #262626;
  --muted: #f5f5f5;
  --muted-foreground: #737373;
  --accent: #f5f5f5;
  --accent-foreground: #262626;
  --destructive: #b91c1c;
  --border: #e5e5e5;
  --input: #e5e5e5;
  --ring: #737373;
  --sidebar: #fafafa;
  --sidebar-foreground: #171717;
  --sidebar-accent: #f5f5f5;
  --sidebar-accent-foreground: #262626;
  --sidebar-border: #e5e5e5;
  --font-sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-mono: ui-monospace, "SFMono-Regular", Consolas, monospace;
}
* { box-sizing: border-box; }
html { background: var(--background); color: var(--foreground); font-family: var(--font-sans); font-size: 16px; line-height: 1.625; }
body { margin: 0; background: var(--background); }
a { color: inherit; text-underline-offset: .2em; }
a:hover { text-decoration: underline; }
:focus-visible { outline: 3px solid color-mix(in srgb, var(--ring) 50%, transparent); outline-offset: 2px; border-radius: calc(var(--radius) - 2px); }
.skip-link { position: fixed; z-index: 20; left: 1rem; top: 1rem; padding: .5rem .75rem; border-radius: calc(var(--radius) - 2px); background: var(--primary); color: var(--primary-foreground); transform: translateY(-200%); }
.skip-link:focus { transform: none; }
.site-header { min-height: 3.5rem; padding: 0 1rem; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; gap: 1rem; background: var(--background); }
.brand-row { display: flex; align-items: center; gap: .5rem; color: var(--muted-foreground); font-size: .875rem; }
.brand-row a { color: var(--foreground); font-weight: 600; text-decoration: none; }
.studio-link { display: inline-flex; min-height: 2.25rem; align-items: center; justify-content: center; padding: .5rem 1rem; border-radius: calc(var(--radius) - 2px); background: var(--primary); color: var(--primary-foreground); font-size: .875rem; font-weight: 500; text-decoration: none; }
.studio-link:hover { background: #404040; color: var(--primary-foreground); text-decoration: none; }
.docs-layout { display: grid; grid-template-columns: 16rem minmax(0, 1fr); min-height: calc(100vh - 3.5rem); }
aside { border-right: 1px solid var(--sidebar-border); background: var(--sidebar); }
.docs-nav { max-height: 100vh; overflow-y: auto; padding: 1rem .75rem; position: sticky; top: 0; }
.nav-home { display: flex; min-height: 2rem; align-items: center; padding: .375rem .5rem; margin-bottom: .5rem; color: var(--muted-foreground); font-size: .75rem; font-weight: 500; text-decoration: none; }
.nav-group + .nav-group { margin-top: .75rem; }
.nav-group h2 { margin: 0 0 .25rem; padding: 0 .5rem; color: var(--muted-foreground); font-size: .6875rem; font-weight: 600; letter-spacing: .04em; line-height: 1.5; text-transform: uppercase; }
.docs-nav ol { display: grid; gap: .25rem; margin: 0; padding: 0; list-style: none; }
.docs-nav li a { display: flex; min-height: 2rem; align-items: center; padding: .375rem .5rem; border-radius: calc(var(--radius) - 2px); color: var(--sidebar-foreground); font-size: .75rem; line-height: 1.25; text-decoration: none; }
.docs-nav li a:hover { background: var(--sidebar-accent); color: var(--sidebar-accent-foreground); text-decoration: none; }
.docs-nav li a[aria-current="page"] { background: var(--sidebar-accent); color: var(--sidebar-accent-foreground); font-weight: 500; }
.nav-changelog { display: flex; min-height: 2rem; align-items: center; margin-top: .75rem; padding: .375rem .5rem; border-top: 1px solid var(--sidebar-border); color: var(--sidebar-foreground); font-size: .75rem; font-weight: 500; text-decoration: none; }
.nav-changelog[aria-current="page"] { color: var(--primary); font-weight: 600; }
.eyebrow { margin: 0; color: var(--muted-foreground); font-size: .75rem; font-weight: 500; }
.mobile-docs-nav { display: none; }
main { min-width: 0; padding: 3rem 2rem 5rem; }
.article, .index { max-width: 48rem; margin: 0 auto; }
.article-header, .index-header { padding-bottom: 2rem; border-bottom: 1px solid var(--border); }
h1 { margin: .5rem 0 .75rem; font-size: clamp(1.75rem, 4vw, 2rem); line-height: 1.2; letter-spacing: -.025em; font-weight: 600; }
.lede { max-width: 42rem; margin: 0; color: var(--muted-foreground); font-size: .9375rem; line-height: 1.65; }
.article-section { padding: 2rem 0; border-bottom: 1px solid var(--border); }
.article-section h2 { margin: 0 0 .75rem; font-size: 1.125rem; line-height: 1.4; letter-spacing: -.01em; font-weight: 600; }
.article-section p, .article-section ol { margin: 0; color: var(--foreground); font-size: .875rem; }
.article-section ol { padding-left: 1.5rem; }
.article-section li + li { margin-top: .75rem; }
code { padding: .1em .35em; border-radius: .25rem; background: var(--muted); font-family: var(--font-mono); font-size: .85em; }
.index-list { padding-top: 2rem; }
.section-rule { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: .75rem; }
.section-rule h2 { margin: 0; font-size: .875rem; font-weight: 600; }
.section-rule span { color: var(--muted-foreground); font-size: .75rem; }
.index-list ol { margin: 0; padding: 0; list-style: none; }
.index-list ol { overflow: hidden; border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); }
.index-list li + li { border-top: 1px solid var(--border); }
.index-list li a { display: grid; grid-template-columns: minmax(0,1fr) 1.5rem; gap: 1rem; padding: 1rem; text-decoration: none; }
.index-list li a:hover { background: var(--accent); text-decoration: none; }
.index-copy { display: grid; gap: .35rem; }
.index-copy strong { font-size: .875rem; font-weight: 600; }
.index-copy > span { color: var(--muted-foreground); font-size: .8125rem; }
.index-arrow { justify-self: end; color: var(--muted-foreground); }
.related { padding: 2rem 0 0; }
.related h2 { margin: .5rem 0 .75rem; font-size: 1.125rem; font-weight: 600; }
.related ul { overflow: hidden; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--radius); list-style: none; }
.related li + li { border-top: 1px solid var(--border); }
.related a { display: flex; justify-content: space-between; gap: 1rem; padding: .75rem 1rem; font-size: .875rem; font-weight: 500; text-decoration: none; }
.related a:hover { background: var(--accent); text-decoration: none; }
.search { max-width: 48rem; margin: 3rem auto 0; padding: 1rem; border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); }
.search h2 { margin: 0 0 1rem; font-size: 1rem; font-weight: 600; }
.search label { display: block; margin-bottom: .5rem; font-size: .75rem; font-weight: 700; }
.search input { width: 100%; min-height: 2.25rem; padding: .5rem .75rem; border: 1px solid var(--input); border-radius: calc(var(--radius) - 2px); background: transparent; color: var(--foreground); box-shadow: 0 1px 2px rgba(0,0,0,.04); font: inherit; font-size: .875rem; }
.search input:focus-visible { border-color: var(--ring); outline: 3px solid color-mix(in srgb, var(--ring) 25%, transparent); outline-offset: 0; }
.search-status { min-height: 1.25rem; margin: .625rem 0 0; color: var(--muted-foreground); font-size: .75rem; }
.search-status[data-tone="error"] { color: var(--destructive); font-weight: 500; }
.search-results { margin: 1rem 0 0; padding: 0; list-style: none; }
.search-results li + li { border-top: 1px solid var(--border); }
.search-results a { display: grid; gap: .125rem; padding: .625rem 0; font-size: .8125rem; text-decoration: none; }
.search-results span { color: var(--muted-foreground); font-size: .75rem; }
.site-footer { display: flex; justify-content: space-between; gap: 2rem; padding: 1rem; border-top: 1px solid var(--border); background: var(--background); color: var(--muted-foreground); font-size: .75rem; }
.site-footer div { display: flex; gap: 1rem; }
.site-footer a { color: var(--foreground); }
@media (max-width: 48rem) {
  .site-header { min-height: 3.5rem; padding: 0 .75rem; }
  .docs-layout { display: block; min-height: 0; }
  aside { display: none; }
  .mobile-docs-nav { display: block; margin: .75rem .75rem 0; border: 1px solid var(--border); border-radius: var(--radius); background: var(--sidebar); }
  .mobile-docs-nav summary { display: flex; justify-content: space-between; min-height: 2.5rem; align-items: center; padding: .5rem .75rem; cursor: pointer; font-size: .8125rem; font-weight: 500; }
  .mobile-docs-nav[open] summary span { transform: rotate(45deg); }
  .mobile-docs-nav .docs-nav { padding: 0 .5rem .5rem; position: static; }
  .mobile-docs-nav .nav-home { display: none; }
  main { padding: 2rem 1rem 4rem; }
  .article-header, .index-header { padding-bottom: 1.5rem; }
  .article-section { padding: 1.5rem 0; }
  .search { margin-top: 2rem; }
  .section-rule { align-items: flex-start; }
  .index-list li a { gap: .5rem; }
  .site-footer, .site-footer div { flex-direction: column; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { scroll-behavior: auto !important; transition-duration: .01ms !important; }
}
`;

export function renderDocsBundle(
  inputPages: readonly ParsedDocsPage[],
  registry: PublicRegistry,
  changelog: DocsChangelog = {
    title: "Studio Docs changelog",
    entries: [{ date: "2026-07-28", items: ["Expanded the Studio Docs pilot."] }],
  },
): DocsBundle {
  const pages = orderedPages(inputPages);
  const search = [
    ...searchRecords(pages),
    {
      id: "changelog",
      title: changelog.title,
      summary: "Dated user-facing Studio Docs changes.",
      url: DOCS_CHANGELOG_ROUTE,
      terms: `changelog updates releases ${changelog.entries.flatMap(({ items }) => items).join(" ")}`,
    },
  ];
  const normalizedRegistry: PublicRegistry = {
    ...registry,
    capabilities: REQUIRED_CAPABILITY_IDS.map((id) => {
      const capability = registry.capabilities.find((candidate) => candidate.id === id);
      if (!capability) throw new DocsRenderError("RENDER_CORPUS_INVALID");
      return capability;
    }),
  };
  const llms = llmsText(pages);
  const searchJson = `${JSON.stringify(search, null, 2)}\n`;
  const bundle: DocsBundle = new Map();
  bundle.set("docs/index.html", indexHtml(pages, search));
  for (const page of pages) {
    bundle.set(`docs/capabilities/${page.capabilityId}.html`, articleHtml(page, pages, search));
  }
  bundle.set("docs/changelog.html", changelogHtml(changelog, pages, search));
  for (const page of pages) {
    bundle.set(`docs/raw/capabilities/${page.capabilityId}.md`, rawMarkdown(page));
  }
  bundle.set("docs/raw/changelog.md", rawChangelog(changelog));
  bundle.set("docs/search-index.json", searchJson);
  bundle.set("docs/capabilities.json", serializePublicRegistry(normalizedRegistry));
  bundle.set("docs/site.css", `${DOCS_SITE_CSS.trim()}\n`);
  bundle.set("llms.txt", llms);
  bundle.set("studio/docs/llms.txt", llms);
  if (
    bundle.size !== DOCS_BUNDLE_PATHS.length ||
    DOCS_BUNDLE_PATHS.some((path) => !bundle.has(path)) ||
    [...bundle.keys()].some((path, index) => path !== DOCS_BUNDLE_PATHS[index])
  ) {
    throw new DocsRenderError("RENDER_CORPUS_INVALID");
  }
  return bundle;
}
