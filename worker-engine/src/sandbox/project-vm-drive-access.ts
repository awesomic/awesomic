// Not in the open-source edition. Private source: same path.
// The project Drive on a Vercel VM is not here. The worker still binds it at boot; no host project
// is ever on a Drive, so a call through it is a loud failure.
import { EditionUnavailableError } from "../ee/edition-unavailable.ts";

export type ProjectVmDriveAccess = any;

export function createProjectVmDriveAccess(_input: {
  leases: unknown;
  db: { query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> };
}): ProjectVmDriveAccess {
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "then" || typeof property === "symbol") return undefined;
        return () => {
          throw new EditionUnavailableError("ee-cloud-runtime", `ProjectVmDriveAccess.${property}`);
        };
      },
    },
  );
}

/** No project VM here; a caller that asks anyway fails loudly. */
export function projectVmDriveRoot(_projectId: string): string {
  throw new EditionUnavailableError("ee-cloud-runtime", "projectVmDriveRoot");
}
