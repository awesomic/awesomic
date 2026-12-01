import { request } from "./client";

/** `read`/`chat` for MCP apps; the instance pair when a self-hosted Studio connects to Awesomic. */
export type OAuthConsentScope = "read" | "chat" | "instance" | "content:read";

export interface OAuthAuthorizeContext {
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string | null;
  scopes: OAuthConsentScope[];
  resource: string;
  nonce: string;
}

export function getOAuthAuthorizeContext(query: string): Promise<OAuthAuthorizeContext> {
  return request<OAuthAuthorizeContext>(`/connect/oauth/authorize-context${query}`, { retry: false });
}

export function postOAuthConsent(input: {
  nonce: string;
  approved: boolean;
  scopes: OAuthConsentScope[];
}): Promise<{ redirectTo: string }> {
  return request<{ redirectTo: string }>("/connect/oauth/consent", {
    method: "POST",
    body: input,
    retry: false,
  });
}
