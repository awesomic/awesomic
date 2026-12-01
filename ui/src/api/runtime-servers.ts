// Not in the open-source edition. Private source: same path.
// Paid runtime servers are not here: with no servers there is nothing billable or in transition.
// Only the admin servers page (hidden with the admin) reads the list.
import { EditionUnavailableError } from "@/ee/edition-unavailable";

export type RuntimeServer = any;
export type AdminRuntimeServer = any;
/** The two fields the kept dev-server link helper reads. */
export interface RuntimeServerApp {
  publicUrl?: string | null | undefined;
  publicState?: string | null | undefined;
  [key: string]: any;
}
export type RuntimeServerStatus = string;

/** Read by the kept dev-server helpers (`lib/runtime-server-app.ts`); no server is ever in transition. */
export const RUNTIME_TRANSITIONAL_STATUSES: readonly RuntimeServerStatus[] = [];

export const RUNTIME_BILLABLE_STATUSES: readonly string[] = [];

export async function listAdminRuntimeServers(..._args: unknown[]): Promise<{ servers: AdminRuntimeServer[] }> {
  throw new EditionUnavailableError("ee-cloud-runtime", "listAdminRuntimeServers");
}
