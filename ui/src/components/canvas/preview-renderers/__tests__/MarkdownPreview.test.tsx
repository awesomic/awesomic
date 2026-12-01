import { describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToString } from "react-dom/server";

const mockSanitize = mock((html: string, options: { FORBID_ATTR?: string[]; FORBID_TAGS?: string[] } = {}) => {
  let sanitized = html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, "")
    .replace(/<svg\b[^<]*(?:(?!<\/svg>)<[^<]*)*<\/svg>/gi, "")
    .replace(/<math\b[^<]*(?:(?!<\/math>)<[^<]*)*<\/math>/gi, "")
    .replace(/\s+on\w+="[^"]*"/gi, "")
    .replace(/href="javascript:[^"]*"/gi, "");
  for (const tag of options.FORBID_TAGS ?? []) {
    sanitized = sanitized
      .replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi"), "")
      .replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi"), "");
  }
  for (const attribute of options.FORBID_ATTR ?? []) {
    sanitized = sanitized.replace(new RegExp(`\\s+${attribute}(?:="[^"]*"|'[^']*'|=[^\\s>]+)?`, "gi"), "");
  }
  return sanitized;
});

mock.module("dompurify", () => ({ default: { sanitize: mockSanitize } }));

const { MarkdownDocument, renderSanitizedMarkdown } = await import("../MarkdownDocument");
const { markdownLoadErrorCopy, markdownSaveErrorCopy } = await import("../MarkdownPreview");

function testDocument(): Document {
  return parseHTML("<!doctype html><html><body></body></html>").document as unknown as Document;
}

describe("renderSanitizedMarkdown", () => {
  it("renders Markdown with the real heading/list/table/code structure", async () => {
    const html = await renderSanitizedMarkdown(
      "# Hello\n\n- One\n- Two\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```js\nconsole.log('hi')\n```",
      testDocument(),
    );
    expect(html).toContain("<h1");
    expect(html).toContain("<ul>");
    expect(html).toContain("<table>");
    expect(html).toContain("<code");
  });

  it("puts every table inside a keyboard-scrollable region so wide tables scroll sideways", async () => {
    const html = await renderSanitizedMarkdown("| A | B | C |\n|---|---|---|\n| 1 | 2 | 3 |", testDocument());
    const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    const scroll = document.querySelector("table")?.parentElement;
    expect(scroll?.className).toBe("markdown-table-scroll");
    expect(scroll?.getAttribute("tabindex")).toBe("0");
    expect(scroll?.getAttribute("role")).toBe("region");
    expect(scroll?.getAttribute("aria-label")).toBe("Table");
  });

  it("strips scripts, handlers, SVG, MathML, and unsafe schemes", async () => {
    const html = await renderSanitizedMarkdown(
      '<script>alert(1)</script><svg onload="steal()"><circle /></svg><math><mi>x</mi></math><div style="background:url(https://tracker.example/beacon)">styled</div><video poster="https://tracker.example/poster"></video>[bad](javascript:alert(1))',
      testDocument(),
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("<math");
    expect(html).not.toContain("tracker.example");
    expect(html).not.toContain("style=");
    expect(html).not.toContain("poster=");
    expect(html).not.toContain("onload");
    expect(html).not.toContain('href="javascript:');
  });

  it("replaces remote and local images before the detached HTML is mounted", async () => {
    const html = await renderSanitizedMarkdown(
      "![Remote beacon](https://tracker.example/pixel.png)\n\n![Local](images/hero.png)",
      testDocument(),
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("tracker.example");
    expect(html).toContain("Image omitted: Remote beacon");
    expect(html).toContain("Image omitted: Local");
  });

  it("shows only the images the resolver maps to a project file; web and raw HTML images become placeholders", async () => {
    const asked: string[] = [];
    const html = await renderSanitizedMarkdown(
      '![Hero](images/hero%20shot.png)\n\n![Remote beacon](https://tracker.example/pixel.png)\n\n<img src="https://tracker.example/raw.png" alt="Raw">',
      testDocument(),
      (reference) => {
        asked.push(reference);
        return reference === "images/hero%20shot.png" ? "/api/files/file-1/stream" : null;
      },
    );
    expect(asked).toEqual(["images/hero%20shot.png", "https://tracker.example/pixel.png"]);
    expect(html).toContain('src="/api/files/file-1/stream"');
    expect(html).toContain('alt="Hero"');
    expect(html).toContain('role="button"');
    expect(html).toContain('aria-label="Open Hero full screen"');
    expect(html).toContain('data-markdown-image-name="hero shot.png"');
    expect(html).not.toContain("tracker.example");
    expect(html).not.toContain("data-markdown-image-ref");
    expect(html).toContain("Image omitted: Remote beacon");
    expect(html).toContain("Image omitted: Raw");
  });

  it("plays a project video where the Markdown embeds it, instead of an image placeholder", async () => {
    const html = await renderSanitizedMarkdown("![Launch film](film/supernova.mp4)", testDocument(), (reference) =>
      reference === "film/supernova.mp4" ? "/api/files/film-1/stream" : null,
    );
    const video = /<video [^>]*>/.exec(html)?.[0] ?? "";
    for (const attribute of [
      'src="/api/files/film-1/stream"',
      "controls",
      "playsinline",
      'preload="metadata"',
      'aria-label="Launch film"',
    ]) {
      expect(video).toContain(attribute);
    }
    expect(html).not.toContain("Image omitted");
    expect(html).not.toContain("<img");
  });

  it("opens a project image or video named by an inline code path, and leaves every other code alone", async () => {
    const files: Record<string, string> = {
      "thread-media/01-anything-you-make.gif": "/api/files/gif-1/stream",
      "thread-media/02-cloud-computer.mp4": "/api/files/mp4-1/stream",
    };
    const html = await renderSanitizedMarkdown(
      "Clip `thread-media/01-anything-you-make.gif` and `thread-media/02-cloud-computer.mp4`, not `notes.md` or `missing.gif`.\n\n```\nthread-media/02-cloud-computer.mp4\n```",
      testDocument(),
      (reference) => files[reference] ?? null,
    );
    const [gif, mp4] = html.match(/<code [^>]*>/g) ?? [];
    expect(gif).toContain('data-markdown-media-url="/api/files/gif-1/stream"');
    expect(gif).toContain('data-markdown-media-kind="image"');
    expect(gif).toContain('role="button"');
    expect(mp4).toContain('data-markdown-media-url="/api/files/mp4-1/stream"');
    expect(mp4).toContain('data-markdown-media-kind="video"');
    expect(html).toContain('aria-label="Open 02-cloud-computer.mp4 full screen"');
    expect(html).toContain("<code>notes.md</code>");
    expect(html).toContain("<code>missing.gif</code>");
    // A code block is source, not a reference.
    expect(html).toContain("<pre><code>thread-media/02-cloud-computer.mp4\n</code></pre>");
  });

  it("takes an image's alt from its label's plain text", async () => {
    const html = await renderSanitizedMarkdown(
      "![The *new* hero](hero.png)",
      testDocument(),
      () => "/api/files/f/stream",
    );
    expect(html).toContain('alt="The new hero"');
  });

  it("hardens external links and makes relative navigation inert", async () => {
    const html = await renderSanitizedMarkdown(
      "[External](https://example.com)\n\n[Relative](other.md)",
      testDocument(),
    );
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noreferrer noopener"');
    expect(html).not.toContain('href="other.md"');
  });

  it("turns a link the resolver accepts into an in-app link to its project path, and the rest into plain text", async () => {
    const resolveLink = (reference: string) =>
      reference === "outside.md"
        ? null
        : { path: `crm/${reference.replace(/\/$/, "")}`, folder: reference.endsWith("/") };
    const html = await renderSanitizedMarkdown(
      "[Board](pipeline.md) [Leads](leads/) [Outside](outside.md)",
      testDocument(),
      undefined,
      resolveLink,
    );
    const { document } = parseHTML(`<div>${html}</div>`);
    const [board, leads, outside] = Array.from(document.querySelectorAll("a"));
    expect(outside).toBeUndefined();
    expect(html).toContain("<span>Outside</span>");
    expect(board?.getAttribute("data-markdown-link-path")).toBe("crm/pipeline.md");
    expect(board?.getAttribute("data-markdown-link-folder")).toBeNull();
    expect(board?.getAttribute("role")).toBe("link");
    expect(board?.getAttribute("tabindex")).toBe("0");
    expect(board?.hasAttribute("href")).toBe(false);
    expect(leads?.getAttribute("data-markdown-link-path")).toBe("crm/leads");
    expect(leads?.getAttribute("data-markdown-link-folder")).toBe("");
  });

  it("never trusts an in-app link attribute written in the Markdown itself", async () => {
    const html = await renderSanitizedMarkdown(
      '<a data-markdown-link-path="../../secret.md" href="x.md">Sneaky</a>',
      testDocument(),
      undefined,
      () => null,
    );
    expect(html).not.toContain("secret.md");
  });

  it("gives each heading an anchor a `#section` link scrolls to, unique within the document", async () => {
    const html = await renderSanitizedMarkdown(
      "# Start here\n\n## Stages & gates\n\n## Stages & gates\n\n## Stages & gates-1\n\n[Jump](#stages--gates)",
      testDocument(),
    );
    const { document } = parseHTML(`<div>${html}</div>`);
    const anchors = Array.from(document.querySelectorAll("h1, h2")).map((heading) =>
      heading.getAttribute("data-markdown-anchor"),
    );
    expect(anchors).toEqual(["start-here", "stages--gates", "stages--gates-1", "stages--gates-1-1"]);
    expect(document.querySelector("a")?.getAttribute("href")).toBe("#stages--gates");
  });

  it("keeps a mailto link's address", async () => {
    const html = await renderSanitizedMarkdown("[Write us](mailto:team@example.com)", testDocument());
    expect(html).toContain('href="mailto:team@example.com"');
    expect(html).not.toContain('target="_blank"');
  });

  it("removes raw HTML forms and interactive controls", async () => {
    const html = await renderSanitizedMarkdown(
      '<form action="https://example.com/collect" method="post"><label>Secret<input name="secret"></label><button formaction="https://evil.example">Submit</button></form>',
      testDocument(),
    );
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("example.com");
  });
});

describe("MarkdownDocument", () => {
  it("renders a deliberate empty-document state", () => {
    expect(renderToString(<MarkdownDocument source="" />)).toContain("This Markdown file is empty.");
  });

  it("keeps a stable rendering state while sanitized HTML is prepared", () => {
    expect(renderToString(<MarkdownDocument source="# Heading" />)).toContain("Rendering preview");
  });
});

describe("Markdown preview error copy", () => {
  it("distinguishes deleted, forbidden, and transient load errors", () => {
    expect(markdownLoadErrorCopy(404)).toContain("deleted");
    expect(markdownLoadErrorCopy(403)).toContain("permission");
    expect(markdownLoadErrorCopy(500)).toContain("temporarily");
  });

  it("distinguishes restored failures from partial commits and active sessions", () => {
    expect(markdownSaveErrorCopy("SESSION_FILE_SYNC_FAILED")).toContain("restored");
    expect(markdownSaveErrorCopy("SESSION_FILE_PARTIAL_COMMIT")).toContain("couldn't be confirmed");
    expect(markdownSaveErrorCopy("SESSION_FILE_EDIT_IN_PROGRESS")).toContain("agent");
    expect(markdownSaveErrorCopy(null)).toContain("draft");
  });
});
