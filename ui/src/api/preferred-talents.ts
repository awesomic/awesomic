// Not in the open-source edition. Private source: same path.
//
// Hiring talent is not in this edition: a client has no past talents.

/** A past talent as the "Assign to" picker reads it. */
export type PreferredTalent = {
  id: string;
  name: string;
  avatarUrl: string | null;
  tasksTogether?: number;
  availableNow?: boolean;
};

/** A talent recommended for a task type (the Brief Planner). */
export type RecommendedTalent = {
  id: string;
  name: string;
  avatarUrl: string | null;
  rating: number | null;
  tasksDone: number;
};

export type PreferredTalentsRead = {
  talents: PreferredTalent[];
  recommended?: RecommendedTalent[];
  poolSize?: number;
};

export async function getPreferredTalents(
  _signal?: AbortSignal,
  _taskTypeId?: string | null,
): Promise<PreferredTalentsRead> {
  return { talents: [] };
}
