// Not in the open-source edition. Private source: same path.
// Shared project VMs are Vercel sandboxes, which this edition never creates. The worker builds the
// lease manager at boot and re-arms idle timers on start: with no VMs both are no-ops.
import { EditionUnavailableError } from "../ee/edition-unavailable.ts";

/** The fields core reads from a VM usage report. */
export interface ProjectVmUsage {
  sessionId: string;
  taskId: string;
  userId: string;
  generation: number;
  acq: { sandboxName: string; [key: string]: any };
  runningMs: number;
  activeCpuMs: number | null;
  memoryGb: number;
}

/** The stub's lease surface; any other member stays loosely typed. */
export type ProjectVmLeases = ReturnType<typeof createProjectVmLeases> & { [key: string]: any };

function unavailable(symbol: string): never {
  throw new EditionUnavailableError("ee-cloud-runtime", `ProjectVmLeases.${symbol}`);
}

export function createProjectVmLeases(_options: {
  lockPool: { connect(): Promise<unknown> };
  db: { query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> };
  onTurnFinished?: (usage: ProjectVmUsage) => void;
  onIdleTail?: (usage: ProjectVmUsage) => void;
  [key: string]: any;
}) {
  return {
    rearmRunning: async (): Promise<number> => 0,
    shutdown: async (): Promise<void> => {},
    hasAttachedTurn: (_projectId: string): boolean => false,
    managerFor: (..._args: any[]): any => unavailable("managerFor"),
    attach: async (_input: Record<string, any>, ..._rest: any[]): Promise<any> => unavailable("attach"),
    detachFailedPreTurn: async (..._args: any[]): Promise<any> => unavailable("detachFailedPreTurn"),
    retire: async (..._args: any[]): Promise<any> => unavailable("retire"),
    openNonTurn: async (..._args: any[]): Promise<any> => unavailable("openNonTurn"),
    openBrowser: async (_input: { projectId: string; signal?: AbortSignal; ifAwake?: boolean }): Promise<any> =>
      unavailable("openBrowser"),
    // The browser runtime binds its hold at boot; with no VMs there is nothing to hold.
    bindBrowserHold: (_hold: unknown): void => {},
  };
}
