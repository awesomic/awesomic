const PUBLIC_CONNECT_PATHS = new Set([
  "/mcp",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
  "/connect/oauth/register",
  "/connect/oauth/token",
  "/connect/oauth/revoke",
]);

export function isConnectPublicPath(pathname: string): boolean {
  return PUBLIC_CONNECT_PATHS.has(pathname);
}
