import type { PgPool } from "@/db/pool.ts";
import type { AuthContext, createAuthMiddleware } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import { createMemoryHandlers } from "./routes/memory.ts";
import { createMemoryTransferHandler } from "./routes/memory-transfer.ts";

interface MemoryHandlerDeps {
  pool: PgPool;
  agentMessageQueue?: Parameters<typeof createMemoryTransferHandler>[1];
  withAuth: ReturnType<typeof createAuthMiddleware>["withAuth"];
}

/** Compose the authenticated Memory endpoints in one boundary. */
export function createServerMemoryHandlers(deps: MemoryHandlerDeps) {
  const memory = createMemoryHandlers(deps.pool);
  const memoryIdOf = (req: Request) => new URL(req.url).pathname.split("/").pop() ?? "";
  return {
    wrappedMemoryList: withErrorHandler(deps.withAuth(memory.list)),
    wrappedMemoryCreate: withErrorHandler(deps.withAuth(memory.create)),
    wrappedMemoryRefreshSettings: withErrorHandler(deps.withAuth(memory.getRefreshSettings)),
    wrappedMemoryRefreshSettingsUpdate: withErrorHandler(deps.withAuth(memory.updateRefreshSettings)),
    wrappedMemoryTransfer: withErrorHandler(
      deps.withAuth(createMemoryTransferHandler(deps.pool, deps.agentMessageQueue)),
    ),
    wrappedMemoryUpdate: withErrorHandler(
      deps.withAuth((req: Request, ctx: AuthContext) => memory.update(req, ctx, memoryIdOf(req))),
    ),
    wrappedMemoryDelete: withErrorHandler(
      deps.withAuth((req: Request, ctx: AuthContext) => memory.remove(req, ctx, memoryIdOf(req))),
    ),
  };
}
