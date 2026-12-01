export interface SkillReadActor {
  readonly userId: string;
  readonly teamId: string | null;
}

export interface SkillReadRecord {
  readonly created_by: string | null;
  readonly owner_team_id: string | null;
  readonly status: string;
  readonly visibility: string;
}

export function canReadSkill(row: SkillReadRecord, actor: SkillReadActor): boolean {
  if (row.created_by === actor.userId) return true;
  if (
    row.owner_team_id &&
    row.owner_team_id === actor.teamId &&
    row.status !== "archived" &&
    row.visibility !== "private"
  ) {
    return true;
  }
  return row.status === "active" && (row.visibility === "public" || row.visibility === "community");
}
