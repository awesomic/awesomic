import type { AgentSessionStore } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";
import type { AuthHandler } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import { createAgentArtifactDiscoveryHandler } from "./routes/agent-artifact-discovery.ts";
import { createAgentSessionPresentationExportHandler } from "./routes/agent-session-presentation-export.ts";

interface ServerAgentArtifactHandlersInput {
  pool: PgPool;
  agentSessionStore?: AgentSessionStore;
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
}

/** Build authenticated handlers for routes that read or export persisted agent artifacts. */
export function createServerAgentArtifactHandlers({
  pool,
  agentSessionStore,
  withAuth,
}: ServerAgentArtifactHandlersInput) {
  if (!agentSessionStore) {
    return {
      v2AgentArtifactDiscoveryHandler: null,
      v2AgentPresentationExportHandler: null,
    };
  }

  const discoverArtifacts = createAgentArtifactDiscoveryHandler(pool, agentSessionStore);
  const v2AgentArtifactDiscoveryHandler = withErrorHandler(
    withAuth((req, ctx) => {
      const match = new URL(req.url).pathname.match(/^\/agent\/sessions\/([0-9a-f-]+)\/artifacts\/discover$/i);
      if (!match) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return discoverArtifacts(req, match[1] ?? "", ctx);
    }),
  );
  const v2AgentPresentationExportHandler = withErrorHandler(
    withAuth(createAgentSessionPresentationExportHandler(pool, agentSessionStore)),
  );

  return { v2AgentArtifactDiscoveryHandler, v2AgentPresentationExportHandler };
}
