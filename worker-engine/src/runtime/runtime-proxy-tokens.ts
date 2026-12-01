/**
 * Per-audience DB-backed proxy tokens for a DigitalOcean runtime turn.
 *
 * The stateless `sbx_` proxy token (sandbox/proxy/tokens.ts) is fine for
 * ephemeral Vercel microVMs but wrong for persistent Droplets: code inside the
 * user-controlled server can read it from process env, and it cannot be
 * revoked when the server is suspended / deleted / billing-terminated. Runtime
 * tokens fail closed on all of those (verify joins runtime_servers and rejects
 * blocked statuses; revokeForServer nukes the rest), so a DO turn mints one
 * token per broker audience here and revokes the set when the turn ends.
 *
 * da545b98f3 deliberately excluded Browser while runtime tokens were
 * server-scoped for 24 hours. Browser is admitted now only because its row is
 * bound to the accepted session + turn, the broker requires that turn to be
 * the running session's newest user message and matches the session project's
 * active runtime attachment, and this complete id set is revoked at turn end.
 */

import { PROJECT_VM_SESSION_CEILING_MS } from "@/sandbox/timeout-deadline.ts";
import type { IssuedRuntimeToken, RuntimeTokenStore } from "./runtime-token-store.ts";
import {
  RUNTIME_TOKEN_AUDIENCE_APP_RUNTIME,
  RUNTIME_TOKEN_AUDIENCE_BROWSER_BROWSE,
  RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC,
  RUNTIME_TOKEN_AUDIENCE_LLM_CURSOR,
  RUNTIME_TOKEN_AUDIENCE_LLM_OPENAI,
  RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER,
  RUNTIME_TOKEN_AUDIENCE_MEMORY,
  RUNTIME_TOKEN_AUDIENCE_OPENROUTER_IMAGE,
  RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION,
  RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT,
  RUNTIME_TOKEN_AUDIENCE_STUDIO_TOOLS,
  RUNTIME_TOKEN_AUDIENCE_TEMPLATES_RAG,
  RUNTIME_TOKEN_AUDIENCE_TRANSFER,
  RUNTIME_TOKEN_AUDIENCE_VIDEO_STUDIO,
} from "./runtime-wire.ts";

/**
 * The 24-hour session ceiling, like the `sbx_` TOKEN_TTL_MS, is only the row's
 * expiry backstop. Browser enforces the DB-derived in-flight turn at each call;
 * turn-end revoke and the runtime-server status check independently fail closed.
 */
export const RUNTIME_PROXY_TOKEN_TTL_MS = PROJECT_VM_SESSION_CEILING_MS;

/** One plaintext token per broker endpoint the in-server agent talks to. */
export interface RuntimeProxyTokens {
  /**
   * Independently carried session identity for rt_ broker requests. It is not
   * decoded from any token and is absent only on legacy/stateless fixtures.
   */
  sessionId?: string;
  /** Accepted user-message identity: signed into `sbx_`, persisted on runner `rt_` rows. */
  turnId?: string;
  /**
   * Browser broker authority: signed `sbx_` on Vercel, exact-turn and
   * exact-server-bound `rt_` on runners.
   */
  browser?: string;
  llmOpenai: string;
  llmAnthropic: string;
  /** cursor-agent → host /proxy/cursor (real CURSOR_API_KEY stays host-side). */
  llmCursor: string;
  /** OpenCode/OpenRouter text inference → host /proxy/llm-openrouter. */
  llmOpenrouter: string;
  /** Image/video generation only → host /proxy/openrouter. */
  openrouterImage: string;
  templatesRag: string;
  /** One-shot prepare/commit filesystem mutation protocol; never use for public project-file actions. */
  projectFilesMutation?: string;
  /** Current-session site mutations, independently revocable from project-file mutation authority. */
  siteManagement?: string;
  videoStudio: string;
  appRuntime: string;
  memory?: string;
  transfer?: string;
  /**
   * Host-served schedule/ask-user/skills MCP token: a stateless `sbx_` on
   * Vercel, a turn-bound `rt_` on DigitalOcean. Absent only on legacy fixtures,
   * where those servers are dropped with a typed reason.
   */
  studioTools?: string;
}

export interface IssuedRuntimeProxyTokens {
  tokens: RuntimeProxyTokens;
  /** runtime_tokens ids — pass to revokeRuntimeProxyTokens at turn end. */
  ids: string[];
  /** Exact database row behind the derived Cursor JWT issuer. */
  llmCursorId: string;
}

export interface IssueRuntimeProxyTokensInput {
  teamId: string;
  serverId: string;
  projectId?: string | null;
  sessionId: string;
  /** Exact accepted user message whose scoped tools receive these tokens. */
  turnId: string;
}

export async function issueRuntimeProxyTokens(
  store: RuntimeTokenStore,
  input: IssueRuntimeProxyTokensInput,
): Promise<IssuedRuntimeProxyTokens> {
  const issueOne = (audience: Parameters<RuntimeTokenStore["issue"]>[0]["audience"]): Promise<IssuedRuntimeToken> =>
    store.issue({
      audience,
      teamId: input.teamId,
      serverId: input.serverId,
      projectId: input.projectId ?? null,
      sessionId: input.sessionId ?? null,
      // Brokers that act as the turn's author read it from the token row's turn.
      // Project files reach the broker on both the templates.rag (reads) and the
      // project.files.mutation (writes) audiences.
      turnId:
        audience === RUNTIME_TOKEN_AUDIENCE_TEMPLATES_RAG ||
        audience === RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION ||
        audience === RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT ||
        audience === RUNTIME_TOKEN_AUDIENCE_MEMORY ||
        audience === RUNTIME_TOKEN_AUDIENCE_TRANSFER ||
        audience === RUNTIME_TOKEN_AUDIENCE_STUDIO_TOOLS ||
        audience === RUNTIME_TOKEN_AUDIENCE_BROWSER_BROWSE ||
        audience === RUNTIME_TOKEN_AUDIENCE_LLM_OPENAI ||
        audience === RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC ||
        audience === RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER ||
        audience === RUNTIME_TOKEN_AUDIENCE_LLM_CURSOR
          ? input.turnId
          : null,
      ttlMs: RUNTIME_PROXY_TOKEN_TTL_MS,
    });
  const [
    llmOpenai,
    llmAnthropic,
    llmCursor,
    llmOpenrouter,
    openrouterImage,
    templatesRag,
    projectFilesMutation,
    siteManagement,
    videoStudio,
    appRuntime,
    memory,
    transfer,
    studioTools,
    browser,
  ] = await Promise.all([
    issueOne(RUNTIME_TOKEN_AUDIENCE_LLM_OPENAI),
    issueOne(RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC),
    issueOne(RUNTIME_TOKEN_AUDIENCE_LLM_CURSOR),
    issueOne(RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER),
    issueOne(RUNTIME_TOKEN_AUDIENCE_OPENROUTER_IMAGE),
    issueOne(RUNTIME_TOKEN_AUDIENCE_TEMPLATES_RAG),
    issueOne(RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION),
    issueOne(RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT),
    issueOne(RUNTIME_TOKEN_AUDIENCE_VIDEO_STUDIO),
    issueOne(RUNTIME_TOKEN_AUDIENCE_APP_RUNTIME),
    issueOne(RUNTIME_TOKEN_AUDIENCE_MEMORY),
    issueOne(RUNTIME_TOKEN_AUDIENCE_TRANSFER),
    issueOne(RUNTIME_TOKEN_AUDIENCE_STUDIO_TOOLS),
    issueOne(RUNTIME_TOKEN_AUDIENCE_BROWSER_BROWSE),
  ]);
  return {
    tokens: {
      sessionId: input.sessionId,
      turnId: input.turnId,
      llmOpenai: llmOpenai.token,
      llmAnthropic: llmAnthropic.token,
      llmCursor: llmCursor.token,
      llmOpenrouter: llmOpenrouter.token,
      openrouterImage: openrouterImage.token,
      templatesRag: templatesRag.token,
      projectFilesMutation: projectFilesMutation.token,
      siteManagement: siteManagement.token,
      videoStudio: videoStudio.token,
      appRuntime: appRuntime.token,
      memory: memory.token,
      transfer: transfer.token,
      studioTools: studioTools.token,
      browser: browser.token,
    },
    ids: [
      llmOpenai.id,
      llmAnthropic.id,
      llmCursor.id,
      llmOpenrouter.id,
      openrouterImage.id,
      templatesRag.id,
      projectFilesMutation.id,
      siteManagement.id,
      videoStudio.id,
      appRuntime.id,
      memory.id,
      transfer.id,
      studioTools.id,
      browser.id,
    ],
    llmCursorId: llmCursor.id,
  };
}

/**
 * Turn-end revoke: attempts EVERY id even when some fail (one failed revoke must
 * not keep the rest alive), then throws an aggregate so the caller can log the
 * degradation — a silently-skipped revoke leaves a Droplet-readable token valid
 * for the rest of its TTL with no operator signal.
 */
export async function revokeRuntimeProxyTokens(store: RuntimeTokenStore, ids: string[]): Promise<void> {
  const results = await Promise.allSettled(ids.map((id) => store.revoke(id)));
  const failed = results.flatMap((r, i) => (r.status === "rejected" ? [`${ids[i]}: ${String(r.reason)}`] : []));
  if (failed.length > 0) {
    throw new Error(`failed to revoke ${failed.length}/${ids.length} runtime proxy tokens — ${failed.join("; ")}`);
  }
}
