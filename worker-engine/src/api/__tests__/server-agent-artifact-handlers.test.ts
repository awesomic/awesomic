import { describe, expect, test } from "bun:test";
import type { AgentSessionStore } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";
import type { AuthContext, AuthHandler } from "../middleware/auth.ts";
import { createServerAgentArtifactHandlers } from "../server-agent-artifact-handlers";

const authContext: AuthContext = {
  userId: "user-1",
  email: "user@example.com",
  name: "User",
  userRole: "user",
  sessionToken: "token",
  teamId: null,
  teamName: null,
  teamRole: null,
};

const withAuth = (handler: AuthHandler) => (req: Request) => handler(req, authContext);

describe("createServerAgentArtifactHandlers", () => {
  test("leaves both routes unmounted without an agent session store", () => {
    const handlers = createServerAgentArtifactHandlers({ pool: {} as PgPool, withAuth });
    expect(handlers.v2AgentArtifactDiscoveryHandler).toBeNull();
    expect(handlers.v2AgentPresentationExportHandler).toBeNull();
  });

  test("owns artifact-discovery path parsing before the route handler", async () => {
    const handlers = createServerAgentArtifactHandlers({
      pool: {} as PgPool,
      agentSessionStore: {} as AgentSessionStore,
      withAuth,
    });
    const response = await handlers.v2AgentArtifactDiscoveryHandler?.(new Request("http://local/not-artifacts"));
    expect(response?.status).toBe(404);
    expect(await response?.json()).toEqual({ error: "Not Found", code: "NOT_FOUND" });
  });
});
