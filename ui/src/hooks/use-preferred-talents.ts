// Not in the open-source edition. Private source: same path.
//
// Hiring talent is not in this edition: the "Assign to" picker never reads past talents.

import type { PreferredTalentsRead } from "../api/preferred-talents";

export type PreferredTalents = PreferredTalentsRead;

export interface PreferredTalentsResult {
  data: PreferredTalents | undefined;
  isSuccess: boolean;
  settled: boolean;
  refetch: () => Promise<void>;
}

export function usePreferredTalents(_enabled: boolean, _taskTypeId: string | null = null): PreferredTalentsResult {
  return { data: undefined, isSuccess: false, settled: true, refetch: async () => {} };
}
