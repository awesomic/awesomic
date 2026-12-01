import type { PgPool } from "@/db/pool.ts";
import type { ProjectDetail } from "../domain/project.ts";
import { findProjectDetail } from "../infra/project-repository.ts";

/**
 * Everything an admin needs to know about one project, or null when it does not exist.
 */
export async function readProjectDetail(pool: PgPool, projectId: string): Promise<ProjectDetail | null> {
  const found = await findProjectDetail(pool, projectId);
  if (!found) return null;
  const { summary, row } = found;
  return {
    ...summary,
    slug: row.slug,
    visibility: row.visibility,
    taskCount: row.task_count,
    chatCount: row.chat_count,
    publishedSite:
      row.site_id && row.site_name && row.site_updated_at
        ? { id: row.site_id, name: row.site_name, hostname: row.site_hostname, updatedAt: row.site_updated_at }
        : null,
    marketplaceLinked: row.marketplace_linked,
    // The creator's account is gone (SET NULL), or the project was made by the system (the Inbox).
    unavailable: summary.owner ? [] : ["owner"],
  };
}
