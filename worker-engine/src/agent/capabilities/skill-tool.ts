/**
 * Inline `skills` MCP server — lets the chat agent persist a generated SKILL.md
 * into the user-created skills catalog and inspect readable catalog skills.
 * Claude receives an inline SDK MCP server; Codex uses the stdio wrapper in
 * src/tools/mcp-skills.ts. `skill_list` / `skill_read` are inspect-only.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { SKILL_HANDBOOKS } from "@/agent/capabilities/metadata.ts";
import type { AgentSession } from "@/agent/session.ts";
import { USER_TURN_MESSAGE_TYPES_SQL } from "@/agent/user-turn-message-types.ts";
import type { PgPool } from "@/db/pool.ts";
import { parseManualSkillManifestFiles } from "@/skills/manual-skill-manifest.ts";
import {
  createManualSkill,
  type ManualSkillVisibility,
  USER_SETTABLE_SKILL_VISIBILITIES,
  updateManualSkill,
} from "@/skills/manual-skills.ts";
import { canReadSkill } from "@/skills/skill-access.ts";
import { guideSdkTool } from "./tool-argument-guide.ts";

export const SOMIC_SKILL_MCP_SERVER = "skills";

export const SKILL_TOOL_NAMES = {
  create: "skill_create",
  update: "skill_update",
  list: "skill_list",
  read: "skill_read",
} as const;

export const SOMIC_SKILL_TOOL_NAMES: readonly string[] = Object.values(SKILL_TOOL_NAMES).map(
  (name) => `mcp__${SOMIC_SKILL_MCP_SERVER}__${name}`,
);

export const SKILL_TOOL_CAPABILITY_CLASS: Record<string, "skill"> = {
  [SKILL_TOOL_NAMES.create]: "skill",
  [SKILL_TOOL_NAMES.update]: "skill",
  [SKILL_TOOL_NAMES.list]: "skill",
  [SKILL_TOOL_NAMES.read]: "skill",
};

/** Argument words both skill servers (this one and `tools/mcp-skills.ts`) list. */
export const SKILL_ARGUMENT_DESCRIPTIONS = {
  skillMd: "complete SKILL.md content including frontmatter, at most 80000 characters",
  revisedSkillMd: "complete revised SKILL.md content including frontmatter, at most 80000 characters",
  longDescription: "longer description shown on the skill page, at most 2000 characters; null clears it",
} as const;

export const SKILL_TOOL_DESCRIPTIONS = {
  create:
    "Save a SKILL.md you wrote as a user-created Studio skill so it can be reused. Keywords: save as a skill, make this a skill, reusable instructions, slash command, automate this workflow. Apply the skill-creation handbook first and confirm the skill name, trigger, and scope with the user before calling. It is private unless visibility is team (shared with teammates); bindTo task pins it to this chat, project enables it across this project.",
  update:
    "Replace a user-created skill with a complete revised SKILL.md when the user asks to edit it. Keywords: edit my skill, change the skill, improve the skill, fix the skill. Find its slug with skill_list first; only the skill's creator can update it from chat. Chats and projects that use the skill get the new version.",
  list: "When the user asks in ordinary language to use or check a saved Studio skill, call this first. Lists readable skills with slug, name, description, source, and latest version label. Keywords: my skills, saved skills, use my skill, which skills, slash skill, team skills. Inspect-only: does not bind or load a skill; read one with skill_read.",
  read: "After finding the named saved Studio skill, call this to read its exact latest SKILL.md and follow those instructions for the current request. Inspect-only: does not create a durable binding or inject config.skills.",
} as const;

const SYSTEM_SKILL_SLUGS = new Set<string>(SKILL_HANDBOOKS);
const DEFAULT_SYSTEM_SKILLS_ROOT = resolve(import.meta.dir, "./skills");
const SKILL_LIST_LIMIT = 50;
const MAX_INLINE_FILE_BYTES = 200_000;
const TEXT_FILE_REGEX = /\.(md|txt|json|ya?ml|ts|tsx|js|jsx|css|html)$/i;
const MISSING_SAVED_SKILL_MARKDOWN = "saved skill has no SKILL.md";

export interface SkillToolRuntime {
  pool: PgPool;
  currentMessageId: string;
}

type ToolText = { content: { type: "text"; text: string }[]; isError?: boolean };

function text(body: string): ToolText {
  return { content: [{ type: "text", text: body }] };
}

/**
 * A failed skill tool call. `isError` is not decoration: it rides the MCP
 * result onto the persisted `tool_result` envelope
 * (`agent_messages.content->>'isError'`), which is the only signal the admin
 * error KPI and the chat-health page count (`admin-errors.ts`,
 * `admin-chat-health.ts`). A failure returned as plain text is invisible there.
 */
function errText(err: unknown): ToolText {
  return {
    content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
    isError: true,
  };
}

type BindTo = "task" | "project" | "none";

interface EditableManualSkillRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  long_description: string | null;
  visibility: ManualSkillVisibility;
  category: string | null;
  tags: string[] | null;
  source_kind: string;
  created_by: string | null;
}

function tagsFromDb(value: string[] | null): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

interface CatalogSkillRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  source_kind: string;
  visibility: string;
  status: string;
  owner_team_id: string | null;
  created_by: string | null;
  latest_version_id: string | null;
  latest_version_label: string | null;
}

interface CatalogSkillFile {
  path: string;
  content: string | null;
}

async function listConfinedSkillFiles(dir: string, root = dir): Promise<CatalogSkillFile[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: CatalogSkillFile[] = [];
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    const rel = relative(root, abs);
    if (entry.name === ".DS_Store") continue;
    if (entry.isDirectory()) {
      files.push(...(await listConfinedSkillFiles(abs, root)));
      continue;
    }
    if (!entry.isFile()) continue;
    const info = await stat(abs);
    const inline =
      info.size <= MAX_INLINE_FILE_BYTES && (entry.name === "SKILL.md" || TEXT_FILE_REGEX.test(entry.name));
    files.push({
      path: rel.split(sep).join("/"),
      content: inline ? await readFile(abs, "utf8") : null,
    });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function readSystemHandbookFiles(slug: string): Promise<CatalogSkillFile[]> {
  const root = resolve(DEFAULT_SYSTEM_SKILLS_ROOT);
  const skillDir = resolve(root, slug);
  if (!skillDir.startsWith(`${root}${sep}`)) throw new Error("Invalid system skill path");
  const skillFile = resolve(skillDir, "SKILL.md");
  try {
    await stat(skillFile);
  } catch {
    throw new Error("skill file not found");
  }
  return listConfinedSkillFiles(skillDir);
}

export function createSkillHandlers(runtime: SkillToolRuntime, session: AgentSession) {
  async function actor(): Promise<{ teamId: string; userId: string; projectId: string | null }> {
    const result = await runtime.pool.query<{
      team_id: string | null;
      actor_user_id: string | null;
      project_id: string | null;
    }>(
      `SELECT t.team_id,
              t.project_id,
              am.content #>> '{author,id}' AS actor_user_id
         FROM tasks t
         JOIN agent_sessions session
           ON session.id = $2
          AND session.task_id = t.id
         JOIN agent_messages am
           ON am.id = $3
          AND am.session_id = session.id
          AND am.role = 'user'
          AND am.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
        WHERE t.id = $1`,
      [session.task_id, session.id, runtime.currentMessageId],
    );
    const row = result.rows[0];
    if (!row?.team_id) throw new Error("skills can only be created inside a team chat");
    if (!row.actor_user_id) throw new Error("skill tools require a signed-in message author");
    return { teamId: row.team_id, userId: row.actor_user_id, projectId: row.project_id ?? null };
  }

  function guard<A>(fn: (args: A) => Promise<ToolText>): (args: A) => Promise<ToolText> {
    return async (args) => {
      try {
        return await fn(args);
      } catch (err) {
        return errText(err);
      }
    };
  }

  async function loadEditableManualSkill(
    skillRef: string,
    teamId: string,
    userId: string,
  ): Promise<EditableManualSkillRow> {
    const result = await runtime.pool.query<EditableManualSkillRow>(
      `SELECT id::text,
              slug,
              name,
              description,
              long_description,
              visibility,
              category,
              tags,
              source_kind,
              created_by::text
         FROM skills
        WHERE owner_team_id = $1
          AND (slug = $2 OR id::text = $2)
        LIMIT 1`,
      [teamId, skillRef],
    );
    const row = result.rows[0];
    if (!row) throw new Error("skill not found in this team");
    if (row.source_kind !== "manual") throw new Error("only user-created skills can be updated from chat");
    if (row.created_by !== userId) throw new Error("only the creator can update this skill from chat");
    return row;
  }

  return {
    create: guard(
      async (args: {
        name: string;
        description: string;
        skillMd: string;
        visibility?: "private" | "team" | "public";
        category?: string;
        tags?: string[];
        bindTo?: BindTo;
      }) => {
        const { teamId, userId, projectId } = await actor();
        const bindTo = args.bindTo ?? "task";
        const bindScope =
          bindTo === "none"
            ? null
            : bindTo === "project"
              ? projectId
                ? { type: "project" as const, id: projectId }
                : null
              : { type: "task" as const, id: session.task_id };
        if (bindTo === "project" && !bindScope) {
          throw new Error("this chat is not attached to a project, so the skill cannot be enabled project-wide");
        }
        const created = await createManualSkill(runtime.pool, {
          name: args.name,
          description: args.description,
          content: args.skillMd,
          visibility: args.visibility ?? "private",
          category: args.category?.trim() || "Custom",
          tags: args.tags ?? [],
          teamId,
          userId,
          bindScope,
        });
        const bindingText =
          bindTo === "none"
            ? "It is saved in the skills directory."
            : bindTo === "project"
              ? "It is enabled for this project and available in future chats as a slash skill."
              : "It is pinned to this chat and available on the next turn.";
        return text(`Created skill "${args.name}" (/${created.slug}). ${bindingText}`);
      },
    ),
    update: guard(
      async (args: {
        skillRef: string;
        skillMd: string;
        name?: string;
        description?: string;
        longDescription?: string | null;
        visibility?: ManualSkillVisibility;
        category?: string;
        tags?: string[];
      }) => {
        const { teamId, userId } = await actor();
        const existing = await loadEditableManualSkill(args.skillRef, teamId, userId);
        const name = args.name?.trim() || existing.name;
        const description = args.description?.trim() || existing.description;
        await updateManualSkill(runtime.pool, {
          skillId: existing.id,
          name,
          description,
          longDescription: args.longDescription ?? existing.long_description,
          content: args.skillMd,
          visibility: args.visibility ?? existing.visibility,
          category: args.category?.trim() || existing.category || "Custom",
          tags: args.tags ?? tagsFromDb(existing.tags),
          teamId,
          userId,
        });
        return text(
          `Updated skill "${name}" (/${existing.slug}). Enabled chat and project bindings now use the latest version.`,
        );
      },
    ),
    list: guard(async (args: { q?: string }) => {
      const { teamId, userId } = await actor();
      const search = args.q?.trim();
      const params: unknown[] = [userId, teamId];
      const where = [
        "s.status = 'active'",
        "s.source_kind IN ('system', 'manual')",
        `(s.created_by = $1::uuid
          OR (s.owner_team_id = $2::uuid AND s.visibility <> 'private')
          OR s.visibility IN ('public', 'community'))`,
      ];
      if (search) {
        params.push(`%${search}%`);
        where.push(
          `(s.name ILIKE $${params.length} OR s.description ILIKE $${params.length} OR s.slug ILIKE $${params.length})`,
        );
      }
      const result = await runtime.pool.query<CatalogSkillRow>(
        `SELECT s.id::text,
                s.slug,
                s.name,
                s.description,
                s.source_kind,
                s.visibility,
                s.status,
                s.owner_team_id::text,
                s.created_by::text,
                s.latest_version_id::text,
                sv.version_label AS latest_version_label
           FROM skills s
           LEFT JOIN skill_versions sv
             ON sv.id = s.latest_version_id
            AND sv.skill_id = s.id
          WHERE ${where.join(" AND ")}
          ORDER BY s.name ASC
          LIMIT ${SKILL_LIST_LIMIT + 1}`,
        params,
      );
      const readableRows = result.rows.filter((row) => canReadSkill(row, { userId, teamId }));
      const truncated = readableRows.length > SKILL_LIST_LIMIT;
      const skills = readableRows.slice(0, SKILL_LIST_LIMIT).map((row) => ({
        slug: row.slug,
        name: row.name,
        description: row.description,
        source_kind: row.source_kind,
        latest_version_label: row.latest_version_label,
      }));
      return text(JSON.stringify({ skills, truncated }));
    }),
    read: guard(async (args: { skillRef: string }) => {
      const { teamId, userId } = await actor();
      const result = await runtime.pool.query<CatalogSkillRow>(
        `SELECT s.id::text,
                s.slug,
                s.name,
                s.description,
                s.source_kind,
                s.visibility,
                s.status,
                s.owner_team_id::text,
                s.created_by::text,
                s.latest_version_id::text,
                sv.version_label AS latest_version_label
           FROM skills s
           LEFT JOIN skill_versions sv
             ON sv.id = s.latest_version_id
            AND sv.skill_id = s.id
          WHERE (s.slug = $1 OR s.id::text = $1)
            AND s.source_kind IN ('system', 'manual')
            AND s.status = 'active'
          LIMIT 1`,
        [args.skillRef],
      );
      const row = result.rows[0];
      if (!row || !canReadSkill(row, { userId, teamId })) throw new Error("skill not found");

      let files: CatalogSkillFile[];
      if (row.source_kind === "manual") {
        const version = await runtime.pool.query<{ manifest: unknown }>(
          `SELECT manifest
             FROM skill_versions
            WHERE id = $1
              AND skill_id = $2`,
          [row.latest_version_id, row.id],
        );
        const versionRow = version.rows[0];
        if (!versionRow) throw new Error("skill not found");
        const parsedManifest = parseManualSkillManifestFiles(versionRow.manifest);
        if (!parsedManifest.valid) throw new Error("saved skill manifest is invalid");
        files = [...parsedManifest.files].sort((a, b) => a.path.localeCompare(b.path));
      } else if (row.source_kind === "system" && SYSTEM_SKILL_SLUGS.has(row.slug)) {
        files = await readSystemHandbookFiles(row.slug);
      } else {
        throw new Error("skill not found");
      }
      const handbook = files.find((file) => file.path === "SKILL.md");
      if (!handbook?.content?.trim()) throw new Error(MISSING_SAVED_SKILL_MARKDOWN);

      return text(
        JSON.stringify({
          slug: row.slug,
          name: row.name,
          source_kind: row.source_kind,
          latest_version_label: row.latest_version_label,
          entrypoint: "SKILL.md",
          files,
        }),
      );
    }),
  };
}

export function createSkillMcpServer(runtime: SkillToolRuntime, session: AgentSession, _signal: AbortSignal) {
  const handlers = createSkillHandlers(runtime, session);
  return createSdkMcpServer({
    name: SOMIC_SKILL_MCP_SERVER,
    version: "1.0.0",
    alwaysLoad: true,
    tools: [
      tool(
        SKILL_TOOL_NAMES.create,
        SKILL_TOOL_DESCRIPTIONS.create,
        {
          name: z.string().min(1).max(80),
          description: z.string().min(1).max(500),
          skillMd: z.string().min(1).max(80_000).describe(SKILL_ARGUMENT_DESCRIPTIONS.skillMd),
          visibility: z.enum(USER_SETTABLE_SKILL_VISIBILITIES).optional().describe("default private"),
          category: z.string().min(1).max(80).optional(),
          tags: z.array(z.string().min(1).max(40)).max(12).optional(),
          bindTo: z.enum(["task", "project", "none"]).optional().describe("default task"),
        },
        (args) => handlers.create(args),
        { alwaysLoad: true },
      ),
      tool(
        SKILL_TOOL_NAMES.update,
        SKILL_TOOL_DESCRIPTIONS.update,
        {
          skillRef: z.string().min(1).max(120).describe("existing manual skill slug or UUID"),
          skillMd: z.string().min(1).max(80_000).describe(SKILL_ARGUMENT_DESCRIPTIONS.revisedSkillMd),
          name: z.string().min(1).max(80).optional(),
          description: z.string().min(1).max(500).optional(),
          longDescription: z
            .string()
            .max(2_000)
            .nullable()
            .optional()
            .describe(SKILL_ARGUMENT_DESCRIPTIONS.longDescription),
          visibility: z.enum(USER_SETTABLE_SKILL_VISIBILITIES).optional(),
          category: z.string().min(1).max(80).optional(),
          tags: z.array(z.string().min(1).max(40)).max(12).optional(),
        },
        (args) => handlers.update(args),
        { alwaysLoad: true },
      ),
      tool(
        SKILL_TOOL_NAMES.list,
        SKILL_TOOL_DESCRIPTIONS.list,
        {
          q: z.string().max(200).optional().describe("optional name, description, or slug filter"),
        },
        (args) => handlers.list(args),
        { alwaysLoad: true },
      ),
      tool(
        SKILL_TOOL_NAMES.read,
        SKILL_TOOL_DESCRIPTIONS.read,
        {
          skillRef: z.string().min(1).max(120).describe("skill slug or UUID"),
        },
        (args) => handlers.read(args),
        { alwaysLoad: true },
      ),
    ].map(guideSdkTool),
  });
}
