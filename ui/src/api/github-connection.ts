import * as v from "valibot";
import { stashGithubConnectReturnPath } from "@/lib/github-connection-return";
import { request } from "./client";

/**
 * Apps → GitHub → Your GitHub: the signed-in person's own GitHub, connected
 * through the instance's GitHub App.
 */
const GITHUB_CONNECTION_PATH = "/me/github-connection";
const GITHUB_OAUTH_START_PATH = `${GITHUB_CONNECTION_PATH}/oauth/start`;

const GithubConnectionSchema = v.object({
  /** `needs_reconnect`: the stored token can no longer be read; chats run without GitHub until reconnected. */
  status: v.picklist(["connected", "needs_reconnect"]),
  githubLogin: v.string(),
  connectedAt: v.string(),
  updatedAt: v.string(),
});

const GithubConnectionStatusSchema = v.object({
  connection: v.nullable(GithubConnectionSchema),
  /** False when the server has no GitHub App configured: there is nothing to connect to. */
  oauthAvailable: v.boolean(),
  /** GitHub's page for choosing which repositories and organizations the App may reach. */
  installUrl: v.nullable(v.string()),
});

export type GithubConnectionStatus = v.InferOutput<typeof GithubConnectionStatusSchema>;

export function getGithubConnection(): Promise<GithubConnectionStatus> {
  return request<GithubConnectionStatus>(GITHUB_CONNECTION_PATH, { schema: GithubConnectionStatusSchema });
}

/**
 * Leave for GitHub. A top-level navigation, not a fetch: GitHub's consent page
 * has to load in the browser, which then comes back to `returnTo` with a
 * `github=connected|failed` outcome.
 */
export function startGithubOAuth(returnTo: string): void {
  // GitHub's App install hop ends on the App's Setup URL; this brings the person back here after it.
  stashGithubConnectReturnPath(returnTo);
  const apiBase = import.meta.env.VITE_API_URL || "/api";
  const query = new URLSearchParams({ return_to: returnTo }).toString();
  window.location.assign(`${apiBase}${GITHUB_OAUTH_START_PATH}?${query}`);
}

export async function disconnectGithub(): Promise<void> {
  await request(GITHUB_CONNECTION_PATH, { method: "DELETE" });
}
