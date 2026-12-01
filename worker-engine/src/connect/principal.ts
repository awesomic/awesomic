/** `read`/`chat` reach MCP tools; `instance`/`content:read` belong to an Awesomic instance's Connect grant. */
export type ConnectScope = "read" | "chat" | "instance" | "content:read";

export type ExternalPrincipal = {
  grantId: string;
  kind: "oauth" | "personal_key";
  userId: string;
  teamId: string | null;
  userRole: "user";
  scopes: ReadonlySet<ConnectScope>;
  clientLabel: string;
};

export function externalPrincipal(input: Omit<ExternalPrincipal, "userRole">): ExternalPrincipal {
  return { ...input, userRole: "user" };
}

/** The scopes a personal key may carry (never the instance scopes). */
export function isConnectScope(value: unknown): value is ConnectScope {
  return value === "read" || value === "chat";
}

/** Keep OAuth grants inside both the requested and user-approved scope sets. */
export function intersectScopes(requested: readonly ConnectScope[], allowed: readonly ConnectScope[]): ConnectScope[] {
  return (["read", "chat", "instance", "content:read"] as const).filter(
    (scope) => requested.includes(scope) && allowed.includes(scope),
  );
}
