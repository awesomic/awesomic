import { previewToolScalar, safeIsArray, safeOwnDataValue } from "./tool-payload-preview";
import { extractDomain, looksLikeHttpUrl, secureFaviconUrl } from "./url-metadata";

export interface BrowseToolPage {
  url: string;
  title: string;
  domain: string | null;
  faviconUrl: string | null;
}

const BROWSE_TOOL_NAMES = new Set(["browse_url", "mcp__browser__browse_url"]);
const BROWSE_URL_MAX_CHARS = 2048;
const BROWSE_TITLE_MAX_CHARS = 180;
const BROWSE_RESULT_HEAD_CHARS = 4096;
const BROWSE_RESULT_MAX_BLOCKS = 50;
const TITLE_HEAD_PATTERN = /^\s*\{\s*"title"\s*:\s*"((?:[^"\\]|\\.)*)"/;

export function browseToolPage(toolName: string, input: unknown, result: unknown): BrowseToolPage | null {
  if (!BROWSE_TOOL_NAMES.has(toolName.toLowerCase())) return null;
  const rawUrl = safeOwnDataValue(input, "url");
  if (typeof rawUrl !== "string" || rawUrl.length > BROWSE_URL_MAX_CHARS || !looksLikeHttpUrl(rawUrl)) return null;
  const url = new URL(rawUrl.trim()).href;
  const domain = extractDomain(url);
  const faviconUrl = secureFaviconUrl(url);
  if (result === undefined) return { url, title: pagePath(url, domain), domain: null, faviconUrl };
  const title = titleFromResult(result);
  if (!title) return { url, title: domain, domain: null, faviconUrl };
  return { url, title, domain, faviconUrl };
}

function pagePath(url: string, domain: string): string {
  const { pathname } = new URL(url);
  const path = pathname.replace(/\/+$/, "");
  return previewToolScalar(`${domain}${path}`, BROWSE_TITLE_MAX_CHARS);
}

function titleFromResult(result: unknown): string | null {
  const text = firstResultText(result);
  if (text === null) return null;
  const match = TITLE_HEAD_PATTERN.exec(text.slice(0, BROWSE_RESULT_HEAD_CHARS));
  if (!match) return null;
  const title = previewToolScalar(decodeJsonString(match[1] ?? ""), BROWSE_TITLE_MAX_CHARS).trim();
  return title || null;
}

function firstResultText(result: unknown): string | null {
  if (typeof result === "string") return result;
  if (safeIsArray(result) !== true) return null;
  const length = safeOwnDataValue(result, "length");
  if (typeof length !== "number") return null;
  for (let index = 0; index < Math.min(length, BROWSE_RESULT_MAX_BLOCKS); index += 1) {
    const block = safeOwnDataValue(result, String(index));
    if (safeOwnDataValue(block, "type") !== "text") continue;
    const text = safeOwnDataValue(block, "text");
    if (typeof text === "string") return text;
  }
  return null;
}

function decodeJsonString(escaped: string): string {
  try {
    const decoded: unknown = JSON.parse(`"${escaped}"`);
    return typeof decoded === "string" ? decoded : escaped;
  } catch {
    return escaped;
  }
}
