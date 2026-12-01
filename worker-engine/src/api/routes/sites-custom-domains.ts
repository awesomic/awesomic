// Not in the open-source edition. Private source: same path.
// No custom domains here: every custom-domain action answers the 4xx the private lifecycle gives on
// a server without Cloudflare, so a site keeps only its free subdomain. With no custom domain ever
// connected, account deletion has nothing registered to clean up.
import type { resolveTxt } from "node:dns/promises";
import type { PoolClient } from "pg";
import { ValidationError } from "../../shared/errors.ts";

export interface CustomDomainDns {
  resolveTxt: typeof resolveTxt;
}

function unavailable(): never {
  throw new ValidationError("Custom domains are not available on this server.");
}

export async function hasOwnershipProof(
  _domain: { id: string; hostname: string; status: string },
  _dns: CustomDomainDns,
  _customHostnames: unknown,
): Promise<boolean> {
  return false;
}

export function createCustomDomainLifecycle(_options: {
  pool: unknown;
  customHostnames: unknown;
  dns: CustomDomainDns;
}) {
  return {
    requireCustomHostnames: unavailable,
    activate: async (_target: unknown): Promise<never> => unavailable(),
    remove: async (_target: unknown): Promise<never> => unavailable(),
  };
}

/** The hostname lock account deletion takes before it looks at a custom domain (none exist here). */
export async function withHostnameLock<T>(
  pool: { connect(): Promise<PoolClient> },
  hostname: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('site-custom-domain:' || $1, 0))`, [
      hostname.toLowerCase(),
    ]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Domain moves between projects are an admin action this edition does not have. */
export function createCustomDomainTransfers(_pool: unknown) {
  return {
    previewTransfer: async (_input: unknown): Promise<never> => unavailable(),
    transfer: async (_input: unknown): Promise<never> => unavailable(),
  };
}
