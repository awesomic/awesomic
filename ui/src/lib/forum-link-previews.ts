import type { ForumPostKind } from "@/api/forum";
import { instanceUiDefaults } from "@/lib/instance-ui-defaults";

export interface ForumPreviewLink {
  url: string;
  host: string;
  title: string;
  description: string;
  pathLabel: string;
  isStudio: boolean;
  previewUrl: string | null;
}

export type ForumTextSegment = { kind: "text"; text: string } | { kind: "link"; url: string };

// A backtick ends the URL, so a URL quoted in a code span is linked without it.
const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;

function trimTrailingPunctuation(value: string): string {
  return value.replace(/[),.;:!?]+$/g, "");
}

function titleFromHost(host: string): string {
  return host
    .replace(/^www\./, "")
    .split(".")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

const studioHost = instanceUiDefaults.studioOrigin ? new URL(instanceUiDefaults.studioOrigin).hostname : null;

/**
 * The host a Studio share preview lives on: the instance's release host, or — with none configured
 * (self-host) — the app's own host.
 */
function studioShareHost(): string | null {
  return studioHost ?? globalThis.location?.hostname ?? null;
}

/** A link to a Studio itself; previews of other sites stay generic. */
function isAwesomicStudioUrl(url: URL): boolean {
  const { studioLinkHostSuffix, localDevHost } = instanceUiDefaults;
  if (studioHost === null) {
    const appHost = studioShareHost();
    return !!appHost && url.hostname === appHost;
  }
  return (
    url.hostname === studioHost ||
    (studioLinkHostSuffix !== null && url.hostname.endsWith(studioLinkHostSuffix)) ||
    url.hostname === localDevHost
  );
}

function pathLabelForUrl(url: URL): string {
  const sharedFile = url.searchParams.get("file");
  if (sharedFile) return sharedFile.split("/").filter(Boolean).slice(0, 4).join(" / ");
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return url.hostname;
  return segments.slice(0, 3).join(" / ");
}

function isStudioSharePreviewUrl(url: URL): boolean {
  return url.hostname === studioShareHost() && /^\/share\/agent\/[^/]+\/preview$/.test(url.pathname);
}

function titleForStudioUrl(url: URL): string {
  const sharedFile = url.searchParams.get("file");
  if (sharedFile) return sharedFile.split("/").filter(Boolean).at(-1) ?? "Awesomic preview";
  return isStudioSharePreviewUrl(url) ? "Awesomic share" : "Awesomic generation";
}

export function extractForumPreviewLinks(text: string): ForumPreviewLink[] {
  const seen = new Set<string>();
  const links: ForumPreviewLink[] = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    const raw = trimTrailingPunctuation(match[0] ?? "");
    if (!raw || seen.has(raw)) continue;
    try {
      const url = new URL(raw);
      const isStudio = isAwesomicStudioUrl(url);
      seen.add(raw);
      links.push({
        url: raw,
        host: url.hostname,
        title: isStudio ? titleForStudioUrl(url) : titleFromHost(url.hostname),
        description: isStudio
          ? isStudioSharePreviewUrl(url)
            ? "Open the shared generated preview."
            : "Open the generated workspace, preview, files, and task context."
          : `Open ${url.hostname}`,
        pathLabel: pathLabelForUrl(url),
        isStudio,
        previewUrl: isStudioSharePreviewUrl(url) ? raw : null,
      });
    } catch {
      // Ignore partial URL-shaped text; the post body remains the source of truth.
    }
  }
  return links;
}

export function titleFromSharedForumLink(text: string): string | null {
  return extractForumPreviewLinks(text).find((link) => link.previewUrl)?.title ?? null;
}

export function splitForumTextLinks(text: string): ForumTextSegment[] {
  const segments: ForumTextSegment[] = [];
  let cursor = 0;

  for (const match of text.matchAll(URL_PATTERN)) {
    const matched = match[0] ?? "";
    const start = match.index ?? cursor;
    const raw = trimTrailingPunctuation(matched);
    if (!raw) continue;
    const end = start + raw.length;
    if (start > cursor) segments.push({ kind: "text", text: text.slice(cursor, start) });
    try {
      new URL(raw);
      segments.push({ kind: "link", url: raw });
      cursor = end;
    } catch {
      segments.push({ kind: "text", text: matched });
      cursor = start + matched.length;
    }
  }

  if (cursor < text.length) segments.push({ kind: "text", text: text.slice(cursor) });
  return segments.length > 0 ? segments : [{ kind: "text", text }];
}

export function inferForumPostKind(input: { title: string; body: string; attachmentCount?: number }): ForumPostKind {
  const text = `${input.title} ${input.body}`.toLowerCase();
  const hasStudioLink = extractForumPreviewLinks(input.body).some((link) => link.isStudio);
  if (/(^|\W)(bug|broken|crash|crashes|crashed|error|failed|failing|issue|regression|not working)(\W|$)/.test(text)) {
    return "issue";
  }
  if (hasStudioLink || (input.attachmentCount ?? 0) > 0) {
    return "showcase";
  }
  if (text.includes("?") || /(^|\W)(how|what|why|where|when|can i|could i|question)(\W|$)/.test(text)) {
    return "question";
  }
  if (/(^|\W)(showcase|demo|preview|generated|generation)(\W|$)/.test(text)) {
    return "showcase";
  }
  return "request";
}
