const KNOWN_AGENT_TOOL_LOGOS: Record<string, string> = {
  figma: "https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/figma.svg",
  github: "https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/github.svg",
  slack: "https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/slack.svg",
  "video-studio": "/awesomic-symbol.svg",
};

const LOGO_METADATA_KEYS = ["logoUrl", "logo_url", "iconUrl", "icon_url", "avatarUrl", "avatar_url"];

export interface AgentToolLogoInput {
  slug: string;
  displayName: string;
  sourceUrl?: string | null;
  sourceRepo?: string | null;
  registryMetadata?: Record<string, unknown> | null;
}

export interface AgentToolLogo {
  src: string | null;
  alt: string;
  fallback: string;
}

export function resolveAgentToolLogo(tool: AgentToolLogoInput): AgentToolLogo {
  const alt = `${tool.displayName} logo`;
  const fallback = initialsForDisplayName(tool.displayName);
  const knownLogo = KNOWN_AGENT_TOOL_LOGOS[tool.slug.toLowerCase()];
  if (knownLogo) return { src: knownLogo, alt, fallback };

  const metadataLogo = logoFromMetadata(tool.registryMetadata);
  if (metadataLogo) return { src: metadataLogo, alt, fallback };

  const favicon = faviconFromUrl(tool.sourceUrl ?? tool.sourceRepo ?? null);
  return { src: favicon, alt, fallback };
}

/** An MCP app's registry icon: a raw API path as is (AppLogo resolves it once), else an https URL. */
export function resolveMcpLogoUrl(registryMetadata: Record<string, unknown>): string | null {
  for (const key of ["iconUrl", "icon_url", "icon", "logoUrl", "logo_url", "logo"]) {
    const value = registryMetadata[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    // Raw API path: AppLogo resolves it once (resolving here too made `/api/api/…`).
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
    const safeLogoUrl = safeHttpsUrl(trimmed);
    if (safeLogoUrl) return safeLogoUrl;
  }
  return null;
}

/**
 * An MCP app's logo: its registry icon first (a raw API path AppLogo resolves itself), then the
 * known first-party logo / source favicon; AppLogo falls back to initials. Signed out there is no
 * team copy, so only the slug and name are known.
 */
export function mcpServerLogoUrl(
  app: Pick<AgentToolLogoInput, "slug" | "displayName" | "sourceUrl" | "sourceRepo" | "registryMetadata">,
): string {
  const registryLogoUrl = resolveMcpLogoUrl(app.registryMetadata ?? {});
  const fallbackLogoUrl =
    resolveAgentToolLogo({
      slug: app.slug,
      displayName: app.displayName,
      sourceUrl: app.sourceUrl ?? null,
      sourceRepo: app.sourceRepo ?? null,
    }).src ?? "";
  // A first-party logo shipped in ui/public must not be routed through the API base by AppLogo.
  return (
    registryLogoUrl ??
    (fallbackLogoUrl.startsWith("/") && typeof window !== "undefined"
      ? `${window.location.origin}${fallbackLogoUrl}`
      : fallbackLogoUrl)
  );
}

function logoFromMetadata(metadata?: Record<string, unknown> | null): string | null {
  if (!metadata) return null;
  for (const key of LOGO_METADATA_KEYS) {
    const value = metadata[key];
    if (typeof value !== "string") continue;
    const logoUrl = safeHttpsUrl(value);
    if (logoUrl) return logoUrl;
  }
  return null;
}

function faviconFromUrl(value: string | null): string | null {
  const safeUrl = safeHttpsUrl(value);
  if (!safeUrl) return null;
  const url = new URL(safeUrl);
  const origin = `${url.protocol}//${url.host}`;
  return `https://www.google.com/s2/favicons?domain_url=${encodeURIComponent(origin)}&sz=64`;
}

function safeHttpsUrl(value?: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function initialsForDisplayName(value: string): string {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  const initials = parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
  return initials || "?";
}
