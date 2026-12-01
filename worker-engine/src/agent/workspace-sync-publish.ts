import {
  AmbiguousSitePublishAssetsError,
  autoPublishGeneratedArtifactSite,
  autoPublishStudioSite,
} from "@/api/lib/site-auto-publish.ts";
import { findProjectFreeSubdomainSiteId } from "@/api/lib/site-project-subdomain.ts";
import type { PgPool } from "@/db/pool.ts";
import { copyFolderFromDriveIntoFiles } from "@/project-files/drive-write-through.ts";
import { createLogger } from "@/shared/logger.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { emitSitePublishAssetFailureEvents } from "./site-publish-failure-observability.ts";
import { TURN_TIMING_FIELD_NAMES } from "./turn-timing.ts";
import type {
  WorkspaceSyncAutoPublishContext,
  WorkspaceSyncAutoPublishFailure,
  WorkspaceSyncAutoPublishResult,
  WorkspaceSyncInput,
  WorkspaceSyncResult,
} from "./workspace-sync.ts";

const log = createLogger("workspace-sync-publish");

/**
 * Outcomes that describe the candidate file rather than the site, so an earlier
 * candidate may still publish. Every other outcome, including one added later,
 * settles the site for this turn.
 */
const CANDIDATE_WITHOUT_USABLE_SOURCE: ReadonlySet<WorkspaceSyncAutoPublishResult["status"]> = new Set([
  "skipped_non_html",
  "skipped_missing_source",
]);

/**
 * The project's free-subdomain site, when it publishes a folder and this turn
 * changed a file inside that folder.
 */
async function changedFolderSite(
  pool: PgPool,
  projectId: string,
  changedPaths: readonly string[],
): Promise<{ siteId: string; publishRoot: string } | null> {
  if (changedPaths.length === 0) return null;
  const siteId = await findProjectFreeSubdomainSiteId(pool, projectId);
  if (!siteId) return null;
  const res = await pool.query<{ publish_root: string | null }>(`SELECT publish_root FROM sites WHERE id = $1`, [
    siteId,
  ]);
  const publishRoot = res.rows[0]?.publish_root;
  if (!publishRoot) return null;
  return changedPaths.some((path) => path.startsWith(`${publishRoot}/`)) ? { siteId, publishRoot } : null;
}

/** Settle generated-site publication after project files are already durable. */
export async function publishPreparedWorkspaceSites(
  pool: PgPool,
  input: Pick<
    WorkspaceSyncInput,
    "taskId" | "sessionId" | "storage" | "autoPublishGeneratedSite" | "autoPublishFolderSite" | "timingMarks"
  >,
  result: WorkspaceSyncResult,
  context: WorkspaceSyncAutoPublishContext | null,
): Promise<WorkspaceSyncResult> {
  const startedAt = Date.now();
  const failures: WorkspaceSyncAutoPublishFailure[] = [];
  const publications: WorkspaceSyncAutoPublishResult[] = [];
  const storage = input.storage ?? getStorageDriver();

  async function attempt(
    path: string,
    publish: () => Promise<Omit<WorkspaceSyncAutoPublishResult, "path">>,
  ): Promise<WorkspaceSyncAutoPublishResult | null> {
    try {
      const publication = { path, ...(await publish()) } as WorkspaceSyncAutoPublishResult;
      publications.push(publication);
      const missingAssets =
        "warnings" in publication
          ? publication.warnings?.flatMap((warning) => ("missing_assets" in warning ? warning.missing_assets : []))
          : undefined;
      if (missingAssets?.length) {
        emitSitePublishAssetFailureEvents(log, {
          taskId: input.taskId,
          sessionId: input.sessionId,
          missingAssets,
        });
      }
      return publication;
    } catch (err) {
      fail(path, err);
      return null;
    }
  }

  function fail(path: string, err: unknown): void {
    const failure: WorkspaceSyncAutoPublishFailure = {
      path,
      message: err instanceof Error ? err.message : String(err),
      ...(err instanceof AmbiguousSitePublishAssetsError ? { ambiguousAssets: err.ambiguous_assets } : {}),
    };
    failures.push(failure);
    emitSitePublishAssetFailureEvents(log, {
      taskId: input.taskId,
      sessionId: input.sessionId,
      ambiguousAssets: failure.ambiguousAssets,
    });
  }

  // A folder site publishes its whole folder from the files this turn just
  // saved, so any file the turn changed there — a second page, a stylesheet —
  // is a reason to republish it, not only a homepage. Without this, an edit to
  // `out/about.html` stayed off the live site even after a successful turn.
  // A failed site lookup is this step's failure, reported like a failed
  // publish; it never fails the turn's already-saved files.
  const changedPaths = [...result.syncedPaths, ...result.deletedPaths];
  let folderSite: Awaited<ReturnType<typeof changedFolderSite>> = null;
  let folderLookupFailed = false;
  if (context && changedPaths.length > 0) {
    try {
      folderSite = await changedFolderSite(pool, context.projectId, changedPaths);
    } catch (err) {
      fail(changedPaths[0] as string, err);
      folderLookupFailed = true;
    }
  }
  if (context && folderSite) {
    const { siteId, publishRoot } = folderSite;
    await attempt(publishRoot, async () => {
      // On the project Drive this turn's refresh mirrored only the paths it
      // touched; a folder Files cannot hold whole (a case-only twin, a file
      // another writer moved) would publish without the files left behind.
      await copyFolderFromDriveIntoFiles(context.projectId, publishRoot);
      return (input.autoPublishFolderSite ?? autoPublishStudioSite)({
        pool,
        teamId: context.teamId,
        projectId: context.projectId,
        siteId,
        userId: context.userId,
        storage,
      });
    });
  } else if (!folderLookupFailed && context && result.synced > 0 && context.candidates.length > 0) {
    const publishGeneratedSite = input.autoPublishGeneratedSite ?? autoPublishGeneratedArtifactSite;
    // A project has one auto-published site, and every candidate resolves to
    // it, so publishing once per changed page republished the whole site once
    // per page (485 times, 3.5 hours, for one static export) while the turn held
    // the project lock. Publish once, from the latest candidate: the one whose
    // publish used to win last. Fall back to an earlier one only when this one
    // has no usable source.
    for (const candidate of [...context.candidates].reverse()) {
      const publication = await attempt(candidate.path, () =>
        publishGeneratedSite({
          pool,
          teamId: context.teamId,
          projectId: context.projectId,
          sourceFileId: candidate.sourceFileId,
          userId: context.userId,
          storage,
        }),
      );
      if (publication && CANDIDATE_WITHOUT_USABLE_SOURCE.has(publication.status)) continue;
      break;
    }
  }
  input.timingMarks?.mark(TURN_TIMING_FIELD_NAMES.autoPublishMs, Math.max(0, Date.now() - startedAt));
  return {
    ...result,
    ...(publications.length > 0 ? { autoPublishResults: publications } : {}),
    ...(failures.length > 0 ? { autoPublishFailures: failures } : {}),
  };
}
