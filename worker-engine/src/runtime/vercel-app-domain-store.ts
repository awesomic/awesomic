// Not in the open-source edition. Private source: same path.
// Disposable branded app hosts belong to Vercel app hosting, which this edition never starts: no
// host is ever allocated, so lookups find nothing and retiring is a no-op.
import { EditionUnavailableError } from "../ee/edition-unavailable.ts";

export type VercelAppDomain = any;

export function createVercelAppDomainStore(_pool: unknown) {
  return {
    findByHost: async (_host: string): Promise<VercelAppDomain | null> => null,
    findByTask: async (_taskId: string): Promise<VercelAppDomain | null> => null,
    admit: async (..._args: any[]): Promise<"admitted" | "terminal"> => "terminal",
    findActiveByHost: async (_host: string): Promise<VercelAppDomain | null> => null,
    retire: async (..._args: any[]): Promise<boolean> => false,
    retireProject: async (..._args: any[]): Promise<number> => 0,
    retireTask: async (..._args: any[]): Promise<number> => 0,
    allocateAndActivate: async (..._args: any[]): Promise<never> => {
      throw new EditionUnavailableError("ee-cloud-runtime", "VercelAppDomainStore.allocateAndActivate");
    },
  };
}
