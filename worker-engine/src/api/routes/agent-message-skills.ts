import { bindPromptSkillSnapshots } from "@/agent/prompt-skill-bindings.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, ValidationError } from "@/shared/index.ts";
import type { PromptSkillPayload } from "@/shared/types/events.ts";
import { canReadSkill } from "@/skills/skill-access.ts";

const MAX_SELECTED_SKILLS = 10;

export interface AgentMessageSkillPlacement {
  skillId: string;
  versionId?: string;
  insertAt: number;
}

interface AgentMessageSkillSelection {
  skillIds: string[];
  skillPlacements: AgentMessageSkillPlacement[];
}

interface PromptSkillRow {
  id: string;
  slug: string;
  name: string;
  kind: "skill" | "prompt";
  source_kind: string;
  latest_version_id: string | null;
  created_by: string | null;
  owner_team_id: string | null;
  status: string;
  visibility: string;
}

export function parseAgentMessageSkillSelection(
  body: Record<string, unknown>,
  contentLength: number,
): AgentMessageSkillSelection {
  const rawSkillIds = body.skill_ids ?? body.skillIds ?? [];
  if (!Array.isArray(rawSkillIds)) {
    throw new ValidationError("skill_ids must be an array", { skill_ids: "must be an array" });
  }
  if (rawSkillIds.length > MAX_SELECTED_SKILLS) {
    throw new ValidationError(`too many skills selected (max ${MAX_SELECTED_SKILLS})`, {
      skill_ids: `max ${MAX_SELECTED_SKILLS}`,
    });
  }
  const skillIds: string[] = [];
  const seenSkillIds = new Set<string>();
  for (const skillId of rawSkillIds) {
    if (typeof skillId !== "string" || !isValidUUID(skillId)) {
      throw new ValidationError("skill_ids must contain valid UUIDs", { skill_ids: "must contain valid UUIDs" });
    }
    if (!seenSkillIds.has(skillId)) {
      seenSkillIds.add(skillId);
      skillIds.push(skillId);
    }
  }

  const selectedSkillIds = new Set(skillIds);
  const rawSkillPlacements = body.skill_placements ?? body.skillPlacements ?? [];
  if (!Array.isArray(rawSkillPlacements)) {
    throw new ValidationError("skill_placements must be an array", { skill_placements: "must be an array" });
  }
  const skillPlacements: AgentMessageSkillPlacement[] = [];
  const placementVersionBySkillId = new Map<string, string>();
  for (const rawPlacement of rawSkillPlacements) {
    if (!rawPlacement || typeof rawPlacement !== "object") {
      throw new ValidationError("skill_placements must contain objects", { skill_placements: "must contain objects" });
    }
    const placement = rawPlacement as Record<string, unknown>;
    const skillId = typeof placement.skill_id === "string" ? placement.skill_id : placement.skillId;
    const rawVersionId = placement.version_id ?? placement.versionId;
    const rawInsertAt = placement.insert_at ?? placement.insertAt;
    if (typeof skillId !== "string" || !isValidUUID(skillId)) {
      throw new ValidationError("skill_placements must contain valid skill ids", {
        skill_placements: "must contain valid skill ids",
      });
    }
    if (!selectedSkillIds.has(skillId)) {
      throw new ValidationError("skill_placements must reference selected skill_ids", {
        skill_placements: "skill_id not selected",
      });
    }
    if (
      typeof rawInsertAt !== "number" ||
      !Number.isInteger(rawInsertAt) ||
      rawInsertAt < 0 ||
      rawInsertAt > contentLength
    ) {
      throw new ValidationError("skill_placements insert_at must be within message content", {
        skill_placements: "insert_at out of range",
      });
    }
    if (rawVersionId !== undefined && (typeof rawVersionId !== "string" || !isValidUUID(rawVersionId))) {
      throw new ValidationError("skill_placements version_id must be a valid UUID", {
        skill_placements: "invalid version_id",
      });
    }
    if (typeof rawVersionId === "string") {
      const existingVersionId = placementVersionBySkillId.get(skillId);
      if (existingVersionId && existingVersionId !== rawVersionId) {
        throw new ValidationError("skill_placements cannot select conflicting versions", {
          skill_placements: "conflicting version_id",
        });
      }
      placementVersionBySkillId.set(skillId, rawVersionId);
    }
    skillPlacements.push({
      skillId,
      ...(typeof rawVersionId === "string" ? { versionId: rawVersionId } : {}),
      insertAt: rawInsertAt,
    });
  }
  return { skillIds, skillPlacements };
}

export async function resolvePromptSkills(
  pool: PgPool,
  input: {
    skillIds: readonly string[];
    skillPlacements: readonly AgentMessageSkillPlacement[];
    frozenMessageId?: string;
    teamId: string | null;
    projectId: string | null;
    userId: string;
  },
): Promise<PromptSkillRow[]> {
  if (input.skillIds.length === 0) return [];
  if (!input.teamId || !input.projectId) {
    throw new ValidationError("skills can only be used in project chats");
  }

  const skillResult = await pool.query<PromptSkillRow>(
    `SELECT s.id::text,
            s.slug,
            s.name,
            s.kind,
            s.source_kind,
            s.latest_version_id::text,
            s.created_by::text,
            s.owner_team_id::text,
            s.status,
            s.visibility
       FROM skills s
      WHERE s.id = ANY($1::uuid[])
        AND s.status = 'active'
        AND s.source_kind IN ('system', 'manual')
        AND (
          s.kind = 'prompt'
          OR EXISTS (
            SELECT 1
              FROM skill_bindings sb
             WHERE sb.skill_id = s.id
               AND sb.team_id = $2
               AND sb.enabled = TRUE
               AND (
                 (sb.scope_type = 'team' AND sb.scope_id IS NULL)
                 OR (sb.scope_type = 'project' AND sb.scope_id = $3)
                 OR (sb.scope_type = 'user' AND sb.scope_id = $4)
               )
          )
        )`,
    [input.skillIds, input.teamId, input.projectId, input.userId],
  );
  const readable = skillResult.rows.filter((row) => canReadSkill(row, { userId: input.userId, teamId: input.teamId }));
  const allowedIds = new Set(readable.map((row) => row.id));
  const missingIds = input.skillIds.filter((skillId) => !allowedIds.has(skillId));
  if (missingIds.length > 0) {
    throw new ValidationError("selected skills must be enabled for this project", { skill_ids: "not enabled" });
  }

  const selectedVersionBySkillId = new Map(
    input.skillPlacements.flatMap((placement) =>
      placement.versionId ? [[placement.skillId, placement.versionId] as const] : [],
    ),
  );
  if (input.frozenMessageId) {
    const frozen = await pool.query<{ skill_id: string; version_id: string | null }>(
      `SELECT skill_id::text, version_id::text
         FROM skill_bindings
        WHERE scope_type = 'prompt'
          AND scope_id = $1
          AND skill_id = ANY($2::uuid[])
          AND enabled = TRUE`,
      [input.frozenMessageId, input.skillIds],
    );
    for (const binding of frozen.rows) {
      if (binding.version_id) selectedVersionBySkillId.set(binding.skill_id, binding.version_id);
    }
  }

  const requestedVersionIds = [...new Set(selectedVersionBySkillId.values())];
  if (requestedVersionIds.length > 0) {
    const versions = await pool.query<{ id: string; skill_id: string }>(
      `SELECT id::text, skill_id::text
         FROM skill_versions
        WHERE id = ANY($1::uuid[])`,
      [requestedVersionIds],
    );
    const ownerByVersionId = new Map(versions.rows.map((version) => [version.id, version.skill_id]));
    for (const [skillId, versionId] of selectedVersionBySkillId) {
      if (ownerByVersionId.get(versionId) !== skillId) {
        throw new ValidationError("selected skill version must belong to the selected skill", {
          skill_placements: "version does not belong to skill",
        });
      }
    }
  }

  return readable.map((row) => ({
    ...row,
    latest_version_id: selectedVersionBySkillId.get(row.id) ?? row.latest_version_id,
  }));
}

export function promptSkillPayloads(
  skills: readonly PromptSkillRow[],
  placements: readonly AgentMessageSkillPlacement[],
): PromptSkillPayload[] {
  const placementBySkillId = new Map(placements.map((placement) => [placement.skillId, placement.insertAt]));
  return skills.map((skill) => {
    const insertAt = placementBySkillId.get(skill.id);
    return {
      id: skill.id,
      slug: skill.slug,
      name: skill.name,
      ...(insertAt !== undefined ? { insertAt } : {}),
    };
  });
}

export async function bindPromptSkills(
  pool: PgPool,
  input: {
    skills: readonly PromptSkillRow[];
    teamId: string;
    messageId: string;
    userId: string;
  },
): Promise<void> {
  await bindPromptSkillSnapshots(
    pool,
    input.messageId,
    input.skills.map((skill) => ({
      skillId: skill.id,
      versionId: skill.latest_version_id,
      teamId: input.teamId,
      userId: input.userId,
    })),
  );
}
