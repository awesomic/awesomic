import { posix } from "node:path";
import { isAlias, isMap, isNode, isPair, isScalar, isSeq, parseAllDocuments } from "yaml";
import { z } from "zod";
import { type CapabilityState, REQUIRED_CAPABILITY_IDS } from "../docs-catalog/catalog";
import {
  DOCS_PILOT_CAPABILITIES,
  DOCS_TEMPLATE_KINDS,
  type DocsPilotCapabilityId,
  type DocsTemplateKind,
} from "../docs-catalog/pilot";
import type { PublicCapability, PublicRegistry } from "../docs-catalog/registry";

export const DOCS_PAGE_FRONTMATTER_MAX_BYTES = 4 * 1024;
export const DOCS_PAGE_BODY_MAX_BYTES = 128 * 1024;
export const DOCS_PAGE_SOURCE_MAX_BYTES = 132 * 1024;

export { DOCS_TEMPLATE_KINDS } from "../docs-catalog/pilot";

const SECTION_ORDER_BY_TEMPLATE = {
  concept: ["Outcome", "Conceptual flow", "Expected result", "Recovery", "Caveats", "Last verified"],
  "getting-started": ["Outcome", "Steps", "Expected result", "Recovery", "Caveats", "Last verified"],
  "how-to": ["Outcome", "Steps", "Expected result", "Recovery", "Caveats", "Last verified"],
  "prompt-pattern": ["Outcome", "Pattern", "Example", "Recovery", "Caveats", "Last verified"],
  troubleshooting: ["Outcome", "Symptoms", "Safe checks", "Resolution", "Escalation", "Last verified"],
  reference: ["Outcome", "Reference", "Expected result", "Recovery", "Caveats", "Last verified"],
} as const;

const POLLUTION_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const PAGE_PATH_PATTERN = /^docs-content\/pages\/capabilities\/([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const BIDI_OR_INVALID_TEXT_PATTERN = /[\u202A-\u202E\u2066-\u2069\uFFFD]/u;
const RAW_HTML_PATTERN = /<\/?[A-Za-z!][^>]*>|<!--|-->|<\?|<%/u;
const MEDIA_LINK_PATTERN =
  /\]\([^)]*\.(?:avif|gif|jpe?g|m4v|mov|mp3|mp4|mpeg|ogg|png|svg|webm|webp|wav)(?:[?#][^)]*)?\)/iu;
const DISCLOSURE_PATTERNS: readonly RegExp[] = [
  /TODO\(verify\)/iu,
  /\b(?:Anthropic|Claude|Codex|Cursor|Gemini|OpenAI|OpenRouter)\b/iu,
  /\bVercel\s+Sandbox\b/iu,
  /\bMCP\s+tool\b/iu,
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/iu,
  /\bagent_session\b/iu,
  /\b(?:workspace-sync|site-auto-publish)\b/iu,
  /\bDATABASE_URL\b/u,
  /(?:^|[\s("'`])\/(?:Users|home|private|var)\//mu,
  /\b(?:dev-)?studio\.awesomic\.com\b/iu,
  /\b(?:guarantee|guaranteed|guarantees)\b/iu,
  /(?:^|[\s(])\$\d/u,
  /\b\d+\s*(?:seconds?|minutes?|hours?|days?|weeks?)\b/iu,
];

export type { DocsTemplateKind } from "../docs-catalog/pilot";

export type DocsPageSource = {
  path: string;
  source: string;
};

export type DocsContentSection = {
  heading: string;
  markdown: string;
};

export type ParsedDocsPage = {
  capabilityId: DocsPilotCapabilityId;
  templateKind: DocsTemplateKind;
  title: string;
  summary: string;
  productStatus: PublicCapability["productStatus"];
  publicationState: "reserved";
  canonicalUrl: string;
  rawMarkdownUrl: string;
  prerequisites: string[];
  userFlow: string[];
  states: CapabilityState[];
  relationships: Array<{ type: "inherits" | "related"; capabilityId: string }>;
  sections: DocsContentSection[];
  lastVerified: string;
};

export type DocsContentErrorCode =
  | "SOURCE_TOO_LARGE"
  | "SOURCE_FORMAT_INVALID"
  | "FRONTMATTER_TOO_LARGE"
  | "FRONTMATTER_INVALID"
  | "BODY_TOO_LARGE"
  | "BODY_UNSUPPORTED"
  | "BODY_DISCLOSURE_FORBIDDEN"
  | "BODY_SECTION_INVALID"
  | "LAST_VERIFIED_INVALID"
  | "LINK_UNSAFE"
  | "PAGE_PATH_MISMATCH"
  | "PAGE_CORPUS_COUNT"
  | "CAPABILITY_ID_UNKNOWN"
  | "CAPABILITY_ID_DUPLICATE"
  | "PUBLICATION_STATE_NOT_RESERVED";

export class DocsContentValidationError extends Error {
  readonly code: DocsContentErrorCode;
  readonly sourcePath?: string;

  constructor(code: DocsContentErrorCode, sourcePath?: string) {
    const safeSourcePath = sourcePath && PAGE_PATH_PATTERN.test(sourcePath) ? sourcePath : undefined;
    super(safeSourcePath ? `${code}: ${safeSourcePath}` : code);
    this.name = "DocsContentValidationError";
    this.code = code;
    this.sourcePath = safeSourcePath;
  }
}

const frontmatterSchema = z
  .object({
    capability_id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
    template_kind: z.enum(DOCS_TEMPLATE_KINDS),
  })
  .strict();

type Frontmatter = z.infer<typeof frontmatterSchema>;

function fail(code: DocsContentErrorCode, sourcePath?: string): never {
  throw new DocsContentValidationError(code, sourcePath);
}

function hasForbiddenControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) return true;
    if ((codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a) || codePoint === 0x7f) return true;
  }
  return false;
}

// intentionally duplicated: the page and catalog schemas are independent trust
// boundaries and F1 is not authorized to change the released Phase 0 module.
function inspectYamlNode(node: unknown, invalid: { value: boolean }): void {
  if (node === null || node === undefined || invalid.value) return;
  if (isAlias(node)) {
    invalid.value = true;
    return;
  }
  if (isNode(node) && (node.anchor || node.tag)) {
    invalid.value = true;
    return;
  }
  if (isPair(node)) {
    if (isScalar(node.key)) {
      inspectYamlNode(node.key, invalid);
      const key = String(node.key.value);
      if (key === "<<" || POLLUTION_KEYS.has(key)) {
        invalid.value = true;
        return;
      }
      inspectYamlNode(node.value, invalid);
      return;
    }
    invalid.value = true;
    return;
  }
  if (isMap(node) || isSeq(node)) {
    for (const item of node.items) inspectYamlNode(item, invalid);
  }
}

function splitSource(input: DocsPageSource): { frontmatter: string; body: string } {
  if (Buffer.byteLength(input.source, "utf8") > DOCS_PAGE_SOURCE_MAX_BYTES) {
    fail("SOURCE_TOO_LARGE", input.path);
  }
  if (input.source.startsWith("\uFEFF") || input.source.includes("\r") || !input.source.startsWith("---\n")) {
    fail("SOURCE_FORMAT_INVALID", input.path);
  }
  const closingIndex = input.source.indexOf("\n---\n", 4);
  if (closingIndex < 0) fail("SOURCE_FORMAT_INVALID", input.path);

  const frontmatter = input.source.slice(4, closingIndex);
  const body = input.source.slice(closingIndex + 5);
  if (body.startsWith("---\n")) fail("FRONTMATTER_INVALID", input.path);
  if (Buffer.byteLength(frontmatter, "utf8") > DOCS_PAGE_FRONTMATTER_MAX_BYTES) {
    fail("FRONTMATTER_TOO_LARGE", input.path);
  }
  if (Buffer.byteLength(body, "utf8") > DOCS_PAGE_BODY_MAX_BYTES) {
    fail("BODY_TOO_LARGE", input.path);
  }
  return { frontmatter, body };
}

function parseFrontmatter(source: string, sourcePath: string): Frontmatter {
  const documents = parseAllDocuments(source, {
    merge: false,
    prettyErrors: false,
    strict: true,
    uniqueKeys: true,
  });
  if (documents.length !== 1) fail("FRONTMATTER_INVALID", sourcePath);
  const document = documents[0];
  if (!document || document.errors.length > 0 || document.warnings.length > 0) {
    fail("FRONTMATTER_INVALID", sourcePath);
  }
  const invalidNode = { value: false };
  inspectYamlNode(document.contents, invalidNode);
  if (invalidNode.value) fail("FRONTMATTER_INVALID", sourcePath);

  const parsed = frontmatterSchema.safeParse(document.toJS({ mapAsMap: false, maxAliasCount: 0 }));
  if (!parsed.success) fail("FRONTMATTER_INVALID", sourcePath);
  return parsed.data;
}

function validateExternalLink(value: string): boolean {
  if (!value.startsWith("https://") || value.includes("%") || value.includes("\\")) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.search ||
    parsed.hash ||
    parsed.hostname !== parsed.hostname.toLowerCase() ||
    parsed.hostname === "localhost" ||
    parsed.hostname.includes(":") ||
    /^\d+(?:\.\d+){3}$/u.test(parsed.hostname)
  ) {
    return false;
  }
  const normalizedPath = posix.normalize(parsed.pathname);
  return normalizedPath === parsed.pathname && !parsed.pathname.split("/").includes("..") && parsed.href === value;
}

function validateLink(value: string, allowedInternalLinks: ReadonlySet<string>, sourcePath: string): void {
  if (
    value !== value.trim() ||
    value.length === 0 ||
    hasForbiddenControlCharacter(value) ||
    BIDI_OR_INVALID_TEXT_PATTERN.test(value)
  ) {
    fail("LINK_UNSAFE", sourcePath);
  }
  if (value.startsWith("/")) {
    if (!allowedInternalLinks.has(value)) fail("LINK_UNSAFE", sourcePath);
    return;
  }
  if (!validateExternalLink(value)) fail("LINK_UNSAFE", sourcePath);
}

function validateInlineLinks(markdown: string, allowedInternalLinks: ReadonlySet<string>, sourcePath: string): void {
  let cursor = 0;
  while (cursor < markdown.length) {
    const openLabel = markdown.indexOf("[", cursor);
    if (openLabel < 0) return;
    if (openLabel > 0 && markdown[openLabel - 1] === "!") fail("BODY_UNSUPPORTED", sourcePath);
    const closeLabel = markdown.indexOf("](", openLabel + 1);
    if (closeLabel < 0) fail("BODY_UNSUPPORTED", sourcePath);
    const closeDestination = markdown.indexOf(")", closeLabel + 2);
    if (closeDestination < 0) fail("BODY_UNSUPPORTED", sourcePath);
    const label = markdown.slice(openLabel + 1, closeLabel).trim();
    const destination = markdown.slice(closeLabel + 2, closeDestination);
    if (!label || label.includes("[") || label.includes("]")) fail("BODY_UNSUPPORTED", sourcePath);
    validateLink(destination, allowedInternalLinks, sourcePath);
    cursor = closeDestination + 1;
  }
}

function validateBodySyntax(body: string, allowedInternalLinks: ReadonlySet<string>, sourcePath: string): void {
  if (
    body.trim().length === 0 ||
    hasForbiddenControlCharacter(body) ||
    BIDI_OR_INVALID_TEXT_PATTERN.test(body) ||
    RAW_HTML_PATTERN.test(body) ||
    MEDIA_LINK_PATTERN.test(body)
  ) {
    fail("BODY_UNSUPPORTED", sourcePath);
  }
  validateInlineLinks(body, allowedInternalLinks, sourcePath);
  for (const pattern of DISCLOSURE_PATTERNS) {
    if (pattern.test(body)) fail("BODY_DISCLOSURE_FORBIDDEN", sourcePath);
  }
  for (const line of body.split("\n")) {
    if (
      line.startsWith("```") ||
      line.startsWith("~~~") ||
      line.startsWith(">") ||
      line.startsWith("|") ||
      line === "---" ||
      line === "***" ||
      (/^#{1,6}\s/u.test(line) && !line.startsWith("## "))
    ) {
      fail("BODY_UNSUPPORTED", sourcePath);
    }
  }
}

function parseSections(
  body: string,
  templateKind: DocsTemplateKind,
  allowedInternalLinks: ReadonlySet<string>,
  sourcePath: string,
): { sections: DocsContentSection[]; lastVerified: string } {
  validateBodySyntax(body, allowedInternalLinks, sourcePath);
  const sections: DocsContentSection[] = [];
  let currentHeading: string | undefined;
  let currentLines: string[] = [];

  const flush = (): void => {
    if (!currentHeading) {
      if (currentLines.some((line) => line.trim().length > 0)) fail("BODY_SECTION_INVALID", sourcePath);
      currentLines = [];
      return;
    }
    const markdown = currentLines.join("\n").trim();
    if (!markdown) fail("BODY_SECTION_INVALID", sourcePath);
    sections.push({ heading: currentHeading, markdown });
    currentLines = [];
  };

  for (const line of body.split("\n")) {
    if (line.startsWith("## ")) {
      flush();
      currentHeading = line.slice(3).trim();
      continue;
    }
    currentLines.push(line);
  }
  flush();

  const expectedHeadings = [...SECTION_ORDER_BY_TEMPLATE[templateKind]];
  if (
    sections.length !== expectedHeadings.length ||
    sections.some((section, index) => section.heading !== expectedHeadings[index])
  ) {
    fail("BODY_SECTION_INVALID", sourcePath);
  }
  const lastVerifiedSection = sections[sections.length - 1];
  if (!lastVerifiedSection || !ISO_DATE_PATTERN.test(lastVerifiedSection.markdown)) {
    fail("LAST_VERIFIED_INVALID", sourcePath);
  }
  const timestamp = Date.parse(`${lastVerifiedSection.markdown}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== lastVerifiedSection.markdown) {
    fail("LAST_VERIFIED_INVALID", sourcePath);
  }
  return { sections, lastVerified: lastVerifiedSection.markdown };
}

function requiredCapabilityId(value: string, sourcePath: string): DocsPilotCapabilityId {
  if (!REQUIRED_CAPABILITY_IDS.includes(value as DocsPilotCapabilityId)) {
    fail("CAPABILITY_ID_UNKNOWN", sourcePath);
  }
  return value as DocsPilotCapabilityId;
}

function buildAllowedInternalLinks(registry: PublicRegistry): Set<string> {
  const links = new Set<string>();
  for (const capability of registry.capabilities) {
    if (!REQUIRED_CAPABILITY_IDS.includes(capability.id as DocsPilotCapabilityId)) continue;
    links.add(capability.publicUrl);
    links.add(`/docs/raw/capabilities/${capability.id}.md`);
  }
  return links;
}

function joinPage(
  input: DocsPageSource,
  registryById: ReadonlyMap<string, PublicCapability>,
  allowedInternalLinks: ReadonlySet<string>,
): ParsedDocsPage {
  const { frontmatter, body } = splitSource(input);
  const parsedFrontmatter = parseFrontmatter(frontmatter, input.path);
  const capabilityId = requiredCapabilityId(parsedFrontmatter.capability_id, input.path);
  const pathMatch = PAGE_PATH_PATTERN.exec(input.path);
  if (!pathMatch || pathMatch[1] !== capabilityId) fail("PAGE_PATH_MISMATCH", input.path);
  const pilotContract = DOCS_PILOT_CAPABILITIES.find(({ id }) => id === capabilityId);
  if (!pilotContract || parsedFrontmatter.template_kind !== pilotContract.templateKind) {
    fail("FRONTMATTER_INVALID", input.path);
  }

  const capability = registryById.get(capabilityId);
  if (!capability) fail("CAPABILITY_ID_UNKNOWN", input.path);
  if (capability.publicationState !== "reserved") fail("PUBLICATION_STATE_NOT_RESERVED", input.path);
  if (capability.publicUrl !== `/docs/capabilities/${capabilityId}`) fail("CAPABILITY_ID_UNKNOWN", input.path);

  const { sections, lastVerified } = parseSections(
    body,
    parsedFrontmatter.template_kind,
    allowedInternalLinks,
    input.path,
  );
  return {
    capabilityId,
    templateKind: parsedFrontmatter.template_kind,
    title: capability.title,
    summary: capability.summary,
    productStatus: capability.productStatus,
    publicationState: "reserved",
    canonicalUrl: capability.publicUrl,
    rawMarkdownUrl: `/docs/raw/capabilities/${capabilityId}.md`,
    prerequisites: [...capability.prerequisites],
    userFlow: [...capability.userFlow],
    states: capability.states.map((state) => ({ ...state })),
    relationships: capability.relationships.map((relationship) => ({ ...relationship })),
    sections,
    lastVerified,
  };
}

/**
 * The open-source export deletes edition strip blocks (a begin and an end HTML-comment marker line,
 * editions guide) from docs pages. Privately the marker lines alone are dropped here, before the
 * raw-HTML check, so the lines between them still render; any other HTML comment is still refused.
 */
// `\x2d` keeps this file free of a literal marker, which the export would reject as malformed.
const EDITION_MARKER_LINE = /^<!-- oss:strip\x2d(?:begin [a-z][a-z0-9-]*|end) -->\n/gmu;

export function withoutEditionMarkers(source: string): string {
  return source.replace(EDITION_MARKER_LINE, "");
}

export function parseDocsContentSources(
  sources: readonly DocsPageSource[],
  registry: PublicRegistry,
): ParsedDocsPage[] {
  if (sources.length !== REQUIRED_CAPABILITY_IDS.length) fail("PAGE_CORPUS_COUNT");
  const registryById = new Map(registry.capabilities.map((capability) => [capability.id, capability]));
  const allowedInternalLinks = buildAllowedInternalLinks(registry);
  const seen = new Set<string>();
  const pages = sources.map((source) => {
    const page = joinPage(
      { ...source, source: withoutEditionMarkers(source.source) },
      registryById,
      allowedInternalLinks,
    );
    if (seen.has(page.capabilityId)) fail("CAPABILITY_ID_DUPLICATE", source.path);
    seen.add(page.capabilityId);
    return page;
  });
  if (REQUIRED_CAPABILITY_IDS.some((id) => !seen.has(id))) fail("PAGE_CORPUS_COUNT");
  return pages.sort((left, right) =>
    left.capabilityId < right.capabilityId ? -1 : left.capabilityId > right.capabilityId ? 1 : 0,
  );
}
