export const FIGMA_OAUTH_READ_SCOPES = ["file_content:read", "file_metadata:read", "current_user:read"] as const;
const DEPRECATED_FIGMA_OAUTH_SCOPES = new Set(["files:read", "file_read"]);
// Figma rejects authorize URLs that ask for scopes outside the app config.
const APP_CONFIGURED_FIGMA_OAUTH_SCOPES = new Set<string>(FIGMA_OAUTH_READ_SCOPES);

export function resolveFigmaOAuthAuthorizeScopes(raw = process.env.FIGMA_OAUTH_SCOPES): string[] {
  const scopes = parseFigmaOAuthScopes(raw);

  const normalized = new Set<string>(FIGMA_OAUTH_READ_SCOPES);
  for (const scope of scopes) {
    if (DEPRECATED_FIGMA_OAUTH_SCOPES.has(scope)) {
      for (const replacement of FIGMA_OAUTH_READ_SCOPES) normalized.add(replacement);
      continue;
    }
    if (APP_CONFIGURED_FIGMA_OAUTH_SCOPES.has(scope)) normalized.add(scope);
  }
  return [...normalized];
}

export function formatFigmaOAuthAuthorizeScopes(raw = process.env.FIGMA_OAUTH_SCOPES): string {
  return resolveFigmaOAuthAuthorizeScopes(raw).join(",");
}

export function parseFigmaOAuthScopes(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(/[,\s]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
}
