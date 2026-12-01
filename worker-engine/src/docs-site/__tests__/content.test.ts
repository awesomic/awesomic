import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CanonicalCatalog } from "../../docs-catalog/catalog";
import { parseCatalogText, REQUIRED_CAPABILITY_IDS } from "../../docs-catalog/catalog";
import { type DocsTemplateKind, docsPilotCapability } from "../../docs-catalog/pilot";
import { buildPublicRegistry, type PublicCapability, type PublicRegistry } from "../../docs-catalog/registry";
import { instanceDefaults } from "../../shared/instance-defaults";
import {
  DOCS_PAGE_BODY_MAX_BYTES,
  DOCS_PAGE_FRONTMATTER_MAX_BYTES,
  DOCS_PAGE_SOURCE_MAX_BYTES,
  type DocsContentErrorCode,
  DocsContentValidationError,
  type DocsPageSource,
  parseDocsContentSources,
} from "../content";

const SECTION_HEADINGS_BY_KIND: Record<DocsTemplateKind, readonly string[]> = {
  concept: ["Outcome", "Conceptual flow", "Expected result", "Recovery", "Caveats", "Last verified"],
  "getting-started": ["Outcome", "Steps", "Expected result", "Recovery", "Caveats", "Last verified"],
  "how-to": ["Outcome", "Steps", "Expected result", "Recovery", "Caveats", "Last verified"],
  "prompt-pattern": ["Outcome", "Pattern", "Example", "Recovery", "Caveats", "Last verified"],
  troubleshooting: ["Outcome", "Symptoms", "Safe checks", "Resolution", "Escalation", "Last verified"],
  reference: ["Outcome", "Reference", "Expected result", "Recovery", "Caveats", "Last verified"],
};

function templateKind(id: (typeof REQUIRED_CAPABILITY_IDS)[number]): DocsTemplateKind {
  const contract = docsPilotCapability(id);
  if (!contract) throw new Error("missing pilot contract");
  return contract.templateKind;
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required fixture value is missing");
  return value;
}

function publicCapability(id: (typeof REQUIRED_CAPABILITY_IDS)[number]): PublicCapability {
  return {
    id,
    title: `Title for ${id}`,
    summary: `Public summary for ${id}`,
    productStatus: "shipped",
    availability: { kind: "all" },
    publicationState: "reserved",
    publicUrl: `/docs/capabilities/${id}`,
    audiences: ["developers"],
    tags: ["docs"],
    prerequisites: [`Public prerequisite for ${id}.`],
    userFlow: [`Public flow for ${id}.`],
    states: [{ name: "ready", description: `Public ready state for ${id}.` }],
    relationships: id === "what-is-studio" ? [{ type: "related", capabilityId: "first-generation" }] : [],
    evidenceStatus: "repo_verified",
  };
}

function publicRegistry(): PublicRegistry {
  return {
    schemaVersion: 1,
    publicationState: "provisional",
    registryVersion: "sha256:test",
    capabilities: REQUIRED_CAPABILITY_IDS.map(publicCapability),
  };
}

function validBody(id: (typeof REQUIRED_CAPABILITY_IDS)[number]): string {
  return SECTION_HEADINGS_BY_KIND[templateKind(id)]
    .flatMap((heading) => [
      `## ${heading}`,
      "",
      heading === "Last verified"
        ? "2026-07-27"
        : heading === "Steps"
          ? "1. Start from the state described in Studio.\n2. Follow the current product labels and review the resulting state."
          : heading === "Caveats"
            ? "The available output depends on the request and the requirements that have settled."
            : `Use ${id} to understand the documented ${heading.toLowerCase()} safely.`,
      "",
    ])
    .join("\n")
    .trimEnd();
}

function validSource(id: (typeof REQUIRED_CAPABILITY_IDS)[number]): DocsPageSource {
  return {
    path: `docs-content/pages/capabilities/${id}.md`,
    source: ["---", `capability_id: ${id}`, `template_kind: ${templateKind(id)}`, "---", validBody(id), ""].join("\n"),
  };
}

function validSources(): DocsPageSource[] {
  return REQUIRED_CAPABILITY_IDS.map(validSource);
}

function expectCode(run: () => unknown, code: DocsContentErrorCode): void {
  try {
    run();
    throw new Error(`expected ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(DocsContentValidationError);
    expect((error as DocsContentValidationError).code).toBe(code);
  }
}

describe("strict page frontmatter and corpus parsing", () => {
  test("joins the exact pilot pages to public registry metadata", () => {
    const pages = parseDocsContentSources(validSources().reverse(), publicRegistry());

    expect(pages.map(({ capabilityId }) => capabilityId)).toEqual([...REQUIRED_CAPABILITY_IDS].sort());
    const overview = required(pages.find(({ capabilityId }) => capabilityId === "what-is-studio"));
    expect(overview.templateKind).toBe("concept");
    expect(overview.title).toBe("Title for what-is-studio");
    expect(overview.summary).toBe("Public summary for what-is-studio");
    expect(overview.productStatus).toBe("shipped");
    expect(overview.publicationState).toBe("reserved");
    expect(overview.canonicalUrl).toBe("/docs/capabilities/what-is-studio");
    expect(overview.rawMarkdownUrl).toBe("/docs/raw/capabilities/what-is-studio.md");
    expect(overview.prerequisites).toEqual(["Public prerequisite for what-is-studio."]);
    expect(overview.states).toEqual([{ name: "ready", description: "Public ready state for what-is-studio." }]);
    expect(overview.relationships).toEqual([{ type: "related", capabilityId: "first-generation" }]);
    expect(overview.lastVerified).toBe("2026-07-27");
  });

  test.each([
    [
      "multiple documents",
      "---\ncapability_id: what-is-studio\ntemplate_kind: concept\n---\n---\nsecond: document\n---\n",
    ],
    [
      "duplicate keys",
      "---\ncapability_id: what-is-studio\ncapability_id: first-generation\ntemplate_kind: concept\n---\n",
    ],
    ["unknown keys", "---\ncapability_id: what-is-studio\ntemplate_kind: concept\nowner: internal\n---\n"],
    ["aliases", "---\ncapability_id: &id what-is-studio\ntemplate_kind: *id\n---\n"],
    ["tags", "---\ncapability_id: !unsafe what-is-studio\ntemplate_kind: concept\n---\n"],
    ["merge keys", "---\nbase: &base\n  capability_id: what-is-studio\n<<: *base\ntemplate_kind: concept\n---\n"],
    [
      "pollution keys",
      "---\ncapability_id: what-is-studio\ntemplate_kind: concept\nconstructor:\n  prototype: true\n---\n",
    ],
  ])("rejects %s", (_label, prefix) => {
    const sources = validSources();
    sources[0] = {
      ...required(sources[0]),
      source: `${prefix}${validBody("what-is-studio")}\n`,
    };
    expectCode(() => parseDocsContentSources(sources, publicRegistry()), "FRONTMATTER_INVALID");
  });

  test("rejects unknown IDs, template kinds, and path-ID mismatches", () => {
    const unknownId = validSources();
    unknownId[0] = {
      path: "docs-content/pages/capabilities/unknown-page.md",
      source: validSource("what-is-studio").source.replace("what-is-studio", "unknown-page"),
    };
    expectCode(() => parseDocsContentSources(unknownId, publicRegistry()), "CAPABILITY_ID_UNKNOWN");

    const unknownTemplate = validSources();
    unknownTemplate[0] = {
      ...required(unknownTemplate[0]),
      source: required(unknownTemplate[0]).source.replace("template_kind: concept", "template_kind: tutorial"),
    };
    expectCode(() => parseDocsContentSources(unknownTemplate, publicRegistry()), "FRONTMATTER_INVALID");

    const pathMismatch = validSources();
    pathMismatch[0] = {
      ...required(pathMismatch[0]),
      path: "docs-content/pages/capabilities/first-generation.md",
    };
    expectCode(() => parseDocsContentSources(pathMismatch, publicRegistry()), "PAGE_PATH_MISMATCH");
  });

  test("never echoes an absolute source path in a boundary error", () => {
    const sources = validSources();
    sources[0] = {
      ...required(sources[0]),
      path: "/Users/private/repository/what-is-studio.md",
    };
    try {
      parseDocsContentSources(sources, publicRegistry());
      throw new Error("expected absolute input path to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(DocsContentValidationError);
      expect(String(error)).not.toContain("/Users/private");
      expect((error as DocsContentValidationError).sourcePath).toBeUndefined();
    }
  });

  test("rejects duplicate, missing, extra, or non-reserved page records", () => {
    expectCode(
      () => parseDocsContentSources([...validSources(), validSource("what-is-studio")], publicRegistry()),
      "PAGE_CORPUS_COUNT",
    );
    expectCode(() => parseDocsContentSources(validSources().slice(1), publicRegistry()), "PAGE_CORPUS_COUNT");

    const duplicate = validSources();
    duplicate[1] = validSource("what-is-studio");
    expectCode(() => parseDocsContentSources(duplicate, publicRegistry()), "CAPABILITY_ID_DUPLICATE");

    const registry = publicRegistry();
    required(registry.capabilities[0]).publicationState = "live";
    expectCode(() => parseDocsContentSources(validSources(), registry), "PUBLICATION_STATE_NOT_RESERVED");
  });
});

describe("bounded body grammar and disclosure policy", () => {
  test("pins the named UTF-8 byte limits", () => {
    expect(DOCS_PAGE_FRONTMATTER_MAX_BYTES).toBe(4 * 1024);
    expect(DOCS_PAGE_BODY_MAX_BYTES).toBe(128 * 1024);
    expect(DOCS_PAGE_SOURCE_MAX_BYTES).toBe(132 * 1024);
  });

  test("rejects over-limit frontmatter, body, and source without echoing source bytes", () => {
    const frontmatter = validSources();
    frontmatter[0] = {
      ...required(frontmatter[0]),
      source: `---\n#${"x".repeat(DOCS_PAGE_FRONTMATTER_MAX_BYTES)}\n---\n${validBody("what-is-studio")}\n`,
    };
    expectCode(() => parseDocsContentSources(frontmatter, publicRegistry()), "FRONTMATTER_TOO_LARGE");

    const body = validSources();
    body[0] = {
      ...required(body[0]),
      source: `${validSource("what-is-studio").source}${"x".repeat(DOCS_PAGE_BODY_MAX_BYTES)}`,
    };
    expectCode(() => parseDocsContentSources(body, publicRegistry()), "BODY_TOO_LARGE");

    const source = validSources();
    source[0] = {
      ...required(source[0]),
      source: `---\ncapability_id: what-is-studio\ntemplate_kind: concept\n---\n${"x".repeat(
        DOCS_PAGE_SOURCE_MAX_BYTES,
      )}`,
    };
    expectCode(() => parseDocsContentSources(source, publicRegistry()), "SOURCE_TOO_LARGE");
  });

  test("whole-line edition markers are dropped; the lines between them still render", () => {
    const sources = validSources();
    const caveat = "The available output depends on the request and the requirements that have settled.";
    // Built from parts: the export rejects any file holding a malformed marker line.
    const marker = `oss:${"strip"}`;
    sources[0] = {
      ...required(sources[0]),
      source: required(sources[0]).source.replace(
        caveat,
        `${caveat}\n<!-- ${marker}-begin ee-billing -->\nTeam budgets live in Settings.\n<!-- ${marker}-end -->`,
      ),
    };
    const page = parseDocsContentSources(sources, publicRegistry()).find((p) => p.capabilityId === "what-is-studio");
    const caveats = page?.sections.find(({ heading }) => heading === "Caveats")?.markdown ?? "";
    expect(caveats).toBe(`${caveat}\nTeam budgets live in Settings.`);
    for (const unsafe of [`<!-- ${marker}-begin -->`, `text <!-- ${marker}-end -->`, `<!-- ${marker}-begin EE -->`]) {
      const bad = validSources();
      bad[0] = { ...required(bad[0]), source: required(bad[0]).source.replace(caveat, `${caveat}\n${unsafe}`) };
      expectCode(() => parseDocsContentSources(bad, publicRegistry()), "BODY_UNSUPPORTED");
    }
  });

  test.each([
    ["raw HTML", "<script>alert(1)</script>"],
    ["HTML comment", "<!-- hidden -->"],
    ["processing instruction", '<?xml-stylesheet href="https://example.com/x.css"?>'],
    ["server raw block", "<% render private_content %>"],
    ["image", "![tracking](https://example.com/pixel.png)"],
    ["embed", "[clip](https://example.com/video.mp4)"],
    ["form", '<form action="https://example.com"></form>'],
    ["SVG", "<svg><path /></svg>"],
    ["media", '<video src="https://example.com/video.mp4"></video>'],
    ["fenced code", "```html\n<p>active</p>\n```"],
    ["table", "| hidden | truth |\n| --- | --- |"],
    ["blockquote", "> unsupported"],
    ["replacement character", "\uFFFD"],
    ["bidi control", "\u202Ehidden"],
  ])("rejects unsupported %s", (_label, unsafe) => {
    const sources = validSources();
    sources[0] = {
      ...required(sources[0]),
      source: required(sources[0]).source.replace(
        "The available output depends on the request and the requirements that have settled.",
        unsafe,
      ),
    };
    expectCode(() => parseDocsContentSources(sources, publicRegistry()), "BODY_UNSUPPORTED");
  });

  test.each([
    "TODO(verify)",
    "Claude",
    "Codex",
    "OpenAI",
    "Anthropic",
    "Gemini",
    "OpenRouter",
    "Cursor",
    "Vercel Sandbox",
    "MCP tool",
    "customer@example.com",
    "agent_session",
    "workspace-sync",
    "site-auto-publish",
    "DATABASE_URL",
    "/Users/private/repository",
    ...instanceDefaults.appOriginHosts,
    "finishes in 30 seconds",
    "costs $3",
    "guarantees pixel-perfect quality",
  ])("rejects unresolved, private, runtime, or guarantee disclosure: %s", (forbidden) => {
    const sources = validSources();
    sources[0] = {
      ...required(sources[0]),
      source: required(sources[0]).source.replace(
        "The available output depends on the request and the requirements that have settled.",
        forbidden,
      ),
    };
    expectCode(() => parseDocsContentSources(sources, publicRegistry()), "BODY_DISCLOSURE_FORBIDDEN");
  });

  test.each([
    "[unsafe](javascript:alert(1))",
    "[unsafe](data:text/html,hello)",
    "[unsafe](//example.com/path)",
    "[unsafe](/admin)",
    "[unsafe](/docs/capabilities/unknown)",
    "[unsafe](/docs/capabilities/what-is-studio?source=x)",
    "[unsafe](/docs/capabilities/what-is-studio#fragment)",
    "[unsafe](https://user:pass@example.com/path)",
    "[unsafe](https://example.com/a/../b)",
    "[unsafe](https://example.com/%2e%2e/secret)",
    "[unsafe](https://example.com/path%2fsecret)",
    "[unsafe](https://example.com/path\\\\secret)",
    "[unsafe](HTTPS://example.com/path)",
  ])("rejects unsafe link %s", (unsafeLink) => {
    const sources = validSources();
    sources[0] = {
      ...required(sources[0]),
      source: required(sources[0]).source.replace(
        "The available output depends on the request and the requirements that have settled.",
        unsafeLink,
      ),
    };
    expectCode(() => parseDocsContentSources(sources, publicRegistry()), "LINK_UNSAFE");
  });

  test("accepts exact generated internal routes and canonical HTTPS links", () => {
    const sources = validSources();
    sources[0] = {
      ...required(sources[0]),
      source: required(sources[0]).source.replace(
        "The available output depends on the request and the requirements that have settled.",
        "Continue with [first generation](/docs/capabilities/first-generation) or read [support](https://help.example.com/docs).",
      ),
    };
    expect(parseDocsContentSources(sources, publicRegistry())).toHaveLength(REQUIRED_CAPABILITY_IDS.length);
  });

  test("rejects links to public registry records outside the generated pilot corpus", () => {
    const registry = publicRegistry();
    registry.capabilities.push({
      ...publicCapability("what-is-studio"),
      id: "future-page",
      title: "Future page",
      publicUrl: "/docs/capabilities/future-page",
    });
    const sources = validSources();
    sources[0] = {
      ...required(sources[0]),
      source: required(sources[0]).source.replace(
        "The available output depends on the request and the requirements that have settled.",
        "Continue with [future page](/docs/capabilities/future-page).",
      ),
    };
    expectCode(() => parseDocsContentSources(sources, registry), "LINK_UNSAFE");
  });

  test("requires complete, ordered template sections with one ISO last-verified date", () => {
    const missing = validSources();
    missing[0] = {
      ...required(missing[0]),
      source: required(missing[0]).source.replace("## Recovery\n\n", ""),
    };
    expectCode(() => parseDocsContentSources(missing, publicRegistry()), "BODY_SECTION_INVALID");

    const duplicate = validSources();
    duplicate[0] = {
      ...required(duplicate[0]),
      source: required(duplicate[0]).source.replace("## Caveats", "## Expected result\n\nRepeated.\n\n## Caveats"),
    };
    expectCode(() => parseDocsContentSources(duplicate, publicRegistry()), "BODY_SECTION_INVALID");

    const staleShape = validSources();
    staleShape[0] = {
      ...required(staleShape[0]),
      source: required(staleShape[0]).source.replace("2026-07-27", "July 27, 2026"),
    };
    expectCode(() => parseDocsContentSources(staleShape, publicRegistry()), "LAST_VERIFIED_INVALID");
  });
});

describe("public-only join", () => {
  function canonicalCatalog(privateSuffix: string): CanonicalCatalog {
    return {
      schemaVersion: 1,
      capabilities: REQUIRED_CAPABILITY_IDS.map((id) => ({
        id,
        title: `Title for ${id}`,
        summary: `Public summary for ${id}`,
        productStatus: "shipped",
        visibility: "public",
        availability: { kind: "all" },
        publicationState: "reserved",
        publicUrl: `/docs/capabilities/${id}`,
        audiences: ["developers"],
        tags: ["docs"],
        prerequisites: [`Public prerequisite for ${id}.`],
        userFlow: [`Public flow for ${id}.`],
        states: [{ name: "ready", description: `Public ready state for ${id}.` }],
        relationships: id === "what-is-studio" ? [{ type: "related", capabilityId: "first-generation" }] : [],
        owner: { team: "private-team", accountable: `private-owner-${privateSuffix}` },
        evidence: {
          verification: "repo_verified",
          verifiedAt: "2026-10-24T00:00:00.000Z",
          items: [{ kind: "source", path: "AGENTS.md", note: `private-evidence-${privateSuffix}` }],
        },
        runtime: {
          references: [`private-runtime-${privateSuffix}`],
          operationalNotes: [`private-operation-${privateSuffix}`],
        },
      })),
    };
  }

  test("private-only catalog mutations are byte-inert to parsed public output", () => {
    const first = parseDocsContentSources(validSources(), buildPublicRegistry(canonicalCatalog("first")));
    const second = parseDocsContentSources(validSources(), buildPublicRegistry(canonicalCatalog("second")));
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(JSON.stringify(first)).not.toMatch(/private-(owner|evidence|runtime|operation)/);
  });
});

describe("Phase 1A authored corpus", () => {
  test("parses the exact pilot current-product pages against the canonical public projection", async () => {
    const repoRoot = join(process.cwd(), "..");
    const catalog = await parseCatalogText(
      await readFile(join(repoRoot, "docs-content/capability-catalog.yaml"), "utf8"),
      { repoRoot, now: new Date("2026-11-25T00:00:00.000Z") },
    );
    const registry = buildPublicRegistry(catalog);
    const sources = await Promise.all(
      REQUIRED_CAPABILITY_IDS.map(async (id) => {
        const path = `docs-content/pages/capabilities/${id}.md`;
        return { path, source: await readFile(join(repoRoot, path), "utf8") };
      }),
    );
    const pages = parseDocsContentSources(sources, registry);
    const byId = new Map(pages.map((page) => [page.capabilityId, page]));

    expect(pages.map(({ capabilityId }) => capabilityId)).toEqual([...REQUIRED_CAPABILITY_IDS].sort());
    for (const page of pages) {
      const publicRecord = required(registry.capabilities.find(({ id }) => id === page.capabilityId));
      expect(page.templateKind).toBe(templateKind(page.capabilityId));
      expect(page.title).toBe(publicRecord.title);
      expect(page.summary).toBe(publicRecord.summary);
      expect(page.prerequisites).toEqual(publicRecord.prerequisites);
      expect(page.states).toEqual(publicRecord.states);
      expect(page.relationships).toEqual(publicRecord.relationships);
      expect(page.publicationState).toBe("reserved");
      const catalogRecord = required(catalog.capabilities.find(({ id }) => id === page.capabilityId));
      expect(page.lastVerified).toBe(catalogRecord.evidence.verifiedAt.slice(0, 10));
      expect(page.sections.map(({ heading }) => heading)).not.toContain("Prerequisites");
      expect(page.sections.map(({ heading }) => heading)).not.toContain("Related pages");
      expect(JSON.stringify(page)).not.toContain("TODO(verify)");
    }

    const firstGeneration = JSON.stringify(required(byId.get("first-generation")));
    expect(firstGeneration).toMatch(/prompt link.*does not start the task/s);
    expect(firstGeneration).toMatch(/Only.*Send.*starts the task/s);
    expect(firstGeneration).toMatch(/prompt box/i);
    expect(firstGeneration).not.toMatch(/reconnecting|agent error|settled chat|transcript/i);
    expect(firstGeneration).not.toMatch(/active subscription/i);
    expect(firstGeneration).toMatch(/Send.*unavailable.*prompt.*project.*input/is);

    const landingPage = JSON.stringify(required(byId.get("create-landing-page")));
    expect(landingPage).toMatch(/suggestion does not submit/i);
    expect(landingPage).toMatch(/neither submits the request nor promises HTML or publication/i);
    expect(landingPage).toMatch(/prompt box/i);
    expect(landingPage).toContain("[first generation](/docs/capabilities/first-generation)");
    expect(landingPage).toMatch(/sign in.*editable project.*non-empty.*inputs/is);

    const overview = JSON.stringify(required(byId.get("what-is-studio")));
    expect(overview).toMatch(/prompt box/i);
    expect(overview).not.toMatch(/\bcomposer\b/i);
    expect(overview).toMatch(/project selector.*Loading/is);
    expect(overview).toMatch(/error message.*next step/is);

    const publishingPage = required(byId.get("publish-sites"));
    const publishing = publishingPage.sections.map(({ markdown }) => markdown).join("\n");
    expect(publishing).toMatch(/local HTML preview is not a live site/i);
    expect(publishing).toMatch(/reserved link.*publish/s);
    expect(publishing).toMatch(/automatic publishing, manual\s+publish or republish/s);
    expect(publishing).toMatch(/Settings.*Publishing.*Live link/is);
    expect(publishing).toMatch(/index\.html.*top\s+level/is);
    expect(publishing).toMatch(/Studio-provided managed free site/is);
    expect(publishing).toMatch(/Ready to share.*reserved.*unpublished/is);
    expect(publishing).toMatch(/Path.*page URL.*\/verify-full/is);

    const firstGenerationRecord = required(registry.capabilities.find(({ id }) => id === "first-generation"));
    expect(firstGenerationRecord.prerequisites.join(" ")).not.toMatch(/active subscription/i);
    expect(required(firstGenerationRecord.states.find(({ name }) => name === "blocked")).description).toMatch(
      /brief.*project.*input.*Send/i,
    );
    expect(required(firstGenerationRecord.states.find(({ name }) => name === "blocked")).description).not.toMatch(
      /subscription/i,
    );
    expect(firstGeneration).toMatch(/opens the\\n\s+task chat/i);
    expect(firstGeneration).not.toMatch(/task workspace/i);
  });

  test("keeps joined landing and publishing wording explicit for first-day readers", async () => {
    const repoRoot = join(process.cwd(), "..");
    const catalog = await parseCatalogText(
      await readFile(join(repoRoot, "docs-content/capability-catalog.yaml"), "utf8"),
      { repoRoot, now: new Date("2026-11-25T00:00:00.000Z") },
    );
    const registry = buildPublicRegistry(catalog);
    const landingPageRecord = required(registry.capabilities.find(({ id }) => id === "create-landing-page"));
    expect(
      landingPageRecord.states.filter(({ name }) => name === "blocked").map(({ description }) => description),
    ).toEqual([
      "Before Send, an empty prompt, missing editable project, busy submission, or unfinished input keeps Send unavailable.",
    ]);
    expect(required(landingPageRecord.states.find(({ name }) => name === "error")).description).toBe(
      "After Send, Studio shows task-start and task-chat errors. Temporary connection notices are separate and do not mean the task failed.",
    );

    const publishingRecord = required(registry.capabilities.find(({ id }) => id === "publish-sites"));
    expect(publishingRecord.summary).toBe(
      "Studio may publish a generated main-page HTML file, such as index.html or another HTML file at the top level of project files, to the Studio-provided managed free site after the file is saved to the project. You can also publish a complete framework output folder such as `out`, `dist`, or `build`, or publish and republish selected HTML from an HTML preview or project Settings.",
    );
    expect(publishingRecord.prerequisites[1]).toBe(
      "Have a generated main-page HTML file, such as index.html or another HTML file at the top level of project files, saved to the project for automatic publishing to the Studio-provided managed free site, or select an HTML file manually.",
    );
    expect(publishingRecord.userFlow[0]).toBe(
      "After a generated main-page HTML file is saved to the project, open Settings, choose Publishing, and read the Live link state to see whether Studio published it to the Studio-provided managed free site.",
    );
    expect(required(publishingRecord.states.find(({ name }) => name === "error")).description).toBe(
      "If Studio cannot load the website list, use Retry. For file, page, or publishing failures, follow the error message shown by Studio.",
    );
    expect(JSON.stringify(publishingRecord)).not.toMatch(
      /eligible generated top-level HTML|successful workspace sync|when applicable|toasts/i,
    );
  });
});
