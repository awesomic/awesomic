import { describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { linkifyBareUrls, MARKDOWN_TABLE_SCROLL_CLASS, renderMarkdown } from "../markdown";

function renderChatMarkdown(source: string): string {
  return renderMarkdown(linkifyBareUrls(source));
}

function parseRenderedChatMarkdown(source: string): HTMLElement {
  const { document } = parseHTML(
    `<!doctype html><html><body><div id="root">${renderChatMarkdown(source)}</div></body></html>`,
  );
  const root = document.querySelector<HTMLElement>("#root");
  if (!root) throw new Error("Expected rendered Markdown root");
  return root;
}

describe("renderMarkdown — safety-first (Codex /review round-11 — 2026-04-22)", () => {
  it("escapes raw HTML in the source so <script> never executes", () => {
    const out = renderMarkdown("<script>alert(1)</script>");
    expect(out).not.toContain("<script>");
    expect(out).toContain("&lt;script&gt;");
  });

  it("blocks javascript: href smuggling — only http(s) links render as <a>", () => {
    const out = renderMarkdown("[click me](javascript:alert(1))");
    expect(out).not.toContain("<a");
    expect(out).toContain("[click me]"); // falls through as literal text
  });

  it("escapes attribute-injection attempts inside link label", () => {
    const out = renderMarkdown('[\\"><img src=x> bad](https://example.com)');
    expect(out).not.toContain("<img");
  });

  it("renders http/https links with rel=noopener noreferrer + target=_blank", () => {
    const out = renderMarkdown("[docs](https://example.com/path)");
    expect(out).toContain('<a href="https://example.com/path" target="_blank" rel="noreferrer noopener">docs</a>');
  });

  it.each([
    '<img src=x onerror="alert(1)">',
    '<svg><a href="javascript:alert(1)">x</a></svg>',
    "[x](data:text/html,<script>alert(1)</script>)",
    "[x](vbscript:msgbox(1))",
  ])("keeps the public-skill XSS corpus inert: %s", (source) => {
    const out = renderMarkdown(source);
    expect(out).not.toMatch(/<(?:img|svg|script)\b/i);
    expect(out).not.toMatch(/href=["'](?:javascript|data|vbscript):/i);
  });

  it("keeps Markdown-like delimiters in explicit hrefs out of later formatting passes", () => {
    const root = parseRenderedChatMarkdown("[**docs**](https://example.com/a**b)");
    const link = root.querySelector("a");

    expect(link?.getAttribute("href")).toBe("https://example.com/a**b");
    expect(link?.innerHTML).toBe("<strong>docs</strong>");
  });

  it("renders relative file-path links as plain in-app anchors (no target=_blank)", () => {
    const out = renderMarkdown("[Slide 1](slides/slide-01/index.html)");
    expect(out).toContain('<a href="slides/slide-01/index.html">Slide 1</a>');
    expect(out).not.toContain("target=");
  });

  it("reads a sandbox: file link as the absolute path it names", () => {
    const path = "/vercel/sandbox/artifacts/projects/69a87910-de1e-431e-8b8e-69e0da2f672b/instagram-post.png";
    expect(renderMarkdown(`[PNG](sandbox:${path})`)).toContain(`<a href="${path}">PNG</a>`);
  });

  it("keeps a sandbox: link that does not name an absolute path as literal text", () => {
    for (const source of ["[x](sandbox://evil.example/a)", "[x](sandbox:relative.png)", "[x](sandbox:)"]) {
      const out = renderMarkdown(source);
      expect(out).not.toContain("<a");
      expect(out).toContain("[x]");
    }
  });

  it("keeps balanced-parentheses workspace destinations intact", () => {
    expect(renderMarkdown("[Open](deliverables/v2%20(final))")).toContain(
      '<a href="deliverables/v2%20(final)">Open</a>',
    );
    expect(renderMarkdown("[Open](<deliverables/v2 (final)>)")).toContain('<a href="deliverables/v2 (final)">Open</a>');
  });

  it("renders absolute container file-path links as anchors so the chat can rewire them", () => {
    const out = renderMarkdown("[Slide 1](/app/worker-engine/artifacts/abc/slides/slide-01/index.html)");
    expect(out).toContain('<a href="/app/worker-engine/artifacts/abc/slides/slide-01/index.html">Slide 1</a>');
  });

  it("blocks data: and protocol-relative link targets as literal text", () => {
    expect(renderMarkdown("[x](data:text/html,bad)")).not.toContain("<a");
    expect(renderMarkdown("[x](//evil.com)")).not.toContain("<a");
  });

  // Browsers strip leading C0 controls and spaces from an href and delete every
  // tab and newline inside it, so each of these targets navigates to javascript:.
  it.each([
    ["a leading space inside <…>", "[x](< javascript:alert(1)>)"],
    ["a tab inside the scheme", "[x](<java\tscript:alert(1)>)"],
    ["a leading U+0001", "[x](\u0001javascript:alert(1))"],
    ["a leading newline inside <…>", "[x](<\njavascript:alert(1)>)"],
    ["a leading U+0008", "[x](\u0008javascript:alert(1))"],
    ["a leading U+001F", "[x](\u001Fjavascript:alert(1))"],
    ["a mixed-case scheme", "[x](jAvAsCrIpT:alert(1))"],
  ])("keeps a javascript: link disguised by %s as literal text", (_disguise, source) => {
    const out = renderMarkdown(source);
    expect(out).not.toContain("<a");
    expect(out).toContain("[x]");
  });

  it("keeps a backslash protocol-relative target as literal text", () => {
    for (const source of ["[x](/\\evil.example)", "[x](<\\\\evil.example>)"]) {
      expect(renderMarkdown(source)).not.toContain("<a");
    }
  });

  it("still renders ordinary https, relative, fragment, and non-ASCII path links as anchors", () => {
    const root = parseRenderedChatMarkdown(
      "[docs](https://example.com/a?b=1#c) [deck](./slides/index.html) [up](../brief.md) [top](#intro) [звіт](звіт/index.html)",
    );
    expect(Array.from(root.querySelectorAll("a"), (link) => link.getAttribute("href"))).toEqual([
      "https://example.com/a?b=1#c",
      "./slides/index.html",
      "../brief.md",
      "#intro",
      "звіт/index.html",
    ]);
  });

  it("supports headings levels 1-3", () => {
    const out = renderMarkdown("# H1\n\n## H2\n\n### H3");
    expect(out).toContain("<h1>H1</h1>");
    expect(out).toContain("<h2>H2</h2>");
    expect(out).toContain("<h3>H3</h3>");
  });

  it("renders bold + italic + inline code", () => {
    const out = renderMarkdown("**bold** and *italic* and `code`");
    expect(out).toContain("<strong>bold</strong>");
    expect(out).toContain("<em>italic</em>");
    expect(out).toContain("<code>code</code>");
  });

  it("renders unordered lists", () => {
    const out = renderMarkdown("- one\n- two\n- three");
    expect(out).toContain("<ul>");
    expect(out.match(/<li>/g)?.length).toBe(3);
  });

  it("renders contiguous ordered lists with the source ordinal preserved", () => {
    const out = renderMarkdown("1. one\n2. two\n3. three");
    expect(out).toContain('<ol start="1">');
    expect(out).toContain('<li value="1">one</li>');
    expect(out).toContain('<li value="2">two</li>');
    expect(out).toContain('<li value="3">three</li>');
  });

  it("keeps 1,2,3 numbering when paragraphs separate ordered-list items (1,1,1 regression)", () => {
    // The model writes a paragraph between each numbered item, which splits the
    // logical list into several <ol> blocks. The source ordinal on each <li>
    // keeps the numbering correct regardless of the split.
    const out = renderMarkdown("1. first\n\nsome prose\n\n2. second\n\nmore prose\n\n3. third");
    expect(out).toContain('<li value="1">first</li>');
    expect(out).toContain('<li value="2">second</li>');
    expect(out).toContain('<li value="3">third</li>');
  });

  it("reflects a non-1 starting ordinal in the <ol start> attribute", () => {
    const out = renderMarkdown("3. third\n4. fourth");
    expect(out).toContain('<ol start="3">');
    expect(out).toContain('<li value="3">third</li>');
    expect(out).toContain('<li value="4">fourth</li>');
  });

  it("does not merge two separate ordered lists that both restart at 1", () => {
    // Two genuinely separate lists in one message, each starting at "1." — the
    // second must keep counting from its own ordinal, not continue the first.
    const out = renderMarkdown("1. a\n2. b\n\nbetween\n\n1. x\n2. y");
    expect(out.match(/<li value="1">/g)?.length).toBe(2);
    expect(out.match(/<li value="2">/g)?.length).toBe(2);
    expect(out).toContain('<li value="1">x</li>');
    expect(out).toContain('<li value="2">y</li>');
  });

  it("renders fenced code blocks with literal < inside", () => {
    const out = renderMarkdown("```ts\nconst x = <T>(a: T) => a;\n```");
    expect(out).toContain("<pre><code");
    expect(out).toContain("&lt;T&gt;"); // escaped inside code
  });

  it("does not restore a fenced-code token inside an anchor href", () => {
    const root = parseRenderedChatMarkdown("```txt\nfenced body\n```\n\n[x](https://example.com/@@CODEBLOCK:0@@)");
    const link = root.querySelector("a");

    expect(root.querySelector("pre code")?.textContent).toBe("fenced body");
    expect(link?.getAttribute("href")).toBe("https://example.com/@@CODEBLOCK:0@@");
    expect(link?.textContent).toBe("x");
  });

  it("restores many fenced code blocks without losing their order", () => {
    const blockCount = 4_000;
    const source = Array.from({ length: blockCount }, (_, index) => `\`\`\`txt\nblock-${index}\n\`\`\``).join("\n\n");
    const rendered = renderMarkdown(source);
    const { document } = parseHTML(`<!doctype html><html><body><div id="root">${rendered}</div></body></html>`);
    const root = document.querySelector<HTMLElement>("#root");
    if (!root) throw new Error("Expected rendered Markdown root");
    const blocks = root.querySelectorAll("pre code");

    expect(blocks).toHaveLength(blockCount);
    for (let index = 0; index < blockCount; index += 1) {
      expect(blocks[index]?.textContent).toBe(`block-${index}`);
    }
  });

  it("renders pipe tables instead of folding rows into one paragraph", () => {
    const out = renderMarkdown("| Requirement | Status |\n| --- | --- |\n| `<script>` stays text | **OK** |");
    expect(out).toContain("<table>");
    expect(out).toContain("<th>Requirement</th>");
    expect(out).toContain("<td><code>&lt;script&gt;</code> stays text</td>");
    expect(out).toContain("<td><strong>OK</strong></td>");
    expect(out).not.toContain("| Requirement |");
  });

  it("keeps paragraphs around aligned pipe tables", () => {
    const out = renderMarkdown("Before\n\n| Metric | Value |\n| :--- | ---: |\n| Tools | 4 |\n\nAfter");
    expect(out).toContain("<p>Before</p>");
    expect(out).toContain("<table>");
    expect(out).toContain("<th>Metric</th>");
    expect(out).toContain("<td>4</td>");
    expect(out).toContain("<p>After</p>");
  });

  it("wraps each table in a keyboard-scrollable region with no stray text nodes inside the table", () => {
    const out = renderMarkdown("| Page | Says | Actually |\n| --- | --- | --- |\n| a | b | c |");
    expect(out).toStartWith(
      `<div class="${MARKDOWN_TABLE_SCROLL_CLASS}" tabindex="0" role="region" aria-label="Table"><table>`,
    );
    expect(out).toEndWith("</table></div>");
    const { document } = parseHTML(`<!doctype html><html><body>${out}</body></html>`);
    const table = document.querySelector("table");
    if (!table) throw new Error("Expected a rendered table");
    for (const part of [table, ...table.querySelectorAll("thead, tbody, tr")]) {
      expect(Array.from(part.childNodes).filter((node) => node.nodeType === 3)).toHaveLength(0);
    }
  });

  it("leaves malformed table delimiters as regular text", () => {
    const out = renderMarkdown("| A | B |\n| -- | --- |\n| one | two |");
    expect(out).not.toContain("<table>");
    expect(out).toContain("<p>| A | B | | -- | --- | | one | two |</p>");
  });

  it("renders consecutive quote lines as one blockquote with inline formatting", () => {
    const out = renderMarkdown("Before\n\n> A **calm** note\n> that wraps\n\nAfter");
    expect(out).toContain("<blockquote>A <strong>calm</strong> note that wraps</blockquote>");
    expect(out).toContain("<p>Before</p>");
    expect(out).toContain("<p>After</p>");
    expect(out).not.toContain("&gt;");
  });

  it("keeps HTML inside a quote escaped and a mid-line > as text", () => {
    expect(renderMarkdown("> <script>alert(1)</script>")).toBe(
      "<blockquote>&lt;script&gt;alert(1)&lt;/script&gt;</blockquote>",
    );
    expect(renderMarkdown("5 > 3")).toBe("<p>5 &gt; 3</p>");
  });

  it("renders horizontal rules", () => {
    expect(renderMarkdown("Before\n\n---\n\nAfter")).toContain("<hr>");
  });

  it("empty input → empty output", () => {
    expect(renderMarkdown("")).toBe("");
  });
});

describe("renderMarkdown — memoization (perf)", () => {
  it("returns identical output for the same input across repeated calls", () => {
    const src = "## Title\n\nSome **bold** text with `code` and a [link](https://example.com).";
    const first = renderMarkdown(src);
    const second = renderMarkdown(src);
    const third = renderMarkdown(src);
    expect(second).toBe(first);
    expect(third).toBe(first);
  });

  it("serves the cached value as the same string reference (no recompute)", () => {
    const src = `cache-ref-${Math.random()}\n\nbody text`;
    const first = renderMarkdown(src);
    const second = renderMarkdown(src);
    // A fresh compute produces an equal-but-distinct string; the cache hit
    // returns the exact stored reference, proving the body did not re-run.
    expect(second).toBe(first);
    expect(Object.is(first, second)).toBe(true);
  });

  it("produces unchanged rendering versus the documented transforms", () => {
    expect(renderMarkdown("# H1\n\n- a\n- b")).toBe("<h1>H1</h1>\n<ul>\n<li>a</li>\n<li>b</li>\n</ul>");
  });
});

describe("linkifyBareUrls", () => {
  it("wraps bare http(s) URLs in markdown link syntax", () => {
    expect(linkifyBareUrls("Open https://try.studio.example.test/")).toBe(
      "Open [https://try.studio.example.test/](https://try.studio.example.test/)",
    );
  });

  it("does not double-wrap URLs already used as markdown link targets", () => {
    expect(linkifyBareUrls("[Studio](https://try.studio.example.test/)")).toBe(
      "[Studio](https://try.studio.example.test/)",
    );
  });

  it("does not double-wrap URLs already used as markdown link labels", () => {
    expect(linkifyBareUrls("[https://try.studio.example.test/](https://try.studio.example.test/)")).toBe(
      "[https://try.studio.example.test/](https://try.studio.example.test/)",
    );
  });

  it("keeps trailing sentence punctuation outside the link", () => {
    expect(linkifyBareUrls("Open https://try.studio.example.test/.")).toBe(
      "Open [https://try.studio.example.test/](https://try.studio.example.test/).",
    );
  });

  it("peels a closing bold delimiter from a bare URL with a trailing slash", () => {
    expect(linkifyBareUrls("**https://example.com/**")).toBe("**[https://example.com/](https://example.com/)**");
  });

  it("peels a closing bold delimiter from a bare URL without a trailing slash", () => {
    expect(linkifyBareUrls("**https://example.com**")).toBe("**[https://example.com](https://example.com)**");
  });

  it("peels a closing delimiter when the URL is later in an active bold span", () => {
    expect(linkifyBareUrls("**See https://example.com/** after")).toBe(
      "**See [https://example.com/](https://example.com/)** after",
    );
    expect(linkifyBareUrls("**See\nhttps://example.com/** after")).toBe(
      "**See\n[https://example.com/](https://example.com/)** after",
    );
  });

  it("keeps valid trailing URL stars when there is no opening bold delimiter", () => {
    expect(linkifyBareUrls("https://example.com/path**")).toBe(
      "[https://example.com/path**](https://example.com/path**)",
    );
  });

  it("does not treat stars from an earlier bare URL as an opening bold delimiter", () => {
    expect(linkifyBareUrls("https://example.com/one** https://example.com/two**")).toBe(
      "[https://example.com/one**](https://example.com/one**) [https://example.com/two**](https://example.com/two**)",
    );
  });

  it("does not treat stars inside explicit links or code as bold delimiters", () => {
    expect(linkifyBareUrls("[x](https://a.example/ (**)) https://example.com/path**")).toBe(
      "[x](https://a.example/ (**)) [https://example.com/path**](https://example.com/path**)",
    );
    expect(linkifyBareUrls("`**` https://example.com/path**")).toBe(
      "`**` [https://example.com/path**](https://example.com/path**)",
    );
  });

  it("does not carry bold state across independently rendered block scopes", () => {
    expect(linkifyBareUrls("- **item one\n- https://example.com/**")).toBe(
      "- **item one\n- [https://example.com/**](https://example.com/**)",
    );
    expect(linkifyBareUrls("# **heading\nhttps://example.com/**")).toBe(
      "# **heading\n[https://example.com/**](https://example.com/**)",
    );
    expect(linkifyBareUrls("| **left | https://example.com/** |\n| --- | --- |")).toBe(
      "| **left | [https://example.com/**](https://example.com/**) |\n| --- | --- |",
    );
  });
});

describe("renderMarkdown — bold bare URL regression", () => {
  it("renders a trailing-slash bare URL as one valid bold link", () => {
    const root = parseRenderedChatMarkdown("**https://example.com/**");
    const strong = root.querySelector("p > strong");
    const link = strong?.querySelector("a");

    expect(root.querySelectorAll("strong")).toHaveLength(1);
    expect(root.querySelectorAll("a")).toHaveLength(1);
    expect(strong?.children).toHaveLength(1);
    expect(link?.getAttribute("href")).toBe("https://example.com/");
    expect(link?.textContent).toBe("https://example.com/");
    expect(link?.textContent).not.toContain("**");
  });

  it("renders a bare URL without a trailing slash as a valid bold link", () => {
    const root = parseRenderedChatMarkdown("**https://example.com**");
    const link = root.querySelector("p > strong > a");

    expect(link?.getAttribute("href")).toBe("https://example.com");
    expect(link?.textContent).toBe("https://example.com");
    expect(link?.textContent).not.toContain("**");
  });

  it("does not make normal text immediately after the bold URL strong", () => {
    const root = parseRenderedChatMarkdown("Your app is live at **https://sb-test.vercel.run/** and in the preview.");
    const paragraph = root.querySelector("p");
    const strong = paragraph?.querySelector(":scope > strong");
    const link = strong?.querySelector("a");

    expect(root.querySelectorAll("strong")).toHaveLength(1);
    expect(link?.getAttribute("href")).toBe("https://sb-test.vercel.run/");
    expect(strong?.textContent).toBe("https://sb-test.vercel.run/");
    expect(paragraph?.textContent).toBe("Your app is live at https://sb-test.vercel.run/ and in the preview.");
    expect(strong?.nextSibling?.textContent).toBe(" and in the preview.");
  });

  it("keeps a URL later in a bold span valid without bolding following text", () => {
    const root = parseRenderedChatMarkdown("**See https://example.com/** after");
    const paragraph = root.querySelector("p");
    const strong = paragraph?.querySelector(":scope > strong");
    const link = strong?.querySelector("a");

    expect(strong?.textContent).toBe("See https://example.com/");
    expect(link?.getAttribute("href")).toBe("https://example.com/");
    expect(link?.textContent).toBe("https://example.com/");
    expect(strong?.nextSibling?.textContent).toBe(" after");
  });

  it("keeps punctuation after the closing bold delimiter outside the strong element", () => {
    const root = parseRenderedChatMarkdown("**https://example.com/**, next");
    const paragraph = root.querySelector("p");
    const strong = paragraph?.querySelector(":scope > strong");

    expect(strong?.textContent).toBe("https://example.com/");
    expect(strong?.nextSibling?.textContent).toBe(", next");
  });

  it("keeps unmatched stars with URLs in later list items instead of leaking delimiters between items", () => {
    const root = parseRenderedChatMarkdown("- **item one\n- https://example.com/**");
    const items = root.querySelectorAll("li");
    const link = items[1]?.querySelector("a");

    expect(items[0]?.textContent).toBe("**item one");
    expect(link?.getAttribute("href")).toBe("https://example.com/**");
    expect(link?.textContent).toBe("https://example.com/**");
    expect(link?.nextSibling).toBeNull();
  });

  it("renders long sentinel runs as ordinary text before a fenced block", () => {
    const source = `${"\0".repeat(40_000)}\n\n\`\`\`txt\nfenced body\n\`\`\``;
    const out = renderMarkdown(source);

    expect(out).toContain('<pre><code class="language-txt">fenced body</code></pre>');
  });

  it("restores many anchors without losing hrefs, labels, or order", () => {
    const linkCount = 4_000;
    const source = Array.from(
      { length: linkCount },
      (_, index) => `[link-${index}](https://example.com/${index})`,
    ).join(" ");
    const rendered = renderMarkdown(source);
    const { document } = parseHTML(`<!doctype html><html><body><div id="root">${rendered}</div></body></html>`);
    const root = document.querySelector<HTMLElement>("#root");
    if (!root) throw new Error("Expected rendered Markdown root");
    const links = root.querySelectorAll("a");

    expect(links).toHaveLength(linkCount);
    for (let index = 0; index < linkCount; index += 1) {
      expect(links[index]?.textContent).toBe(`link-${index}`);
      expect(links[index]?.getAttribute("href")).toBe(`https://example.com/${index}`);
    }
  });
});

type ScalingSource = (size: number, variant: number) => string;
type ScalingRender = (source: string) => string;

// One render of a SCALING_GROWTH× source is timed against SCALING_GROWTH renders of base-size
// sources: the same input in total. Linear work keeps that ratio near 1; a quadratic rescan pushes it to ≈8.
const SCALING_GROWTH = 8;
// Halfway between 1 and SCALING_GROWTH on a log scale, so linear and quadratic get the same margin.
const MAX_SCALING_RATIO = Math.sqrt(SCALING_GROWTH);
const SCALING_ROUNDS = 6;
// The fenced-code guard runs at this size everywhere, including the quadratic characterization
// below, so the shipped size is the size that is proven to still reject a quadratic renderer.
const FENCED_CODE_BASE = 2_000;
// The characterization sums ten rounds because it asserts on the aggregate ratio: one round
// charged a split sample with a stray collection can drag a per-round ratio under the
// limit on its own, which is the noise this suite exists to ignore, not a quadratic renderer.
const QUADRATIC_ROUNDS = 10;
// A reintroduced quadratic path needs seconds per large sample; fail on the ratio, not the timeout.
const SCALING_TEST_TIMEOUT_MS = 60_000;

const fencedCodeBlocks: ScalingSource = (size, variant) =>
  Array.from({ length: size }, (_, index) => `\`\`\`txt\nblock-${variant}-${index}\n\`\`\``).join("\n\n");

let scalingVariant = 0;

/**
 * A deliberately quadratic renderer, shaped like the regression these guards exist to catch:
 * renderMarkdown used to rescan the source once per token. Every block walks the whole block
 * table, so the work grows with the square of the source size. The typed-array writes keep the
 * inner loop real work the JIT cannot fold away.
 */
function quadraticBlockWalk(source: string): string {
  const blockCount = source.split("\n\n").length;
  const table = new Float64Array(blockCount);
  let total = 0;
  for (let block = 0; block < blockCount; block += 1) {
    for (let other = 0; other < table.length; other += 1) {
      table[other] = other + 1;
      total += table[other] ?? 0;
    }
  }
  return String(total);
}

function freshSources(buildSource: ScalingSource, size: number, count: number): string[] {
  // A fresh variant per source, so renderMarkdown's memo cache never answers.
  return Array.from({ length: count }, () => {
    scalingVariant += 1;
    return buildSource(size, scalingVariant);
  });
}

function renderCpuMs(sources: readonly string[], render: ScalingRender): number {
  // A full collection first, so garbage left by earlier tests is not billed to this sample.
  Bun.gc(true);
  const before = process.cpuUsage();
  for (const source of sources) render(source);
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1_000;
}

/**
 * Times one render of the grown source against the same input split into base-size renders, in
 * the same round. Both samples allocate and first-touch the same memory, so the runner's
 * per-sample memory cost cancels in the ratio instead of landing on the large side only (PR 3281).
 * `bestRoundRatio` guards "must stay linear"; `aggregateRatio` guards "must be rejected".
 */
function measureRenderScaling(
  buildSource: ScalingSource,
  baseSize: number,
  options: { render?: ScalingRender; rounds?: number } = {},
): { bestRoundRatio: number; aggregateRatio: number } {
  const render = options.render ?? renderMarkdown;
  const rounds = options.rounds ?? SCALING_ROUNDS;
  const largeSize = baseSize * SCALING_GROWTH;
  // Warm the JIT at both sizes before sampling.
  renderCpuMs(freshSources(buildSource, baseSize, SCALING_GROWTH), render);
  renderCpuMs(freshSources(buildSource, largeSize, 1), render);
  let bestRoundRatio = Number.POSITIVE_INFINITY;
  let splitTotal = 0;
  let wholeTotal = 0;
  for (let round = 0; round < rounds; round += 1) {
    const split = renderCpuMs(freshSources(buildSource, baseSize, SCALING_GROWTH), render);
    const whole = renderCpuMs(freshSources(buildSource, largeSize, 1), render);
    bestRoundRatio = Math.min(bestRoundRatio, whole / split);
    splitTotal += split;
    wholeTotal += whole;
  }
  return { bestRoundRatio, aggregateRatio: wholeTotal / splitTotal };
}

function expectLinearRenderScaling(
  buildSource: ScalingSource,
  baseSize: number,
  options: { render?: ScalingRender; rounds?: number } = {},
): void {
  const { bestRoundRatio } = measureRenderScaling(buildSource, baseSize, options);
  expect(bestRoundRatio).toBeLessThan(MAX_SCALING_RATIO);
}

describe("renderMarkdown — linear scaling", () => {
  it(
    "restores fenced code blocks in linear time",
    () => expectLinearRenderScaling(fencedCodeBlocks, FENCED_CODE_BASE),
    SCALING_TEST_TIMEOUT_MS,
  );

  it(
    "rejects a renderer that walks every block per block",
    () => {
      // The guard above is only worth keeping if it still bites at the shipped size: a quadratic
      // renderer has to fail the same bar at the same 2 000 blocks, otherwise "stabilizing"
      // the flake by shrinking the input would quietly disarm the whole suite. The same threshold
      // and the same paired sampling, asserted through the aggregate so one noisy round cannot
      // decide it in either direction.
      const { aggregateRatio } = measureRenderScaling(fencedCodeBlocks, FENCED_CODE_BASE, {
        render: quadraticBlockWalk,
        rounds: QUADRATIC_ROUNDS,
      });
      expect(aggregateRatio).toBeGreaterThan(MAX_SCALING_RATIO);
    },
    SCALING_TEST_TIMEOUT_MS,
  );

  it(
    "builds the placeholder prefix in linear time for long sentinel runs",
    () =>
      expectLinearRenderScaling(
        (size, variant) => `${"\0".repeat(size)}\n\nvariant-${variant}\n\n\`\`\`txt\nfenced body\n\`\`\``,
        10_000,
      ),
    SCALING_TEST_TIMEOUT_MS,
  );

  it(
    "restores anchors in linear time",
    () =>
      expectLinearRenderScaling(
        (size, variant) =>
          Array.from({ length: size }, (_, index) => `[link-${index}](https://example.com/${variant}/${index})`).join(
            " ",
          ),
        2_000,
      ),
    SCALING_TEST_TIMEOUT_MS,
  );
});

describe("renderMarkdown — inline images", () => {
  const withImages = (source: string) => renderMarkdown(linkifyBareUrls(source), { images: true });

  it("emits an image for a project path or https URL only when the caller opts in", () => {
    expect(withImages("![Hero shot](images/hero.png)")).toBe('<p><img src="images/hero.png" alt="Hero shot"></p>');
    expect(withImages('![](https://cdn.example.com/a.png?w=1&h=2 "title")')).toBe(
      '<p><img src="https://cdn.example.com/a.png?w=1&amp;h=2" alt=""></p>',
    );
    expect(withImages("![spaced](<delivery/before after.png>)")).toBe(
      '<p><img src="delivery/before after.png" alt="spaced"></p>',
    );
    expect(renderMarkdown("![Hero shot](images/hero.png)")).toBe('<p>!<a href="images/hero.png">Hero shot</a></p>');
  });

  it("reads a sandbox: path as the absolute path it names", () => {
    expect(withImages("![s](sandbox:/vercel/sandbox/x.png)")).toBe('<p><img src="/vercel/sandbox/x.png" alt="s"></p>');
  });

  it("keeps unsafe image targets as literal text", () => {
    for (const source of [
      "![x](javascript:alert(1))",
      "![x](//evil.example/a.png)",
      "![x](data:image/png;base64,AAAA)",
    ]) {
      expect(withImages(source)).not.toContain("<img");
    }
  });

  it("escapes alt text so it cannot break out of the attribute", () => {
    const out = withImages('![a" onerror="alert(1)](images/x.png)');
    expect(out).toBe('<p><img src="images/x.png" alt="a&quot; onerror=&quot;alert(1)"></p>');
  });

  it("caches image and plain renders separately", () => {
    const source = "![Cached](images/cached.png)";
    expect(renderMarkdown(source)).not.toContain("<img");
    expect(renderMarkdown(source, { images: true })).toContain("<img");
    expect(renderMarkdown(source)).not.toContain("<img");
  });
});

describe("renderMarkdown — images inside links and code", () => {
  const withImages = (source: string) => renderMarkdown(source, { images: true });

  it("keeps an image used as a link label inside the anchor", () => {
    expect(withImages("[![logo](images/logo.png)](https://example.com)")).toBe(
      '<p><a href="https://example.com" target="_blank" rel="noreferrer noopener"><img src="images/logo.png" alt="logo"></a></p>',
    );
  });

  it("leaves image syntax quoted in a code span as code", () => {
    expect(withImages("Use `![what it shows](path.png)` to embed")).toBe(
      "<p>Use <code>![what it shows](path.png)</code> to embed</p>",
    );
  });
});
