import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { HtmlValidate } from "html-validate";
import { parseHTML } from "linkedom";
import { parseCatalogText, REQUIRED_CAPABILITY_IDS } from "../../docs-catalog/catalog";
import { docsPilotCapability } from "../../docs-catalog/pilot";
import { buildPublicRegistry, type PublicCapability, type PublicRegistry } from "../../docs-catalog/registry";
import { instanceDefaults } from "../../shared/instance-defaults";
import { type DocsPageSource, type ParsedDocsPage, parseDocsContentSources } from "../content";
import {
  DOCS_BUNDLE_PATHS,
  DOCS_SEARCH_MAX_CORPUS_BYTES,
  DOCS_SEARCH_MAX_QUERY_BYTES,
  DOCS_SEARCH_MAX_RESULTS,
  DOCS_SITE_CSS,
  renderDocsBundle,
} from "../render";

function capability(id: (typeof REQUIRED_CAPABILITY_IDS)[number]): PublicCapability {
  return {
    id,
    title: `Title for ${id}`,
    summary: `Summary for ${id}.`,
    productStatus: "shipped",
    availability: { kind: "all" },
    publicationState: "reserved",
    publicUrl: `/docs/capabilities/${id}`,
    audiences: ["developers", "marketing-managers"],
    tags: ["docs"],
    prerequisites: [`Prerequisite for ${id}.`],
    userFlow: [`Complete the primary ${id} task.`],
    states: [{ name: "ready", description: `${id} is ready.` }],
    relationships: id === "what-is-studio" ? [{ type: "related", capabilityId: "first-generation" }] : [],
    evidenceStatus: "repo_verified",
  };
}

function registry(): PublicRegistry {
  return {
    schemaVersion: 1,
    publicationState: "provisional",
    registryVersion: "sha256:test",
    capabilities: REQUIRED_CAPABILITY_IDS.map(capability),
  };
}

function page(id: (typeof REQUIRED_CAPABILITY_IDS)[number]): ParsedDocsPage {
  const record = capability(id);
  const contract = docsPilotCapability(id);
  if (!contract) throw new Error("missing pilot contract");
  return {
    capabilityId: id,
    templateKind: contract.templateKind,
    title: record.title,
    summary: record.summary,
    productStatus: record.productStatus,
    publicationState: "reserved",
    canonicalUrl: record.publicUrl,
    rawMarkdownUrl: `/docs/raw/capabilities/${id}.md`,
    prerequisites: record.prerequisites,
    userFlow: record.userFlow,
    states: record.states,
    relationships: record.relationships,
    sections: [
      { heading: "Outcome", markdown: `Reach the **${id}** outcome safely.` },
      {
        heading: id === "what-is-studio" ? "Conceptual flow" : "Steps",
        markdown: `1. Open Studio.\n2. Read [first generation](/docs/capabilities/first-generation).`,
      },
      { heading: "Expected result", markdown: "The documented state appears." },
      { heading: "Recovery", markdown: "Review the visible state and try the named next step." },
      { heading: "Caveats", markdown: "Outputs depend on the request." },
      { heading: "Last verified", markdown: "2026-07-27" },
    ],
    lastVerified: "2026-07-27",
  };
}

function pages(): ParsedDocsPage[] {
  return REQUIRED_CAPABILITY_IDS.map(page);
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required fixture value is missing");
  return value;
}

async function realCorpusBundle() {
  const repoRoot = join(import.meta.dir, "../../../..");
  const catalog = await parseCatalogText(
    await readFile(join(repoRoot, "docs-content/capability-catalog.yaml"), "utf8"),
    { repoRoot, now: new Date() },
  );
  const publicRegistry = buildPublicRegistry(catalog);
  const sources: DocsPageSource[] = await Promise.all(
    REQUIRED_CAPABILITY_IDS.map(async (id) => ({
      path: `docs-content/pages/capabilities/${id}.md`,
      source: await readFile(join(repoRoot, `docs-content/pages/capabilities/${id}.md`), "utf8"),
    })),
  );
  return renderDocsBundle(parseDocsContentSources(sources, publicRegistry), publicRegistry);
}

describe("docs render contracts", () => {
  test("pins the exact bundle and search limits", () => {
    expect(DOCS_BUNDLE_PATHS).toEqual([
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
    ]);
    expect(DOCS_SEARCH_MAX_CORPUS_BYTES).toBe(256 * 1024);
    expect(DOCS_SEARCH_MAX_QUERY_BYTES).toBe(256);
    expect(DOCS_SEARCH_MAX_RESULTS).toBe(4);
  });

  test("renders deterministic accessible landmarks, navigation, and related links", () => {
    const bundle = renderDocsBundle(pages().reverse(), registry());
    expect([...bundle.keys()]).toEqual([...DOCS_BUNDLE_PATHS]);
    const html = bundle.get("docs/capabilities/what-is-studio.html");
    expect(html).toBeDefined();
    const { document } = parseHTML(html ?? "");
    // The Studio link opens this instance's app host, or stays on the docs origin when none is set.
    const appHost = instanceDefaults.appOriginHosts[0];
    const studioHref = `${appHost ? `https://${appHost}` : ""}/new?ref=docs&topic=what-is-studio`;

    expect(document.documentElement.lang).toBe("en");
    expect(document.querySelector("body > a.skip-link")?.getAttribute("href")).toBe("#main-content");
    expect(document.querySelectorAll("header, nav, main, footer").length).toBeGreaterThanOrEqual(4);
    expect(document.querySelectorAll("h1")).toHaveLength(1);
    expect(document.querySelectorAll("h2").length).toBeGreaterThan(0);
    expect(document.querySelector('link[rel="canonical"]')?.getAttribute("href")).toBe(
      "/docs/capabilities/what-is-studio",
    );
    expect(document.querySelector('nav a[aria-current="page"]')?.getAttribute("href")).toBe(
      "/docs/capabilities/what-is-studio",
    );
    expect(document.querySelector("details > summary")?.textContent).toContain("Browse docs");
    expect(document.querySelector('label[for="docs-search"]')).not.toBeNull();
    expect(document.querySelector('[role="status"][aria-live="polite"]')).not.toBeNull();
    expect(document.querySelector('a[href="/docs/capabilities/first-generation"]')).not.toBeNull();
    expect(document.querySelector('a[href="/docs/raw/capabilities/what-is-studio.md"]')).not.toBeNull();
    expect(document.querySelector(`a.studio-link[href="${studioHref}"]`)).not.toBeNull();
    expect(document.querySelector(`footer a[href="${studioHref}"]`)).not.toBeNull();
    expect(html).not.toContain("<img");
    expect(html).not.toContain("http://");
  });

  test("passes the recommended HTML validator rules for every generated document", async () => {
    const validator = new HtmlValidate({ extends: ["html-validate:recommended"] });
    const bundle = renderDocsBundle(pages(), registry());
    for (const [path, html] of bundle) {
      if (!path.endsWith(".html")) continue;
      const report = await validator.validateString(html, path);
      expect(report.results.flatMap(({ messages }) => messages.map(({ ruleId }) => ruleId))).toEqual([]);
    }
  }, 30_000);

  test("renders the real publishing procedure as ten list items with wrapped emphasis intact", async () => {
    const html = (await realCorpusBundle()).get("docs/capabilities/publish-sites.html") ?? "";
    const { document } = parseHTML(html);
    const steps = document.querySelector('section[aria-labelledby="steps"]');

    expect(steps?.querySelectorAll("ol > li")).toHaveLength(10);
    expect(steps?.textContent).not.toContain("**");
    expect(steps?.querySelectorAll("strong").length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain("**");
  });

  test("joins soft-wrapped list lines before inline parsing and rejects non-sequential numbering", () => {
    const wrapped = pages();
    const first = required(wrapped[0]);
    wrapped[0] = {
      ...first,
      sections: [
        required(first.sections[0]),
        {
          heading: "Conceptual flow",
          markdown: "1. A **strong phrase\nthat wraps** safely.\n2. Continue on the next item.",
        },
        ...first.sections.slice(2),
      ],
    };
    const wrappedHtml = renderDocsBundle(wrapped, registry()).get("docs/capabilities/what-is-studio.html") ?? "";
    const { document } = parseHTML(wrappedHtml);
    expect(document.querySelectorAll('section[aria-labelledby="conceptual-flow"] ol > li')).toHaveLength(2);
    expect(document.querySelector('section[aria-labelledby="conceptual-flow"] strong')?.textContent).toBe(
      "strong phrase that wraps",
    );
    expect(document.body.textContent).not.toContain("**");

    const malformed = pages();
    malformed[0] = {
      ...required(malformed[0]),
      sections: [
        required(required(malformed[0]).sections[0]),
        { heading: "Conceptual flow", markdown: "1. First.\n3. Skipped number." },
        ...required(malformed[0]).sections.slice(2),
      ],
    };
    expect(() => renderDocsBundle(malformed, registry())).toThrow("RENDER_MARKDOWN_INVALID");
  });

  test("escapes forged author markup and script-breakout data", () => {
    const forged = pages();
    const first = required(forged[0]);
    forged[0] = {
      ...first,
      title: `Title </script><script>alert("x")</script>`,
      summary: `<img src=x onerror=alert(1)>`,
      sections: [
        ...first.sections.slice(0, 1),
        {
          heading: "Conceptual flow",
          markdown: `Literal <svg onload=alert(1)> and </script>\u2028\u2029.`,
        },
        ...first.sections.slice(2),
      ],
    };
    const html = renderDocsBundle(forged, registry()).get("docs/capabilities/what-is-studio.html") ?? "";

    expect(html).not.toContain('<script>alert("x")</script>');
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;svg");
    const raw = renderDocsBundle(forged, registry()).get("docs/raw/capabilities/what-is-studio.md") ?? "";
    expect(raw).not.toContain("<svg");
    expect(raw).not.toContain("<img");
    expect(raw).toContain("&lt;svg");
    const corpus =
      html.match(/<script type="application\/json" id="docs-search-data">([\s\S]*?)<\/script>/u)?.[1] ?? "";
    expect(corpus).not.toContain("</script>");
    expect(corpus).not.toContain("\u2028");
    expect(corpus).not.toContain("\u2029");
  });

  test.each([
    "javascript:alert(1)",
    "data:text/html,owned",
    "https://example.com/docs",
  ])("rejects a forged canonical URL before it can enter search data: %s", (canonicalUrl) => {
    const forged = pages();
    forged[0] = { ...required(forged[0]), canonicalUrl };
    expect(() => renderDocsBundle(forged, registry())).toThrow("RENDER_CORPUS_INVALID");
  });

  test("embeds the pilot and changelog inert search corpus with a network-free textContent-only script", () => {
    const bundle = renderDocsBundle(pages(), registry());
    const html = bundle.get("docs/index.html") ?? "";
    const corpusText = html.match(/<script type="application\/json" id="docs-search-data">([\s\S]*?)<\/script>/u)?.[1];
    expect(corpusText).toBeDefined();
    const corpus = JSON.parse(corpusText ?? "[]") as Array<{ id: string; title: string; terms: string }>;

    expect(corpus.map(({ id }) => id)).toEqual([...REQUIRED_CAPABILITY_IDS, "changelog"]);
    expect(corpus.every(({ title, terms }) => title.length > 0 && terms.length > 0)).toBe(true);
    expect(Buffer.byteLength(corpusText ?? "", "utf8")).toBeLessThanOrEqual(DOCS_SEARCH_MAX_CORPUS_BYTES);
    expect(html).toContain(`const MAX_QUERY_BYTES=${DOCS_SEARCH_MAX_QUERY_BYTES}`);
    expect(html).toContain(`const MAX_RESULTS=${DOCS_SEARCH_MAX_RESULTS}`);
    expect(html).toContain(".textContent=");
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("fetch(");
    expect(html).not.toContain("localStorage");
    expect(html).not.toContain("sessionStorage");
    expect(html).not.toContain("serviceWorker");
    expect(html).toContain("Search by a goal or feature.");
    expect(html).toContain("Search is unavailable");
    expect(html).toContain("<noscript>");
  });

  test("keeps raw, registry, and llms outputs public-safe and byte aligned", () => {
    const bundle = renderDocsBundle(pages(), registry());
    const raw = bundle.get("docs/raw/capabilities/what-is-studio.md") ?? "";
    const publicJson = bundle.get("docs/capabilities.json") ?? "";
    const rootLlms = bundle.get("llms.txt");

    expect(raw).toContain("# Title for what-is-studio");
    expect(raw).toContain("## Outcome");
    expect(raw).not.toContain("capability_id:");
    expect(publicJson).toContain('"publication_state": "provisional"');
    expect(rootLlms).toBe(bundle.get("studio/docs/llms.txt"));
    expect(rootLlms).toContain("/docs/raw/capabilities/what-is-studio.md");
    for (const forbidden of ["owner", "operational_notes", "runtime", "evidence.items", "/Users/", "DATABASE_URL"]) {
      expect([...bundle.values()].join("\n")).not.toContain(forbidden);
    }
  });

  test("keeps Mira foreground text above WCAG AA contrast on its white background", () => {
    const foreground = DOCS_SITE_CSS.match(/--foreground:\s*(#[a-f0-9]{6})/iu)?.[1];
    expect(foreground).toBeDefined();
    const channel = (offset: number): number => {
      const value = Number.parseInt((foreground ?? "").slice(offset, offset + 2), 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
    expect(1.05 / (luminance + 0.05)).toBeGreaterThanOrEqual(4.5);
  });

  test("pins the static shell to the repo's compact neutral Mira contracts", () => {
    const index = renderDocsBundle(pages(), registry()).get("docs/index.html") ?? "";
    expect(DOCS_SITE_CSS).toContain("--radius: 0.625rem");
    expect(DOCS_SITE_CSS).toContain("--background: #ffffff");
    expect(DOCS_SITE_CSS).toContain("--foreground: #171717");
    expect(DOCS_SITE_CSS).toContain("--sidebar: #fafafa");
    expect(DOCS_SITE_CSS).toContain("grid-template-columns: 16rem minmax(0, 1fr)");
    expect(DOCS_SITE_CSS).toContain("max-width: 48rem");
    expect(DOCS_SITE_CSS).toContain("min-height: 2.25rem");
    expect(DOCS_SITE_CSS).not.toContain("body { margin: 0; min-width:");
    expect(DOCS_SITE_CSS).toContain(".mobile-docs-nav[open] summary span { transform: rotate(45deg); }");
    expect(DOCS_SITE_CSS).not.toContain("url(");
    expect(DOCS_SITE_CSS).not.toContain("linear-gradient");
    expect(DOCS_SITE_CSS).not.toContain("5.5rem");
    expect(DOCS_SITE_CSS).not.toContain("#a9361b");
    expect(index).not.toContain("index-number");
    expect(index).not.toContain("nav-index");
  });
});
