/**
 * HTML Quality Scorer.
 * Evaluates generated HTML landing pages for quality metrics including
 * validity, accessibility heuristics, responsive design, and structure.
 */

import { lstat, readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { CodedMcpToolError } from "./mcp-tool-error.ts";
import { resolveWorkspacePath } from "./workspace-path.ts";

export interface QualityScore {
  overall: number; // 0-100 weighted average
  html_valid: boolean; // html-validate pass/fail
  a11y_score: number; // 0-100 based on structural heuristics
  image_count: number; // number of <img> tags found
  /**
   * `<img src>` values that resolve to a relative path on disk but the
   * file is missing (404 at render time). Absolute URLs (http/https,
   * data:) are NOT verified — would require network and would block
   * scoring on third-party availability. Empty list when all relative
   * `<img>` references resolve.
   */
  broken_image_srcs: string[];
  /**
   * `<img src>` values pointing at known third-party random/placeholder
   * image services (picsum.photos, unsplash.com source endpoint, etc.).
   * These defeat brand consistency: the agent has `generate_image` to
   * produce on-brand imagery and brand-staged assets to embed for
   * identity. Catching them here forces the LLM reviewer to recommend
   * a real fix, not normalize the placeholder.
   *
   * Closes a regression (2026-05-04) where Gemini content-policy refused
   * all photo prompts and the reviewer's own narrative legitimized
   * picsum.photos as "acceptable if live photos unavailable".
   */
  placeholder_image_srcs: string[];
  section_count: number; // number of <section> tags
  has_responsive_meta: boolean; // viewport meta tag present
  has_tailwind: boolean; // Tailwind CSS classes detected
  has_styling: boolean; // Tailwind OR custom <style> CSS detected
  inline_style_count: number; // number of inline style="..." attributes
  issues: string[]; // human-readable issue descriptions
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

function countOccurrences(html: string, tag: string): number {
  const regex = new RegExp(`<${tag}[\\s>]`, "gi");
  return (html.match(regex) ?? []).length;
}

function hasTailwindClasses(html: string): boolean {
  // Check for common Tailwind utility class patterns in class attributes
  const tailwindPatterns = [
    /class="[^"]*\bflex\b/,
    /class="[^"]*\bgrid\b/,
    /class="[^"]*\btext-/,
    /class="[^"]*\bbg-/,
    /class="[^"]*\bp-\d/,
    /class="[^"]*\bm-\d/,
    /class="[^"]*\bpx-/,
    /class="[^"]*\bpy-/,
    /class="[^"]*\bmx-/,
    /class="[^"]*\bmy-/,
    /class="[^"]*\bw-/,
    /class="[^"]*\bh-/,
    /class="[^"]*\brounded/,
    /class="[^"]*\bfont-/,
  ];
  return tailwindPatterns.some((p) => p.test(html));
}

function hasCustomStyles(html: string): boolean {
  // Check for <style> blocks with meaningful CSS (at least a few rules)
  const styleBlocks = html.match(/<style[^>]*>([\s\S]*?)<\/style>/gi) ?? [];
  for (const block of styleBlocks) {
    // Count CSS rule-like patterns (selectors followed by braces)
    const rules = block.match(/[.#\w][^{]*\{[^}]+\}/g) ?? [];
    if (rules.length >= 3) return true;
  }
  return false;
}

function hasResponsiveMeta(html: string): boolean {
  return /name=["']viewport["']/i.test(html);
}

// ---------------------------------------------------------------------------
// Accessibility heuristic scoring
// ---------------------------------------------------------------------------

function computeA11yScore(html: string): { score: number; issues: string[] } {
  const issues: string[] = [];
  let deductions = 0;

  // Check for heading hierarchy (h1 required)
  const h1Count = (html.match(/<h1[\s>]/gi) ?? []).length;
  if (h1Count === 0) {
    issues.push("No <h1> heading found — page lacks primary heading");
    deductions += 30;
  } else if (h1Count > 1) {
    issues.push(`Multiple <h1> headings found (${h1Count}) — should have exactly one`);
    deductions += 10;
  }

  // Check images have alt attributes
  const imgTags = html.match(/<img[^>]*>/gi) ?? [];
  const imgsWithoutAlt = imgTags.filter((tag) => !/\balt=/i.test(tag));
  if (imgsWithoutAlt.length > 0) {
    issues.push(`${imgsWithoutAlt.length} image(s) missing alt attribute — accessibility violation`);
    deductions += Math.min(40, imgsWithoutAlt.length * 10);
  }

  // Check for form labels
  const inputCount = (html.match(/<input[^>]*>/gi) ?? []).length;
  const labelCount = (html.match(/<label[\s>]/gi) ?? []).length;
  if (inputCount > 0 && labelCount === 0) {
    issues.push("Form inputs found without any <label> elements");
    deductions += 20;
  }

  // Check for lang attribute on html element
  if (!/<html[^>]*\blang=/i.test(html)) {
    issues.push("Missing lang attribute on <html> element");
    deductions += 10;
  }

  const score = Math.max(0, 100 - deductions);
  return { score, issues };
}

// ---------------------------------------------------------------------------
// html-validate subprocess
// ---------------------------------------------------------------------------

interface HtmlValidateResult {
  valid: boolean;
  issues: string[];
}

const IGNORED_HTML_VALIDATE_ERROR_PATTERNS: RegExp[] = [
  /DOCTYPE should be uppercase/i,
  /Expected omitted end tag <meta> instead of self-closing element <meta\/>/i,
  /Expected omitted end tag <img> instead of self-closing element <img\/>/i,
  /Expected omitted end tag <link> instead of self-closing element <link\/>/i,
  /Expected omitted end tag <br> instead of self-closing element <br\/>/i,
  /Expected omitted end tag <hr> instead of self-closing element <hr\/>/i,
  /Expected omitted end tag <input> instead of self-closing element <input\/>/i,
];

function isIgnorableHtmlValidateIssue(issue: string): boolean {
  return IGNORED_HTML_VALIDATE_ERROR_PATTERNS.some((pattern) => pattern.test(issue));
}

/**
 * The quality gate was pointed at something it cannot score. Distinct from a
 * confinement refusal: the path was allowed, the artifact just is not there —
 * which in practice means the agent asked to score a file it never wrote.
 * Carries a code so the admin Errors page can attribute it; the message is
 * unchanged from when this threw a plain `Error`.
 */
class QualityTargetError extends Error implements CodedMcpToolError {
  readonly code = "quality_target_missing" as const;

  constructor(message: string) {
    super(message);
    this.name = "QualityTargetError";
  }
}

async function validateHtmlFilePath(filePath: string): Promise<string> {
  const resolvedFilePath = await resolveWorkspacePath(filePath);

  let stats: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    stats = await lstat(resolvedFilePath);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? (error as { code?: string }).code : undefined;
    if (code === "ENOENT") {
      throw new QualityTargetError(`File does not exist: ${resolvedFilePath}`);
    }
    throw error;
  }

  if (!stats.isFile()) {
    throw new QualityTargetError(`file_path must reference a regular file: ${resolvedFilePath}`);
  }

  return resolvedFilePath;
}

function parseHtmlValidateOutput(stdout: string): string[] {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (!Array.isArray(parsed)) return [];

    const messages: string[] = [];
    for (const file of parsed) {
      if (
        typeof file === "object" &&
        file !== null &&
        "messages" in file &&
        Array.isArray((file as Record<string, unknown>).messages)
      ) {
        const fileMessages = (file as Record<string, unknown>).messages as unknown[];
        for (const msg of fileMessages) {
          if (typeof msg === "object" && msg !== null) {
            const m = msg as Record<string, unknown>;
            const severity = m.severity === 2 ? "error" : "warning";
            const message = typeof m.message === "string" ? m.message : "Unknown issue";
            const line = typeof m.line === "number" ? m.line : "?";
            messages.push(`html-validate ${severity} (line ${line}): ${message}`);
          }
        }
      }
    }
    return messages;
  } catch {
    return ["html-validate: failed to parse output"];
  }
}

async function runHtmlValidate(filePath: string): Promise<HtmlValidateResult> {
  try {
    const proc = Bun.spawn(["bun", "x", "html-validate", "--formatter", "json", filePath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, rawOutput] = await Promise.all([
      proc.exited,
      proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
    ]);
    const allIssues = exitCode === 0 ? [] : parseHtmlValidateOutput(rawOutput);
    const relevantIssues = allIssues.filter((issue) => !isIgnorableHtmlValidateIssue(issue));
    // Only treat as invalid if there are actual errors (severity 2), not just warnings
    const errorIssues = relevantIssues.filter((issue) => issue.includes("html-validate error"));
    const valid = errorIssues.length === 0;
    return { valid, issues: relevantIssues };
  } catch {
    return { valid: false, issues: ["html-validate: tool not available or failed to run"] };
  }
}

// ---------------------------------------------------------------------------
// Main scoring function
// ---------------------------------------------------------------------------

export async function scoreHtml(filePath: string): Promise<QualityScore> {
  const resolvedFilePath = await validateHtmlFilePath(filePath);
  const file = Bun.file(resolvedFilePath);
  const html = await file.text();

  const image_count = countOccurrences(html, "img");
  const section_count = countOccurrences(html, "section");
  const has_responsive_meta = hasResponsiveMeta(html);
  const has_tailwind = hasTailwindClasses(html);
  const has_styling = has_tailwind || hasCustomStyles(html);
  const inline_style_count = (html.match(/\sstyle="[^"]+"/g) ?? []).length;
  const broken_image_srcs = await findBrokenRelativeImageSrcs(html, resolvedFilePath);
  const placeholder_image_srcs = findPlaceholderImageSrcs(html);

  const { valid: html_valid, issues: htmlIssues } = await runHtmlValidate(resolvedFilePath);
  const { score: a11y_score, issues: a11yIssues } = computeA11yScore(html);

  const issues: string[] = [...htmlIssues, ...a11yIssues];

  // Structural checks
  if (!has_responsive_meta) {
    issues.push("Missing viewport meta tag — page is not mobile-responsive");
  }
  if (!has_styling) {
    issues.push("No CSS framework or custom styles detected");
  }
  if (image_count === 0) {
    issues.push("No images found — landing page has no visual assets");
  }
  if (section_count === 0) {
    issues.push("No <section> elements found — page lacks semantic structure");
  }
  if (inline_style_count > 0) {
    issues.push(`${inline_style_count} inline style attribute(s) found — prefer CSS classes`);
  }
  if (broken_image_srcs.length > 0) {
    // Report up to 5 paths inline so the LLM has actionable file hints
    // without flooding the issues array on a heavily-broken page.
    const sample = broken_image_srcs.slice(0, 5).join(", ");
    const more = broken_image_srcs.length > 5 ? ` (+${broken_image_srcs.length - 5} more)` : "";
    issues.push(
      `${broken_image_srcs.length} <img src=...> reference(s) point to files that do not exist on disk: ${sample}${more}`,
    );
  }
  if (placeholder_image_srcs.length > 0) {
    const sample = placeholder_image_srcs.slice(0, 5).join(", ");
    const more = placeholder_image_srcs.length > 5 ? ` (+${placeholder_image_srcs.length - 5} more)` : "";
    issues.push(
      `${placeholder_image_srcs.length} <img src=...> reference(s) use third-party placeholder services (picsum.photos / unsplash / placehold.co etc.): ${sample}${more}. Replace with generate_image output or a staged brand asset — placeholder URLs are an auto-FAIL.`,
    );
  }

  // ---------------------------------------------------------------------------
  // Weighted overall score (0-100)
  // ---------------------------------------------------------------------------
  // html_valid:          30 pts
  // has_responsive_meta: 10 pts
  // has_styling:         10 pts (Tailwind OR custom CSS)
  // image_count:         20 pts (scale: +5 per image, max 20)
  // section_count:       10 pts (>= 3 sections = full 10 pts)
  // a11y_score:          20 pts (proportional)

  const htmlValidPts = html_valid ? 30 : 0;
  const responsivePts = has_responsive_meta ? 10 : 0;
  const stylingPts = has_styling ? 10 : 0;
  const imagePts = Math.min(20, image_count * 5);
  const sectionPts = section_count >= 3 ? 10 : section_count >= 1 ? 5 : 0;
  const a11yPts = Math.round((a11y_score / 100) * 20);
  // Deduct for broken <img> references — a page that lists 4 images but
  // 3 of them are broken paths is materially worse than a page that
  // lists 1 image that resolves. -10 per broken src up to -30 keeps the
  // deduction proportional without flipping a decent page to zero on a
  // single typo. The deterministic fast-path also has its own hard
  // gate (see `evaluateDeterministicQualityPass`).
  const brokenImagePenalty = Math.min(30, broken_image_srcs.length * 10);
  // Placeholder URLs (picsum/unsplash/placehold.co) are heavier than
  // missing files: a missing relative path is usually a typo, while a
  // picsum.photos URL means the agent gave up on real imagery and shipped
  // a random photo. Each one tanks 15 pts up to -45 — combined with the
  // hard fast-path gate (placeholder_image_srcs.length === 0), this keeps
  // the final overall score honest even when the LLM reviewer rationalizes
  // the placeholder away.
  const placeholderImagePenalty = Math.min(45, placeholder_image_srcs.length * 15);

  const overall = Math.max(
    0,
    htmlValidPts +
      responsivePts +
      stylingPts +
      imagePts +
      sectionPts +
      a11yPts -
      brokenImagePenalty -
      placeholderImagePenalty,
  );

  return {
    overall,
    html_valid,
    a11y_score,
    image_count,
    broken_image_srcs,
    placeholder_image_srcs,
    section_count,
    has_responsive_meta,
    has_tailwind,
    has_styling,
    inline_style_count,
    issues,
  };
}

/**
 * Walk every `<img src="...">` in the HTML and return the relative paths
 * whose target file is missing on disk. Absolute URLs (http(s):, data:,
 * blob:) and protocol-relative URLs are skipped — verifying them would
 * require network and would block scoring on third-party availability.
 *
 * Resolves each relative `src` against the directory of the rendered
 * HTML file so a `<img src="reference/assets/logo.png">` in
 * `<runDir>/ui_design/index.html` is checked at
 * `<runDir>/ui_design/reference/assets/logo.png` first, then
 * `<runDir>/reference/assets/logo.png` (one-level-up fallback) — which
 * is where `stageStrictReuseAssets` puts strict_reuse files.
 */
async function findBrokenRelativeImageSrcs(html: string, htmlFilePath: string): Promise<string[]> {
  const broken: string[] = [];
  const seen = new Set<string>();
  const baseDir = dirname(htmlFilePath);
  const parentDir = dirname(baseDir);

  for (const m of html.matchAll(/<img\s[^>]*\bsrc=("[^"]+"|'[^']+')/gi)) {
    const captured = m[1];
    if (!captured) continue;
    const raw = captured.slice(1, -1).trim();
    if (!raw) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    if (
      raw.startsWith("http://") ||
      raw.startsWith("https://") ||
      raw.startsWith("//") ||
      raw.startsWith("data:") ||
      raw.startsWith("blob:")
    ) {
      continue;
    }
    if (isAbsolute(raw)) {
      continue; // out of scope for filesystem check
    }
    const candidates = [resolve(baseDir, raw), resolve(parentDir, raw)];
    let found = false;
    for (const candidate of candidates) {
      try {
        await lstat(candidate);
        found = true;
        break;
      } catch {
        // try the next candidate
      }
    }
    if (!found) broken.push(raw);
  }
  return broken;
}

/**
 * Hosts that serve random/stock placeholder images. Any `<img src>` whose
 * URL hostname matches (case-insensitive substring) is flagged: these
 * services are explicitly NOT brand assets and the agent has the imagegen
 * MCP for real, on-brand imagery.
 *
 * If you add a host here, add a matching test case so the matrix stays
 * verifiable. Picsum/Unsplash/placehold are the ones the LLM reaches for
 * when generate_image fails (observed 2026-05-04). The
 * rest are common LLM "I'll just put a placeholder" defaults.
 */
const PLACEHOLDER_IMAGE_HOSTS = [
  "picsum.photos",
  "unsplash.com",
  "source.unsplash.com",
  "images.unsplash.com",
  "placehold.co",
  "placeholder.com",
  "via.placeholder.com",
  "placekitten.com",
  "loremflickr.com",
  "fillmurray.com",
  "placebear.com",
  "dummyimage.com",
];

/**
 * Walk every `<img src="...">` in the HTML and return absolute URLs that
 * point at known third-party placeholder/stock-photo services. Triggers
 * an auto-fail in the deterministic fast-path AND a -15 pt deduction per
 * occurrence so the LLM reviewer cannot rationalize the URL away.
 */
export function findPlaceholderImageSrcs(html: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/<img\s[^>]*\bsrc=("[^"]+"|'[^']+')/gi)) {
    const captured = m[1];
    if (!captured) continue;
    const raw = captured.slice(1, -1).trim();
    if (!raw) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    let host: string;
    try {
      // Allow protocol-relative // URLs by prepending https:.
      const url = new URL(raw.startsWith("//") ? `https:${raw}` : raw);
      host = url.hostname.toLowerCase();
    } catch {
      continue; // not an absolute URL; relative paths are checked elsewhere
    }
    if (PLACEHOLDER_IMAGE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
      found.push(raw);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Clone fidelity scoring
// ---------------------------------------------------------------------------

export interface CloneFidelityScore {
  overall: number; // 0-100 weighted average
  color_match: number; // 0-100 Jaccard similarity of color palettes
  font_match: number; // 0-100 font family overlap
  section_count_match: number; // 0-100 based on section count difference
  container_width_match: number; // 0-100 based on max-width comparison
  breakdown: {
    reference_colors: string[];
    generated_colors: string[];
    matched_colors: string[];
    reference_fonts: string[];
    generated_fonts: string[];
    matched_fonts: string[];
    reference_section_count: number;
    generated_section_count: number;
    reference_max_width: string;
    generated_max_width: string;
  };
  issues: string[];
}

function extractHexColors(html: string): string[] {
  // Match 3-digit (#abc), 6-digit (#aabbcc), or 8-digit (#aabbcc80) hex colors
  const matches = html.match(/#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3}(?:[0-9a-fA-F]{2})?)?\b/g) ?? [];
  // Normalize to 6-char hex (strip alpha channel)
  const normalized = matches.map((c) => {
    if (c.length === 4) {
      return `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}`.toLowerCase();
    }
    return c.slice(0, 7).toLowerCase();
  });
  return [...new Set(normalized)];
}

function extractFontFamilies(html: string): string[] {
  const families = new Set<string>();
  // From font-family declarations in CSS
  const cssMatches = html.match(/font-family:\s*([^;}"]+)/gi) ?? [];
  for (const m of cssMatches) {
    const value = m.replace(/font-family:\s*/i, "").trim();
    const first = value.split(",")[0]?.trim().replace(/["']/g, "");
    if (first && first.length > 1) families.add(first.toLowerCase());
  }
  // From Google Fonts links
  const fontLinkMatches = html.match(/fonts\.googleapis\.com\/css2?\?family=([^"&]+)/g) ?? [];
  for (const m of fontLinkMatches) {
    const familyPart = m.split("family=")[1];
    if (familyPart) {
      const names = familyPart.split("&")[0]?.split("|") ?? [];
      for (const name of names) {
        const clean = decodeURIComponent(name.split(":")[0]?.replace(/\+/g, " ") ?? "")
          .trim()
          .toLowerCase();
        if (clean) families.add(clean);
      }
    }
  }
  return [...families];
}

function extractMaxWidth(html: string): string {
  const matches = html.match(/max-width:\s*(\d+(?:px|rem|em|%))/gi) ?? [];
  // Return the most common or first meaningful max-width
  if (matches.length === 0) return "none";
  const value = matches[0]?.replace(/max-width:\s*/i, "").trim() ?? "none";
  return value;
}

function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 100;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }
  const union = new Set([...a, ...b]).size;
  return union === 0 ? 100 : Math.round((intersection / union) * 100);
}

interface DesignTokens {
  colors?: {
    backgrounds?: string[];
    text?: string[];
    accents?: string[];
  };
  typography?: Array<{ fontFamily?: string }>;
  spacing?: { containerMaxWidth?: string };
  cssVariables?: Record<string, string>;
  fontUrls?: string[];
}

export async function scoreCloneFidelity(generatedHtmlPath: string, tokensPath: string): Promise<CloneFidelityScore> {
  const resolvedHtmlPath = await validateHtmlFilePath(generatedHtmlPath);
  const resolvedTokensPath = await validateHtmlFilePath(tokensPath);

  const html = await Bun.file(resolvedHtmlPath).text();
  const tokensRaw = await readFile(resolvedTokensPath, "utf-8");
  const tokens: DesignTokens = JSON.parse(tokensRaw);

  const issues: string[] = [];

  // --- Color match ---
  const refColors = [
    ...(tokens.colors?.backgrounds ?? []),
    ...(tokens.colors?.text ?? []),
    ...(tokens.colors?.accents ?? []),
  ].map((c) => c.toLowerCase());
  const genColors = extractHexColors(html);
  const matchedColors = refColors.filter((c) => genColors.includes(c));
  const color_match = jaccard(refColors, genColors);
  if (color_match < 50) {
    issues.push(`Low color palette overlap (${color_match}%) — generated page uses different colors than reference`);
  }

  // --- Font match ---
  const refFonts: string[] = [];
  if (tokens.typography) {
    for (const t of tokens.typography) {
      if (t.fontFamily) {
        const first = t.fontFamily.split(",")[0]?.trim().replace(/["']/g, "").toLowerCase();
        if (first) refFonts.push(first);
      }
    }
  }
  const uniqueRefFonts = [...new Set(refFonts)];
  const genFonts = extractFontFamilies(html);
  const matchedFonts = uniqueRefFonts.filter((f) => genFonts.includes(f));
  const font_match = jaccard(uniqueRefFonts, genFonts);
  if (font_match < 50) {
    issues.push(
      `Font family mismatch (${font_match}%) — reference uses [${uniqueRefFonts.join(", ")}], generated uses [${genFonts.join(", ")}]`,
    );
  }

  // --- Section count match ---
  // Count all section-like elements in generated HTML (matching what the manifest counts)
  const sectionTags = ["section", "header", "nav", "footer", "main"];
  const genSectionCount = sectionTags.reduce((sum, tag) => sum + countOccurrences(html, tag), 0);

  let referenceSectionCount = 0;
  try {
    const resolvedTokensDir = resolvedTokensPath.replace("-design-tokens.json", "-section-manifest.json");
    const manifestRaw = await readFile(resolvedTokensDir, "utf-8");
    const manifest = JSON.parse(manifestRaw);
    if (manifest.sections && Array.isArray(manifest.sections)) {
      referenceSectionCount = manifest.sections.length;
    }
  } catch {
    /* no manifest available */
  }

  let section_count_match = 100;
  if (referenceSectionCount > 0) {
    const diff = Math.abs(genSectionCount - referenceSectionCount);
    section_count_match = Math.max(0, 100 - diff * 20);
    if (diff > 0) {
      issues.push(
        `Section count mismatch: reference has ${referenceSectionCount} sections, generated has ${genSectionCount}`,
      );
    }
  }

  // --- Container width match ---
  const refMaxWidth = tokens.spacing?.containerMaxWidth ?? "none";
  const genMaxWidth = extractMaxWidth(html);
  const container_width_match =
    refMaxWidth === "none" || genMaxWidth === "none"
      ? refMaxWidth === genMaxWidth
        ? 100
        : 50
      : refMaxWidth.replace(/\s/g, "") === genMaxWidth.replace(/\s/g, "")
        ? 100
        : 30;
  if (container_width_match < 100 && refMaxWidth !== "none") {
    issues.push(`Container max-width mismatch: reference is ${refMaxWidth}, generated is ${genMaxWidth}`);
  }

  // Weighted overall: colors 35, fonts 25, sections 20, container 20
  const overall = Math.round(
    color_match * 0.35 + font_match * 0.25 + section_count_match * 0.2 + container_width_match * 0.2,
  );

  return {
    overall,
    color_match,
    font_match,
    section_count_match,
    container_width_match,
    breakdown: {
      reference_colors: [...new Set(refColors)],
      generated_colors: genColors.slice(0, 20),
      matched_colors: matchedColors,
      reference_fonts: uniqueRefFonts,
      generated_fonts: genFonts,
      matched_fonts: matchedFonts,
      reference_section_count: referenceSectionCount,
      generated_section_count: genSectionCount,
      reference_max_width: refMaxWidth,
      generated_max_width: genMaxWidth,
    },
    issues,
  };
}
