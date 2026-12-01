import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validatePresentationDeckContract } from "../presentation-deck-contract.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "somic-deck-contract-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("validatePresentationDeckContract", () => {
  test("passes a compact deck with shared tokens and image budgets", async () => {
    await writeDeck({
      contentStrategy: "SLIDE_COPY:\n1. HEADLINE: Problem\n2. HEADLINE: Product\n",
      deckTokens: ":root{--brand-primary:#111;--font-display:Inter;}",
      slides: {
        1: slideHtml("<h1>Problem</h1>"),
        2: slideHtml('<h1>Product</h1><img src="images/product.png" alt="">'),
      },
    });

    const result = await validatePresentationDeckContract({
      rootDir: root,
      expectedSlideCount: 2,
      imageBudgets: { 1: 0, 2: 1 },
      requiredImageRefs: { 2: 1 },
    });

    expect(result.ok).toBe(true);
    expect(result.slides.map((slide) => slide.index)).toEqual([1, 2]);
    expect(result.slides[1]?.imageCount).toBe(1);
  });

  test("does not count internal SVG paint-server urls as images", async () => {
    await writeDeck({
      contentStrategy: "SLIDE_COPY:\n1. HEADLINE: Architecture\n",
      deckTokens: ":root{--brand-primary:#111;--font-display:Inter;}",
      slides: {
        1: slideHtml(`
          <svg viewBox="0 0 100 100">
            <defs><linearGradient id="flowGradient"></linearGradient></defs>
            <path d="M0 50h100" stroke="url(#flowGradient)" />
          </svg>
        `),
      },
    });

    const result = await validatePresentationDeckContract({
      rootDir: root,
      expectedSlideCount: 1,
      imageBudgets: { 1: 0 },
    });

    expect(result.ok).toBe(true);
    expect(result.slides[0]?.imageCount).toBe(0);
  });

  test("reports missing shared files and missing expected slides", async () => {
    await mkdir(join(root, "slides", "slide-01"), { recursive: true });
    await writeFile(join(root, "slides", "slide-01", "index.html"), slideHtml("<h1>Only slide</h1>"));

    const result = await validatePresentationDeckContract({ rootDir: root, expectedSlideCount: 2 });

    expect(result.ok).toBe(false);
    expect(result.issues.map((issue) => issue.kind)).toEqual(
      expect.arrayContaining(["missing_content_strategy", "missing_deck_tokens", "missing_slide"]),
    );
  });

  test("reports missing required images and slide-local budget violations", async () => {
    await writeDeck({
      contentStrategy: "SLIDE_COPY:\n1. HEADLINE: Drift\n",
      deckTokens: ":root{--brand-primary:#111;--font-display:Inter;}",
      slides: {
        1: `<!doctype html><html><head>
          <style>:root{--brand-primary:#f00}</style>
        </head><body>
          <nav>Menu</nav>
          <main>
            <img src="https://placehold.co/800x600" alt="">
            <img src="images/generated.png" alt="">
            <img src="data:image/png;base64,AAAA" alt="">
          </main>
        </body></html>`,
      },
    });

    const result = await validatePresentationDeckContract({
      rootDir: root,
      expectedSlideCount: 1,
      imageBudgets: { 1: 1 },
      requiredImageRefs: { 1: 3 },
    });

    expect(result.ok).toBe(false);
    expect(result.issues.map((issue) => issue.kind)).toEqual(
      expect.arrayContaining([
        "missing_deck_token_link",
        "nav_element",
        "required_image_missing",
        "image_budget_exceeded",
        "generic_placeholder_image",
        "embedded_data_image",
        "slide_redefines_deck_tokens",
      ]),
    );
    expect(result.slides[0]?.imageCount).toBe(2);
  });

  test("accepts a slide that also links the uploaded-font fonts.css", async () => {
    await writeFile(
      join(root, "fonts.css"),
      '@font-face{font-family:"Cosmica";src:url(data:font/woff2;base64,AAAA) format("woff2");}',
      "utf-8",
    );
    await writeDeck({
      contentStrategy: "SLIDE_COPY:\n1. HEADLINE: Problem\n",
      deckTokens: ':root{--brand-primary:#111;--font-display:"Cosmica";}',
      slides: {
        1: `<!doctype html><html><head><link rel="stylesheet" href="../../deck-tokens.css"><link rel="stylesheet" href="../../fonts.css"></head><body><h1 style="font-family:var(--font-display)">Problem</h1></body></html>`,
      },
    });

    const result = await validatePresentationDeckContract({ rootDir: root, expectedSlideCount: 1 });

    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });
});

async function writeDeck(input: {
  contentStrategy: string;
  deckTokens: string;
  slides: Record<number, string>;
}): Promise<void> {
  await writeFile(join(root, "content-strategy.md"), input.contentStrategy, "utf-8");
  await writeFile(join(root, "deck-tokens.css"), input.deckTokens, "utf-8");
  for (const [rawIndex, html] of Object.entries(input.slides)) {
    const index = Number(rawIndex);
    const dir = join(root, "slides", `slide-${String(index).padStart(2, "0")}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "index.html"), html, "utf-8");
  }
}

function slideHtml(body: string): string {
  return `<!doctype html><html><head><link rel="stylesheet" href="../../deck-tokens.css"></head><body>${body}</body></html>`;
}
