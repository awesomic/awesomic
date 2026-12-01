import type { PgPool } from "@/db/pool.ts";
import { UnauthorizedError } from "@/shared/errors.ts";
import type { ExternalPrincipal } from "./principal.ts";
import { authenticateToken } from "./store.ts";
import { isConnectToken } from "./tokens.ts";

export async function authenticateConnectBearer(
  pool: PgPool,
  req: Request,
  resource: string,
): Promise<ExternalPrincipal> {
  const header = req.headers.get("Authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!isConnectToken(token)) throw new UnauthorizedError("Connect bearer required");
  const principal = await authenticateToken(pool, token, resource);
  if (!principal) throw new UnauthorizedError("Invalid or revoked connect token");
  return principal;
}
