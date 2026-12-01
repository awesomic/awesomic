import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export type PresentationDeckContractIssueKind =
  | "missing_content_strategy"
  | "missing_deck_tokens"
  | "missing_slides_dir"
  | "missing_slide"
  | "slide_count_mismatch"
  | "missing_deck_token_link"
  | "nav_element"
  | "required_image_missing"
  | "image_budget_exceeded"
  | "generic_placeholder_image"
  | "embedded_data_image"
  | "slide_redefines_deck_tokens";

export interface PresentationDeckContractIssue {
  kind: PresentationDeckContractIssueKind;
  message: string;
  path?: string;
  slide?: number;
}

export interface PresentationDeckContractSlide {
  index: number;
  path: string;
  imageCount: number;
  imageBudget?: number;
}

export interface PresentationDeckContractResult {
  ok: boolean;
  rootDir: string;
  slideCount: number;
  slides: PresentationDeckContractSlide[];
  issues: PresentationDeckContractIssue[];
}

export interface ValidatePresentationDeckContractOptions {
  rootDir: string;
  expectedSlideCount?: number;
  expectedSlideIndexes?: readonly number[];
  imageBudgets?: Record<number, number>;
  requiredImageRefs?: Record<number, number>;
}

const TOKEN_LINK_RE = /<link\b[^>]*href=["']\.\.\/\.\.\/deck-tokens\.css["'][^>]*>/i;
const NAV_RE = /<nav\b/i;
const DECK_TOKEN_REDEFINE_RE = /--(?:brand|font)-[a-z0-9-]+\s*:/i;
const PLACEHOLDER_IMAGE_RE =
  /\b(?:picsum\.photos|unsplash\.com|placehold\.co|via\.placeholder\.com|placekitten\.com|loremflickr\.com)\b/i;
const IMG_SRC_RE = /<(?:img|source)\b[^>]*(?:src|srcset)=["']([^"']+)["'][^>]*>/gi;
const CSS_URL_RE = /url\(\s*["']?([^"')]+)["']?\s*\)/gi;
const SLIDE_DIR_RE = /^slide-(\d{2,3})$/;

export async function validatePresentationDeckContract(
  options: ValidatePresentationDeckContractOptions,
): Promise<PresentationDeckContractResult> {
  const issues: PresentationDeckContractIssue[] = [];
  const rootDir = options.rootDir;

  await requireFile(rootDir, "content-strategy.md", "missing_content_strategy", issues);
  await requireFile(rootDir, "deck-tokens.css", "missing_deck_tokens", issues);

  const slideIndexes = await discoverSlideIndexes(rootDir, issues);
  const expectedIndexes =
    options.expectedSlideIndexes ??
    (options.expectedSlideCount
      ? Array.from({ length: options.expectedSlideCount }, (_, index) => index + 1)
      : slideIndexes);

  if (
    options.expectedSlideIndexes === undefined &&
    options.expectedSlideCount !== undefined &&
    slideIndexes.length !== options.expectedSlideCount
  ) {
    issues.push({
      kind: "slide_count_mismatch",
      message: `Expected ${options.expectedSlideCount} slides, found ${slideIndexes.length}.`,
    });
  }

  const slides: PresentationDeckContractSlide[] = [];
  for (const index of expectedIndexes) {
    const path = slidePath(rootDir, index);
    const exists = await fileExists(path);
    if (!exists) {
      issues.push({
        kind: "missing_slide",
        slide: index,
        path,
        message: `Missing slide ${index} at ${relativeSlidePath(index)}.`,
      });
      continue;
    }

    const html = await readFile(path, "utf-8");
    const imageScan = extractImageReferences(html);
    const imageRefs = imageScan.fileRefs;
    const imageBudget = options.imageBudgets?.[index];
    const requiredImageRefs = options.requiredImageRefs?.[index] ?? 0;
    slides.push({ index, path, imageCount: imageRefs.length, imageBudget });

    if (!TOKEN_LINK_RE.test(html)) {
      issues.push({
        kind: "missing_deck_token_link",
        slide: index,
        path,
        message: `Slide ${index} must link ../../deck-tokens.css from slides/slide-NN/index.html.`,
      });
    }

    if (NAV_RE.test(html)) {
      issues.push({
        kind: "nav_element",
        slide: index,
        path,
        message: `Slide ${index} contains a <nav> element; slides must not include site navigation.`,
      });
    }

    if (imageRefs.length < requiredImageRefs) {
      issues.push({
        kind: "required_image_missing",
        slide: index,
        path,
        message: `Slide ${index} uses ${imageRefs.length} image references; expected at least ${requiredImageRefs}.`,
      });
    }

    if (imageBudget !== undefined && imageRefs.length > imageBudget) {
      issues.push({
        kind: "image_budget_exceeded",
        slide: index,
        path,
        message: `Slide ${index} uses ${imageRefs.length} image references; budget is ${imageBudget}.`,
      });
    }

    for (const ref of imageRefs) {
      if (PLACEHOLDER_IMAGE_RE.test(ref)) {
        issues.push({
          kind: "generic_placeholder_image",
          slide: index,
          path,
          message: `Slide ${index} uses placeholder image URL: ${ref}.`,
        });
      }
    }

    if (imageScan.embeddedDataImageCount > 0) {
      issues.push({
        kind: "embedded_data_image",
        slide: index,
        path,
        message: `Slide ${index} embeds ${imageScan.embeddedDataImageCount} data image(s); use the local images/... file path returned by imagegen instead.`,
      });
    }

    if (DECK_TOKEN_REDEFINE_RE.test(html)) {
      issues.push({
        kind: "slide_redefines_deck_tokens",
        slide: index,
        path,
        message: `Slide ${index} redefines brand/font deck tokens instead of using deck-tokens.css.`,
      });
    }
  }

  return {
    ok: issues.length === 0,
    rootDir,
    slideCount: slides.length,
    slides,
    issues,
  };
}

async function requireFile(
  rootDir: string,
  path: string,
  kind: PresentationDeckContractIssueKind,
  issues: PresentationDeckContractIssue[],
): Promise<void> {
  const fullPath = join(rootDir, path);
  if (await fileExists(fullPath)) return;
  issues.push({ kind, path: fullPath, message: `Missing ${path}.` });
}

async function discoverSlideIndexes(rootDir: string, issues: PresentationDeckContractIssue[]): Promise<number[]> {
  const slidesDir = join(rootDir, "slides");
  if (!(await fileExists(slidesDir))) {
    issues.push({ kind: "missing_slides_dir", path: slidesDir, message: "Missing slides/ directory." });
    return [];
  }

  const entries = await readdir(slidesDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const match = SLIDE_DIR_RE.exec(entry.name);
      return match ? [Number(match[1])] : [];
    })
    .sort((a, b) => a - b);
}

// Budgets count distinct image sources: a single asset reused across the slide
// (e.g. logo in header + footer, or img src plus a CSS background) counts once.
function extractImageReferences(html: string): { fileRefs: string[]; embeddedDataImageCount: number } {
  const refs = new Set<string>();
  let embeddedDataImageCount = 0;
  for (const match of html.matchAll(IMG_SRC_RE)) {
    embeddedDataImageCount += addImageRef(refs, match[1]);
  }
  for (const match of html.matchAll(CSS_URL_RE)) {
    embeddedDataImageCount += addImageRef(refs, match[1]);
  }
  return { fileRefs: [...refs], embeddedDataImageCount };
}

function addImageRef(refs: Set<string>, raw: string | undefined): number {
  const ref = raw?.trim();
  if (!ref || ref.startsWith("#")) return 0;
  if (ref.startsWith("data:image/")) return 1;
  if (ref.startsWith("data:")) return 0;
  refs.add(ref);
  return 0;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function slidePath(rootDir: string, index: number): string {
  return join(rootDir, relativeSlidePath(index));
}

function relativeSlidePath(index: number): string {
  return join("slides", `slide-${String(index).padStart(2, "0")}`, "index.html");
}
