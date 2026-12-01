// Not in the open-source edition. Private source: same path.
//
// The Marketplace half of Home (hired talent, briefs, settings, talent task types) is not in this
// edition. `/home` still serves the board with the team's own agent tasks, sorted and paged as the
// private board sorts and pages its agent half.
import { Buffer } from "node:buffer";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import type { TaskStore } from "@/api/task-db.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/errors.ts";
import { projectAgentTaskToHomeCard } from "./home-projection.ts";
import { parseHomeColumn } from "./human-task-request.ts";
import type { HomeColumn, HomeTaskCard } from "./types.ts";

const HOME_PAGE_SIZE = 20;
const COLUMNS: readonly HomeColumn[] = ["on_hold", "active", "done"];

interface MarketplaceCompositionDeps {
  pool: PgPool;
  taskStore: TaskStore;
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
  [unused: string]: unknown;
}

function taskListFilter(ctx: AuthContext) {
  if (ctx.userRole === "admin") return { limit: 200, readerId: ctx.userId };
  if (!ctx.teamId) return { createdBy: ctx.userId, limit: 200, readerId: ctx.userId };
  return {
    teamId: ctx.teamId,
    orCreatedBy: ctx.userId,
    viewer: { userId: ctx.userId, userRole: ctx.userRole, teamId: ctx.teamId, teamRole: ctx.teamRole },
    limit: 200,
    readerId: ctx.userId,
  };
}

function parseCursor(value: string | null): number {
  if (value === null) return 0;
  const decoded = Buffer.from(value, "base64url").toString("utf8");
  const offset = Number(decoded);
  if (!/^\d+$/.test(decoded) || !Number.isSafeInteger(offset) || offset < 0) {
    throw new ValidationError("cursor must be a valid Home cursor");
  }
  return offset;
}

function page(items: HomeTaskCard[], offset: number) {
  const paged = items.slice(offset, offset + HOME_PAGE_SIZE);
  const nextOffset = offset + paged.length;
  return {
    items: paged,
    total: items.length,
    next_cursor: nextOffset < items.length ? Buffer.from(String(nextOffset)).toString("base64url") : null,
  };
}

function attentionRank(card: HomeTaskCard): number {
  return card.needs_you ? 0 : card.unread ? 1 : 2;
}

async function listAgentCards(deps: MarketplaceCompositionDeps, ctx: AuthContext): Promise<HomeTaskCard[]> {
  const tasks = await deps.taskStore.list({ ...taskListFilter(ctx), source: "agent" });
  const projectIds = [...new Set(tasks.flatMap((task) => (task.project_id ? [task.project_id] : [])))];
  const taskIds = tasks.map((task) => task.id);
  const [projects, questions] = await Promise.all([
    projectIds.length
      ? deps.pool.query<{ id: string; name: string }>("SELECT id, name FROM projects WHERE id = ANY($1::uuid[])", [
          projectIds,
        ])
      : Promise.resolve({ rows: [] }),
    taskIds.length
      ? deps.pool.query<{ task_id: string }>(
          "SELECT DISTINCT task_id FROM pending_agent_questions WHERE task_id = ANY($1::uuid[]) AND status = 'pending'",
          [taskIds],
        )
      : Promise.resolve({ rows: [] }),
  ]);
  const projectNames = new Map(projects.rows.map((project) => [project.id, project.name]));
  const withQuestions = new Set(questions.rows.map((question) => question.task_id));
  return tasks.map((task) =>
    projectAgentTaskToHomeCard({
      ...task,
      project_name: task.project_id ? (projectNames.get(task.project_id) ?? null) : null,
      agent_session: task.agent_session
        ? { status: task.agent_session.status, provider: task.agent_session.provider }
        : null,
      latest_run: task.latest_run
        ? {
            status: task.latest_run.status,
            parent_run_id: task.latest_run.parent_run_id,
            revision_feedback: task.latest_run.revision_feedback,
          }
        : null,
      has_open_question: withQuestions.has(task.id),
    }),
  );
}

export function createMarketplaceComposition(deps: MarketplaceCompositionDeps): RouteEntry<AuthContext>[] {
  const home = deps.withAuth(async (req, ctx) => {
    const url = new URL(req.url);
    const column = url.searchParams.get("column");
    const selected = column === null ? null : parseHomeColumn(column);
    if (!selected && url.searchParams.has("cursor")) {
      throw new ValidationError("column is required when cursor is provided");
    }
    const offset = parseCursor(url.searchParams.get("cursor"));
    const cards = (await listAgentCards(deps, ctx)).sort(
      (a, b) => attentionRank(a) - attentionRank(b) || b.last_activity_at.localeCompare(a.last_activity_at),
    );
    const columns = Object.fromEntries(
      COLUMNS.map((name) => [
        name,
        page(
          cards.filter((card) => card.column === name),
          selected === name ? offset : 0,
        ),
      ]),
    );
    return jsonResponse({ columns });
  });
  return [{ id: "marketplace.home", method: "GET", path: "/home", access: "auth", handler: withErrorHandler(home) }];
}

/**
 * The server's Marketplace bundle: no talent identity, only the agent Home route, no human task to
 * rename (there are none), an archive that never claims a task, so core archives it itself, and no
 * first-prompt send.
 */
export function createServerMarketplace(deps: MarketplaceCompositionDeps & { browser: unknown }): {
  // biome-ignore lint/suspicious/noExplicitAny: hidden type (edition stub rule 3).
  talentIdentity: any;
  routeEntries: RouteEntry<AuthContext>[];
  renameHumanTask: (ctx: AuthContext, taskId: string, title: string) => Promise<void>;
  humanArchive: (ctx: AuthContext, id: string, archived: boolean) => Promise<boolean>;
  /** Matching at the first prompt: there is no Talent brief to send in this edition. */
  matchingFirst: { afterFirstMessage: (ctx: AuthContext, taskId: string) => Promise<"not_matching_first"> };
  /** Operations' Stuck tasks send: no Marketplace in this edition, and no Operations route reads it. */
  stuckTaskSend: { marketplace: null };
} {
  const { browser: _browser, ...rest } = deps;
  return {
    talentIdentity: null,
    routeEntries: createMarketplaceComposition(rest),
    renameHumanTask: async () => {},
    humanArchive: async () => false,
    matchingFirst: { afterFirstMessage: async () => "not_matching_first" },
    stuckTaskSend: { marketplace: null },
  };
}
