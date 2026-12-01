// Not in the open-source edition. Private source: same path.
// Project VMs are Vercel sandboxes, which this edition never creates: the hourly pass finds none,
// and retire hooks have nothing to retire.

import { EditionUnavailableError } from "../ee/edition-unavailable.ts";
import type { FilesMirrorRefreshResult } from "../queue/turn-workspace-export.ts";

/** Mirrors the private signature so core's project-computer move compiles here; the handle is the edition's VM handle. */
export interface ProjectVmMoveRetireOptions {
  lockLost: () => boolean;
  refresh: (projectId: string, handle: unknown) => Promise<FilesMirrorRefreshResult>;
}

export type ProjectVmRetire = (
  projectId: string,
  expectedSessionId: string | null,
  move?: ProjectVmMoveRetireOptions,
) => Promise<FilesMirrorRefreshResult | null | undefined>;

export function configureProjectVmRetire(_hook: ProjectVmRetire | null): void {}

export function defaultProjectVmReaperDeps(_pool: {
  query(sql: string, params?: unknown[]): Promise<unknown>;
  connect(): Promise<unknown>;
}): Record<string, never> {
  return {};
}

export async function runProjectVmReapPass(_deps: unknown, _nowMs: number) {
  return { destroy: [] as string[], deferred: 0, refused: false, reaped: 0, busy: 0, failed: 0 };
}

export async function retireProjectVmIfFree(..._args: any[]): Promise<"destroyed" | "busy" | "failed"> {
  throw new EditionUnavailableError("ee-cloud-runtime", "retireProjectVmIfFree");
}

/** No project VM exists in this edition, so a retire-after-refresh has nothing to destroy and no mirror result. */
export async function destroyProjectVmAfterRefresh(..._args: any[]): Promise<null> {
  return null;
}
