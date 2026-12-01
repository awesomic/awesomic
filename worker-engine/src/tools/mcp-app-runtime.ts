/**
 * MCP App Runtime server — the Studio host entrypoint.
 *
 * Same tools as the standalone bundle (mcp-app-runtime-client.ts), plus the
 * in-process fallback the host alone can serve: it opens the Studio database and
 * runs the App panel dev-server lifecycle directly. Runtimes without that
 * database load the bundle built from mcp-app-runtime-client.ts instead, so the
 * worker graph imported here never reaches them.
 */

import pg from "pg";
import { createAppRuntimeHandlers } from "@/agent/capabilities/app-runtime-tool.ts";
import { type AgentSession, createAgentSessionStore } from "@/agent/session.ts";
import { withVercelAppTaskLock } from "@/api/routes/vercel-app-task-lock.ts";
import type { PgPool } from "@/db/pool.ts";
import { createDevServerOperationLockPool } from "@/runtime/dev-server-operation-lock-pool.ts";
import { createRuntimeServerStore } from "@/runtime/runtime-server-store.ts";
import { RuntimeTokenCache } from "@/runtime/runtime-token-cache.ts";
import { createRuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import {
  type AppRuntimeToolHandlers,
  appRuntimeToolText,
  remoteAppRuntimeHandlers,
  serveAppRuntimeMcp,
} from "./mcp-app-runtime-client.ts";

const { Pool } = pg;

let pool: PgPool | null = null;
let operationLockPool: PgPool | null = null;

function getPool(): PgPool {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required for app_runtime tools");
  pool ??= new Pool({
    connectionString: databaseUrl,
    max: 2,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 5_000,
  });
  return pool;
}

function getOperationLockPool(): PgPool {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required for app_runtime tools");
  operationLockPool ??= createDevServerOperationLockPool(databaseUrl, 1);
  return operationLockPool;
}

async function appRuntimeHandlers(): Promise<AppRuntimeToolHandlers> {
  // Precedence: (a) broker client and (b) unsupported shim, exactly as the
  // standalone bundle resolves them; (c) host in-process (the MCP runs on the
  // worker itself).
  const remote = remoteAppRuntimeHandlers();
  if (remote) return remote;

  const sessionId = process.env.SOMIC_SESSION_ID;
  if (!sessionId) throw new Error("SOMIC_SESSION_ID is required for app_runtime tools");
  const db = getPool();
  const store = createAgentSessionStore(db);
  const session = await store.getById(sessionId);
  if (!session) throw new Error(`agent session ${sessionId} not found`);
  const tokenStore = createRuntimeTokenStore(db);
  const handlers = createAppRuntimeHandlers(
    {
      pool: db,
      store,
      runtimeDeps: {
        runtimeServerStore: createRuntimeServerStore(db, { operationLockPool: getOperationLockPool() }),
        runtimeTokenStore: tokenStore,
        runtimeTokenCache: new RuntimeTokenCache(tokenStore),
        runtimeRunnerTransport: { fetch },
        withVercelAppTaskLock: (taskId, operation) =>
          withVercelAppTaskLock({ pool: getOperationLockPool(), taskId, operation }),
      },
      origin: process.env.APP_RUNTIME_ORIGIN ?? process.env.SANDBOX_PROXY_PUBLIC_BASE_URL,
    },
    session as AgentSession,
  );
  return {
    ...handlers,
    provision: async () =>
      appRuntimeToolText(
        { error: "Runtime provisioning is available only through an authenticated DigitalOcean broker." },
        true,
      ),
  };
}

if (import.meta.main) {
  process.once("SIGINT", () => {
    void pool?.end().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void pool?.end().finally(() => process.exit(0));
  });
  serveAppRuntimeMcp(appRuntimeHandlers);
}
