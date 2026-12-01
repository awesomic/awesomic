/**
 * Extract the local asset paths an HTML document references.
 *
 * Generated artifacts reference their images / css / js / video / fonts by
 * relative path (`images/hero.png`). Two consumers need to discover those refs
 * from the HTML itself rather than guess them from metadata:
 *   - `deploy_preview` mirrors the files into a self-contained deploy dir;
 *   - site publishing materializes them into `site_publish_assets` so the
 *     published page can serve them.
 *
 * The HTML's own references are the source of truth for what to ship — not the
 * session/run that happened to write the file. Pure, no IO.
 */

import { dirname, normalize, relative } from "node:path";

interface LocalAssetRefOptions {
  /** Workspace-relative path of the HTML source, used to validate parent refs. */
  sourcePath?: string;
}

interface ExtractLocalAssetRefOptions extends LocalAssetRefOptions {
  /** Keep single-slash workspace-root refs for local request ownership audits. */
  includeRootAbsolute?: boolean;
  /**
   * Widens which `data-*` and script-literal paths count as assets beyond the
   * media/font extensions in `MEDIA_EXT_RE`; a Trends copy adds every media
   * kind, 3D models included.
   */
  isExtraRuntimeAssetPath?: (path: string) => boolean;
}

/**
 * Attribute/url() candidates that carry asset references. The `(?<![-\w])`
 * guard makes these match only a real `src`/`href`/`poster`/`srcset` attribute,
 * never a substring of `data-src`, `data-srcset`, … (those are handled by the
 * gated `DATA_ATTR_REF` pass below, so a `data-tab="overview"` can't be mistaken
 * for a missing asset).
 */
const ATTR_REF = /(?<![-\w])(src|href|poster)\s*=\s*["']([^"']+)["']/gi;
const ATTR_REF_REWRITE = /(?<![-\w])((?:src|href|poster)\s*=\s*["'])([^"']+)(["'])/gi;
const SRCSET_REF = /(?<![-\w])srcset\s*=\s*["']([^"']+)["']/gi;
const SRCSET_REF_REWRITE = /(?<![-\w])(srcset\s*=\s*["'])([^"']+)(["'])/gi;
/**
 * CSS url() values end at their matching quote when quoted, not at the first
 * `)`. The quoted branches therefore allow literal parentheses in filenames;
 * the unquoted branch still ends at `)` and accepts CSS-escaped characters.
 */
const URL_REF = /url\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|((?:\\.|[^)"'])*))\s*\)/gis;

function cssUrlRefFromMatch(match: RegExpMatchArray): string {
  if (match[1] !== undefined) return match[1];
  if (match[2] !== undefined) return match[2];
  return (match[3] ?? "").trim();
}

/**
 * Convert CSS string/url escapes to the URL spelling a browser resolves.
 * Handles escaped punctuation, 1-6 digit code points with optional trailing
 * whitespace, and escaped newlines. Invalid code points become U+FFFD per CSS.
 */
function unescapeCssRef(raw: string): string {
  return raw.replace(
    /\\(?:([0-9a-f]{1,6})(?:\r\n|[\t\n\f\r ])?|(\r\n|[\n\f\r])|(.))/gis,
    (_match, hex: string | undefined, escapedNewline: string | undefined, escaped: string | undefined) => {
      if (hex !== undefined) {
        const codePoint = Number.parseInt(hex, 16);
        if (codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
          return "\uFFFD";
        }
        return String.fromCodePoint(codePoint);
      }
      if (escapedNewline !== undefined) return "";
      return escaped ?? "";
    },
  );
}

function decodeCssRef(raw: string): string {
  return decodeRef(unescapeCssRef(raw));
}

/**
 * Lazy-load `data-*` attributes and `<script>`-embedded string literals also
 * carry asset refs that the plain attribute/url() scan misses — a decorative
 * image injected by JS or revealed from `data-src` is invisible otherwise, so
 * it silently 404s on publish / in a cold preview. These two sources are gated
 * by a real media/font extension to stay conservative (never turn an arbitrary
 * JS string or `data-tab` value into a "missing asset").
 */
const DATA_ATTR_REF =
  /data-(?:src|srcset|bg|background|background-image|poster|image|lazy-src|original)\s*=\s*["']([^"']+)["']/gi;
const SCRIPT_BLOCK = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
const SCRIPT_TYPE_ATTR = /\stype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
/**
 * The `<script>` types whose body names files nothing loads: `text/plain` is
 * shown or copied as text (a page that offers copy-paste HTML), and
 * `application/ld+json` is metadata for search engines. Named, not inferred:
 * any other type — JavaScript, `module`, or one a library runs at load such as
 * Babel's `text/babel` — keeps its file names as the page's own dependencies.
 */
const INERT_SCRIPT_TYPES = new Set(["text/plain", "application/ld+json"]);

function isInertScriptTag(openingTag: string): boolean {
  const match = SCRIPT_TYPE_ATTR.exec(openingTag);
  const type = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim().toLowerCase();
  return INERT_SCRIPT_TYPES.has(type);
}

const MEDIA_EXT_RE =
  /\.(?:png|jpe?g|webp|avif|gif|bmp|ico|svg|mp4|webm|mov|m4v|ogv|mp3|wav|m4a|woff2?|ttf|otf|eot)(?:[?#]|$)/i;
/** A quoted path with an extension; `runtimeAssetGate` decides whether it is an asset. */
const JS_PATH_LITERAL = /["'`]([^"'`\s()]+\.[a-z0-9]+(?:\?[^"'`]*)?)["'`]/gi;

function runtimeAssetGate(options: ExtractLocalAssetRefOptions): (path: string) => boolean {
  const extra = options.isExtraRuntimeAssetPath;
  return (path) => MEDIA_EXT_RE.test(path) || (extra?.(path) ?? false);
}

/** Page documents — shipped under their own slug, never pulled in as assets. */
const PAGE_EXT = /\.html?$/i;

function isExternalOrInline(ref: string, includeRootAbsolute = false): boolean {
  return (
    ref === "" ||
    ref.startsWith("#") ||
    ref.startsWith("//") || // protocol-relative external URL
    (!includeRootAbsolute && ref.startsWith("/")) ||
    /^[a-z][a-z0-9+.-]*:/i.test(ref) // any scheme: http:, https:, data:, mailto:, tel:, …
  );
}

/**
 * HTML/CSS references live in URL space; project file names, workspace paths and
 * `site_publish_assets.path` live in path space. This module is the one place a
 * URL becomes a path, so it owns the decode — every request-path consumer on the
 * other side already decodes (`api/routes/sites-helpers.ts`,
 * `agent/presentation-render-fit.ts`, `tools/landing-runtime-server.ts`), and a
 * ref left encoded can never match the file it names (`hero%20shot.png` vs
 * `hero shot.png`).
 *
 * Decoding happens exactly once per ref, at entry. A ref that is not valid
 * percent-encoding — a literal `%` in a filename, `100%.png` — is kept verbatim
 * rather than dropped.
 */
function decodeRef(raw: string): string {
  const unescaped = unescapeAttributeRef(raw);
  // Remove the URL fragment/query here, in URL space, BEFORE percent-decoding.
  // A `#`/`?` that is percent-encoded (`%23`/`%3F`) is a literal character of
  // the path, not a delimiter, so a file named `hero#1.png` referenced as
  // `hero%231.png` must survive. Decoding first and splitting later (in
  // `cleanRef`) would turn `%23` into a real `#` and truncate the name to
  // `hero`, so the real asset is reported missing and publish is blocked.
  // Splitting here only ever drops a genuine (unencoded) fragment/query; the
  // retained path is still decoded exactly once, so `%2F`/`..` traversal stays
  // visible to the classifier.
  const pathSpace = unescaped.split("#")[0]?.split("?")[0] ?? "";
  if (!pathSpace.includes("%")) return pathSpace;
  try {
    return decodeURIComponent(pathSpace);
  } catch {
    return pathSpace;
  }
}

/**
 * An attribute value can arrive HTML-escaped and quote-wrapped. Production
 * 2026-07-31 refused a publish over
 * `missing &quot;https://cdn.prod.website-files.com/…&quot;` — an absolute URL
 * the model wrote with escaped quotes around it. Left as-is the `&quot;` prefix
 * hides the scheme, the absolute-URL test never fires, and a remote asset is
 * demanded as a local file.
 *
 * Only the entities that can wrap or form a URL are decoded, and the result is
 * trimmed of the quote characters that wrapping produces. `&amp;` is decoded
 * last so a literal `&amp;quot;` cannot turn into a quote entity on a second
 * pass.
 */
function unescapeAttributeRef(raw: string): string {
  if (!raw.includes("&")) return raw.replace(/^["']+|["']+$/g, "");
  const decoded = raw
    .replace(/&quot;/gi, '"')
    .replace(/&#0*34;/g, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#0*39;/g, "'")
    .replace(/&amp;/gi, "&");
  return decoded.replace(/^["']+|["']+$/g, "");
}

/**
 * Strip a leading `./` and trim. The URL fragment/query are already removed in
 * URL space by `decodeRef`/`decodeCssRef`, before decoding, so this must NOT
 * split on `#`/`?` again: a `%23`/`%3F` that decoded into a literal `#`/`?` is
 * part of the filename (`hero#1.png`), and re-splitting here would truncate it.
 */
function cleanRef(ref: string): string {
  return ref.replace(/^\.\//, "").trim();
}

/**
 * True when the ref's last segment carries a file extension.
 *
 * Used ONLY to drop extensionless anchor navigation (`<a href="pricing">`),
 * which would otherwise become a required publish asset and block the whole
 * publish. It must never gate `src`, `poster`, `srcset` or `url()`: project
 * filenames may legitimately have no extension (`validateProjectFileName`
 * rejects only control characters and path separators), so applying it there
 * silently drops `<img src="logo">` from missing-asset validation, publish
 * materialization and `deploy_preview` copying.
 */
function hasFileExtension(ref: string): boolean {
  return /\.[^./]+$/.test(ref.split("/").pop() ?? "");
}

/**
 * Name of the tag enclosing an attribute match, so the navigation exclusion can
 * be scoped to `<a href>` and never applied to `<link href>` or any `src`.
 * Scans back to the nearest `<`, which is exact for the attribute-in-open-tag
 * shape this module already assumes.
 */
function enclosingTagName(html: string, attributeIndex: number): string {
  const open = html.lastIndexOf("<", attributeIndex);
  if (open < 0) return "";
  return /^<\s*([a-zA-Z][-\w]*)/.exec(html.slice(open, attributeIndex + 1))?.[1]?.toLowerCase() ?? "";
}

/** True when `rel` stays inside the base dir (no `..` escape, not absolute). */
function isWithinBase(rel: string): boolean {
  if (rel === "") return false;
  const resolved = relative(".", normalize(rel));
  return resolved !== "" && !resolved.startsWith("..") && !resolved.startsWith("/");
}

/**
 * Why a candidate ref was excluded from `extractLocalAssetRefs`'s output.
 * Reused by `auditLocalAssetRefs` (Gallery preflight and similar policy
 * layers) to reject specific classes of ref instead of silently dropping
 * them the way pure asset materialization does.
 */
export type AssetRefExclusionReason =
  | "empty-or-fragment"
  | "protocol-relative"
  | "root-absolute"
  | "external-scheme"
  | "page-document"
  | "anchor-navigation-no-extension"
  | "traversal";

export interface AssetRefClassification {
  /** The ref exactly as written in the source (before decoding). */
  raw: string;
  included: boolean;
  /** Present when `included` — the resolved, decoded local ref. */
  ref?: string;
  /** Present when `!included`. */
  reason?: AssetRefExclusionReason;
  /** Present when `reason` is `"external-scheme"` or `"protocol-relative"`. */
  scheme?: string;
  /**
   * True when the ref is a literal inside an inert `<script>` block (a
   * `text/plain` snippet, `application/ld+json` metadata): nothing loads it, so
   * it is a hint, not a declared dependency.
   */
  inInertScript?: true;
}

function externalScheme(raw: string): string | undefined {
  return /^([a-z][a-z0-9+.-]*):/i.exec(raw)?.[1]?.toLowerCase();
}

/**
 * Classify one raw ref candidate exactly the way `extractLocalAssetRefs`'s
 * internal `consider()` does, but return the reason for exclusion instead of
 * discarding it. Both functions must stay behaviorally identical — any
 * asset `extractLocalAssetRefs` treats as local must classify `included`
 * here, and vice versa.
 */
function classifyRef(
  rawRef: string,
  options: ExtractLocalAssetRefOptions,
  isAnchorNavigation = false,
  decode: (raw: string) => string = decodeRef,
): AssetRefClassification {
  const raw = decode(rawRef);
  if (raw === "" || raw.startsWith("#")) return { raw: rawRef, included: false, reason: "empty-or-fragment" };
  if (raw.startsWith("//")) return { raw: rawRef, included: false, reason: "protocol-relative" };
  if (raw.startsWith("/") && isAnchorNavigation && !hasFileExtension(cleanRef(raw))) {
    return { raw: rawRef, included: false, reason: "anchor-navigation-no-extension" };
  }
  if (!options.includeRootAbsolute && raw.startsWith("/")) {
    return { raw: rawRef, included: false, reason: "root-absolute" };
  }
  const scheme = externalScheme(raw);
  if (scheme) return { raw: rawRef, included: false, reason: "external-scheme", scheme };

  const ref = cleanRef(raw);
  if (!ref || PAGE_EXT.test(ref)) return { raw: rawRef, included: false, reason: "page-document" };
  if (isAnchorNavigation && !hasFileExtension(ref)) {
    return { raw: rawRef, included: false, reason: "anchor-navigation-no-extension" };
  }
  const projectRelativeRef = ref.startsWith("/")
    ? ref.replace(/^\/+/, "")
    : options.sourcePath
      ? normalize(`${dirname(options.sourcePath)}/${ref}`)
      : ref;
  if (!isWithinBase(projectRelativeRef)) return { raw: rawRef, included: false, reason: "traversal" };

  return { raw: rawRef, included: true, ref };
}

/**
 * Same classification as `classifyRef`, scoped to CSS `url()` refs — mirrors
 * `extractLocalCssAssetRefs`'s slightly different traversal rule (only
 * checked when a ref looks root-relative or the stylesheet has a
 * `sourcePath`).
 */
function classifyCssRef(rawRef: string, options: ExtractLocalAssetRefOptions): AssetRefClassification {
  const raw = decodeCssRef(rawRef);
  if (raw === "" || raw.startsWith("#")) return { raw: rawRef, included: false, reason: "empty-or-fragment" };
  if (raw.startsWith("//")) return { raw: rawRef, included: false, reason: "protocol-relative" };
  if (!options.includeRootAbsolute && raw.startsWith("/")) {
    return { raw: rawRef, included: false, reason: "root-absolute" };
  }
  const scheme = externalScheme(raw);
  if (scheme) return { raw: rawRef, included: false, reason: "external-scheme", scheme };

  const ref = cleanRef(raw);
  if (!ref || PAGE_EXT.test(ref)) return { raw: rawRef, included: false, reason: "page-document" };
  const projectRelativeRef = ref.startsWith("/")
    ? ref.replace(/^\/+/, "")
    : options.sourcePath
      ? normalize(`${dirname(options.sourcePath)}/${ref}`)
      : ref;
  if ((options.sourcePath || ref.startsWith("/")) && !isWithinBase(projectRelativeRef)) {
    return { raw: rawRef, included: false, reason: "traversal" };
  }

  return { raw: rawRef, included: true, ref };
}

interface RawAssetRefCandidate {
  raw: string;
  start: number;
  end: number;
  isAnchorNavigation: boolean;
  isCssUrl?: boolean;
  isScriptLiteral?: boolean;
  /** A script literal inside an inert `<script>` block. */
  inInertScript?: boolean;
}

interface SourceRange {
  start: number;
  end: number;
}

interface SrcsetCandidate {
  url: string;
  start: number;
  end: number;
}

/**
 * Parse srcset URLs without treating every comma as a candidate separator.
 *
 * The URL token ends at ASCII whitespace; commas are valid inside it (data
 * URLs, signed URLs, and Cloudflare image-option paths). A comma only ends a
 * candidate when it trails the URL token or follows its descriptor list. This
 * mirrors the browser algorithm closely enough for extraction and byte-stable
 * version rewriting without inventing local paths from external URL fragments.
 */
function parseSrcsetCandidates(raw: string): SrcsetCandidate[] {
  const candidates: SrcsetCandidate[] = [];
  let cursor = 0;
  const isWhitespace = (char: string | undefined): boolean => Boolean(char && /[\t\n\f\r ]/.test(char));

  while (cursor < raw.length) {
    while (cursor < raw.length && (isWhitespace(raw[cursor]) || raw[cursor] === ",")) cursor += 1;
    if (cursor >= raw.length) break;

    const start = cursor;
    while (cursor < raw.length && !isWhitespace(raw[cursor])) cursor += 1;
    let end = cursor;
    while (end > start && raw[end - 1] === ",") end -= 1;
    if (end > start) candidates.push({ url: raw.slice(start, end), start, end });

    // A trailing comma already completed a descriptor-free candidate.
    if (end < cursor) continue;
    while (cursor < raw.length && raw[cursor] !== ",") cursor += 1;
    if (raw[cursor] === ",") cursor += 1;
  }
  return candidates;
}

function scriptBodyRanges(html: string): SourceRange[] {
  const ranges: SourceRange[] = [];
  for (const match of html.matchAll(SCRIPT_BLOCK)) {
    const start = match.index ?? 0;
    const matchedBlock = match[0];
    const openingTagEnd = matchedBlock.indexOf(">");
    const closingTagStart = matchedBlock.toLowerCase().lastIndexOf("</script");
    if (openingTagEnd >= 0 && closingTagStart > openingTagEnd) {
      ranges.push({ start: start + openingTagEnd + 1, end: start + closingTagStart });
    }
  }
  return ranges;
}

function isInsideSourceRanges(index: number, ranges: SourceRange[]): boolean {
  return ranges.some((range) => index >= range.start && index < range.end);
}

/**
 * Enumerate every raw ref candidate `extractLocalAssetRefs`/`auditLocalAssetRefs`
 * consider, in the same order. Single source of truth for "where do refs come
 * from in this HTML" so the two consumers can never drift apart.
 */
function* htmlRawAssetRefCandidates(
  html: string,
  isRuntimeAsset: (path: string) => boolean = runtimeAssetGate({}),
): Generator<RawAssetRefCandidate> {
  const scriptRanges = scriptBodyRanges(html);
  for (const m of html.matchAll(ATTR_REF)) {
    if (isInsideSourceRanges(m.index ?? 0, scriptRanges)) continue;
    const isAnchorNavigation = (m[1] ?? "").toLowerCase() === "href" && enclosingTagName(html, m.index ?? 0) === "a";
    const raw = m[2] ?? "";
    const start = (m.index ?? 0) + m[0].indexOf(raw);
    yield { raw, start, end: start + raw.length, isAnchorNavigation };
  }
  for (const m of html.matchAll(SRCSET_REF)) {
    if (isInsideSourceRanges(m.index ?? 0, scriptRanges)) continue;
    for (const candidate of parseSrcsetCandidates(m[1] ?? "")) {
      const start = (m.index ?? 0) + m[0].indexOf(m[1] ?? "") + candidate.start;
      yield { raw: candidate.url, start, end: start + candidate.url.length, isAnchorNavigation: false };
    }
  }
  for (const m of html.matchAll(URL_REF)) {
    if (!isInsideSourceRanges(m.index ?? 0, scriptRanges)) {
      const raw = cssUrlRefFromMatch(m);
      const start = (m.index ?? 0) + m[0].indexOf(raw);
      yield { raw, start, end: start + raw.length, isAnchorNavigation: false, isCssUrl: true };
    }
  }
  // `data-*` and JS-literal refs are gated by `isRuntimeAsset` before they
  // ever become a candidate — keeps `data-tab="overview"` and arbitrary JS
  // strings from being mistaken for a (missing) asset.
  for (const m of html.matchAll(DATA_ATTR_REF)) {
    if (isInsideSourceRanges(m.index ?? 0, scriptRanges)) continue;
    for (const candidate of parseSrcsetCandidates(m[1] ?? "")) {
      const raw = candidate.url;
      const start = (m.index ?? 0) + m[0].indexOf(m[1] ?? "") + candidate.start;
      if (isRuntimeAsset(cleanRef(decodeRef(raw))))
        yield { raw, start, end: start + raw.length, isAnchorNavigation: false };
    }
  }
  for (const block of html.matchAll(SCRIPT_BLOCK)) {
    const openingTagEnd = block[0].indexOf(">") + 1;
    const bodyStart = (block.index ?? 0) + openingTagEnd;
    const inInertScript = isInertScriptTag(block[0].slice(0, openingTagEnd));
    for (const candidate of scriptLiteralCandidates(block[1] ?? "", bodyStart, isRuntimeAsset)) {
      yield inInertScript ? { ...candidate, inInertScript } : candidate;
    }
  }
}

function* scriptLiteralCandidates(
  script: string,
  offset: number,
  isRuntimeAsset: (path: string) => boolean,
): Generator<RawAssetRefCandidate> {
  for (const lit of script.matchAll(JS_PATH_LITERAL)) {
    const raw = lit[1] ?? "";
    // Template-literal interpolation (`images/photo-${i}.jpg`) resolves at
    // runtime — treating the literal verbatim would be a false positive.
    if (raw.includes("${")) continue;
    const start = offset + (lit.index ?? 0) + 1;
    if (isRuntimeAsset(cleanRef(decodeRef(raw))))
      yield { raw, start, end: start + raw.length, isAnchorNavigation: false, isScriptLiteral: true };
  }
}

/**
 * Extract the local asset paths an HTML document references (images, css, js,
 * video, fonts) — relative, within-workspace, non-page files only. Pure.
 */
export function extractLocalAssetRefs(html: string, options: ExtractLocalAssetRefOptions = {}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of htmlRawAssetRefCandidates(html, runtimeAssetGate(options))) {
    const classified = classifyRef(
      candidate.raw,
      options,
      candidate.isAnchorNavigation,
      candidate.isCssUrl ? decodeCssRef : decodeRef,
    );
    if (!classified.included || !classified.ref) continue;
    if (seen.has(classified.ref)) continue;
    seen.add(classified.ref);
    out.push(classified.ref);
  }
  return out;
}

/**
 * Same scan as `extractLocalAssetRefs`, but returns every candidate ref with
 * its inclusion verdict instead of silently dropping excluded ones. For a
 * Gallery-style policy layer that must reject `file://`, external URLs,
 * traversal, etc. with a specific error rather than pretend the ref never
 * existed. Does not dedupe — a rejected ref should be reported once per
 * occurrence so its exact location context isn't lost upstream.
 */
export function auditLocalAssetRefs(html: string, options: ExtractLocalAssetRefOptions = {}): AssetRefClassification[] {
  const out: AssetRefClassification[] = [];
  for (const candidate of htmlRawAssetRefCandidates(html, runtimeAssetGate(options))) {
    const classified = classifyRef(
      candidate.raw,
      options,
      candidate.isAnchorNavigation,
      candidate.isCssUrl ? decodeCssRef : decodeRef,
    );
    out.push(candidate.inInertScript ? { ...classified, inInertScript: true } : classified);
  }
  return out;
}

/**
 * The same literal scan `auditLocalAssetRefs` runs over a page's inline
 * `<script>` blocks, for a script file the page loads. A script fetches a file
 * relative to the page, not to itself, so pass the page as `sourcePath`.
 */
export function auditScriptAssetRefs(
  script: string,
  options: ExtractLocalAssetRefOptions = {},
): AssetRefClassification[] {
  const out: AssetRefClassification[] = [];
  for (const candidate of scriptLiteralCandidates(script, 0, runtimeAssetGate(options))) {
    out.push(classifyRef(candidate.raw, options, false, decodeRef));
  }
  return out;
}

export interface HtmlPageForAudit {
  /** Workspace-relative path of the HTML page (e.g. "index.html", "slides/slide-01/index.html"). */
  path: string;
  html: string;
}

export interface MissingAssetRef {
  /** The page that references the missing asset. */
  page: string;
  /** The asset ref exactly as written in the HTML. */
  ref: string;
  /** The workspace-relative path the ref resolves to — what must exist on disk. */
  resolved: string;
}

/**
 * Find local asset references that don't resolve to an existing workspace file.
 *
 * `existing` is the set of workspace-relative file paths (from
 * `listWorkspaceFiles`). Refs are discovered with `extractLocalAssetRefs`, so
 * only within-workspace, non-page, non-external refs are considered — exactly
 * the set publishing must later materialize. Each ref is resolved against its
 * page's directory (mirroring the publish resolver) so a slide's
 * `../../images/x.png` compares against the workspace-root `images/x.png`.
 *
 * This is the mechanical backstop for "the agent referenced an image it never
 * actually created": those refs render while the generating sandbox is warm but
 * 404 once it's gone / on publish. Pure, no IO.
 */
export function findMissingLocalAssetRefs(pages: HtmlPageForAudit[], existing: ReadonlySet<string>): MissingAssetRef[] {
  const missing: MissingAssetRef[] = [];
  const seen = new Set<string>();
  for (const page of pages) {
    const baseDir = dirname(page.path);
    for (const ref of extractLocalAssetRefs(page.html, { sourcePath: page.path })) {
      const resolved = normalize(`${baseDir}/${ref}`);
      const key = `${page.path}|${resolved}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!existing.has(resolved)) missing.push({ page: page.path, ref, resolved });
    }
  }
  return missing;
}

/**
 * Extract local asset paths from a CSS stylesheet's `url(...)` references.
 * Returned refs are relative to the stylesheet file, not the HTML page.
 */
export function extractLocalCssAssetRefs(css: string, options: ExtractLocalAssetRefOptions = {}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of css.matchAll(URL_REF)) {
    const classified = classifyCssRef(cssUrlRefFromMatch(m), options);
    if (!classified.included || !classified.ref) continue;
    if (seen.has(classified.ref)) continue;
    seen.add(classified.ref);
    out.push(classified.ref);
  }
  return out;
}

/**
 * Same scan as `extractLocalCssAssetRefs`, returning every candidate ref with
 * its inclusion verdict. See `auditLocalAssetRefs` for why this exists.
 */
export function auditCssAssetRefs(css: string, options: ExtractLocalAssetRefOptions = {}): AssetRefClassification[] {
  const out: AssetRefClassification[] = [];
  for (const m of css.matchAll(URL_REF)) out.push(classifyCssRef(cssUrlRefFromMatch(m), options));
  return out;
}

function isVersionableLocalAssetRef(
  rawRef: string,
  options: LocalAssetRefOptions,
  decode: (raw: string) => string = decodeRef,
): boolean {
  // Decoded only to decide *whether* to version; `versionRef` rewrites the raw
  // ref so the published HTML keeps the encoding a browser needs.
  const raw = decode(rawRef);
  if (isExternalOrInline(raw)) return false;
  const ref = cleanRef(raw);
  if (!ref || PAGE_EXT.test(ref)) return false;
  const projectRelativeRef = options.sourcePath ? normalize(`${dirname(options.sourcePath)}/${ref}`) : ref;
  return isWithinBase(projectRelativeRef);
}

function versionRef(
  raw: string,
  version: string,
  options: LocalAssetRefOptions,
  decode: (value: string) => string = decodeRef,
): string {
  if (!isVersionableLocalAssetRef(raw, options, decode)) return raw;
  // CSS escapes can encode URL delimiters (`\3f ` → `?`) or query bytes
  // (`hello\ world`). Rewriting the authored spelling without a full CSS URL
  // serializer changes browser semantics, so keep escaped refs byte-for-byte.
  // This preserves main's versioning behavior while extraction still resolves
  // their semantic path for publish/deploy ownership and safety checks.
  if (decode === decodeCssRef && raw.includes("\\")) return raw;

  const hashIndex = raw.indexOf("#");
  const beforeHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
  const hash = hashIndex >= 0 ? raw.slice(hashIndex) : "";
  const queryIndex = beforeHash.indexOf("?");
  const path = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
  const query = queryIndex >= 0 ? beforeHash.slice(queryIndex + 1) : "";
  const params = new URLSearchParams(query);
  params.set("v", version);
  return `${path}?${params.toString()}${hash}`;
}

function versionSrcset(raw: string, version: string, options: LocalAssetRefOptions): string {
  let rewritten = "";
  let cursor = 0;
  for (const candidate of parseSrcsetCandidates(raw)) {
    rewritten += raw.slice(cursor, candidate.start);
    rewritten += versionRef(candidate.url, version, options);
    cursor = candidate.end;
  }
  return `${rewritten}${raw.slice(cursor)}`;
}

/**
 * Add a publish version query to local asset references so a new immutable
 * publish snapshot receives a new browser/CDN cache key.
 */
export function versionLocalAssetRefs(html: string, version: string, options: LocalAssetRefOptions = {}): string {
  if (!version) return html;
  return html
    .replace(ATTR_REF_REWRITE, (_match, prefix: string, raw: string, suffix: string) => {
      return `${prefix}${versionRef(raw, version, options)}${suffix}`;
    })
    .replace(SRCSET_REF_REWRITE, (_match, prefix: string, raw: string, suffix: string) => {
      return `${prefix}${versionSrcset(raw, version, options)}${suffix}`;
    })
    .replace(
      URL_REF,
      (_match, doubleQuoted: string | undefined, singleQuoted: string | undefined, unquoted: string) => {
        const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
        const raw = doubleQuoted ?? singleQuoted ?? unquoted.trim();
        return `url(${quote}${versionRef(raw, version, options, decodeCssRef)}${quote})`;
      },
    );
}

/** Passive external media at the canonical declared-reference boundary. URL escapes
 * stay URL escapes; percent decoding belongs only to local URL-to-path conversion. */
export function declaredExternalMediaRefs(
  text: string,
  css: boolean,
): Array<{ raw: string; url: string; start: number; end: number }> {
  const candidates: RawAssetRefCandidate[] = css
    ? [...text.matchAll(URL_REF)].map((match) => {
        const raw = cssUrlRefFromMatch(match);
        const start = (match.index ?? 0) + match[0].indexOf(raw);
        return { raw, start, end: start + raw.length, isAnchorNavigation: false, isCssUrl: true };
      })
    : [...htmlRawAssetRefCandidates(text)];
  return candidates
    .flatMap((candidate) => {
      if (candidate.isAnchorNavigation) return [];
      const url = candidate.isCssUrl
        ? unescapeCssRef(candidate.raw)
        : candidate.isScriptLiteral
          ? candidate.raw
          : unescapeAttributeRef(candidate.raw);
      if (!/^https?:/i.test(url)) return [];
      try {
        if (!/\.(?:png|jpe?g|gif|webp|mp4|webm)$/i.test(new URL(url).pathname)) return [];
      } catch {
        return [];
      }
      return [{ raw: candidate.raw, url, start: candidate.start, end: candidate.end }];
    })
    .sort((a, b) => b.start - a.start);
}
