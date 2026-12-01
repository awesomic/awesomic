import type { PoolClient } from "pg";
import type { PgPool } from "@/db/pool.ts";
import { acquireUploadStorageLock, releaseUploadStorageLock } from "@/project-files/upload-storage-lock.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { BRAND_LOGO_VERSION_SOURCE, buildUserAvatarKey, TEAM_LOGO_VERSION_SOURCE } from "@/storage/keys.ts";
import { survivingTeamMemberSql } from "./inventory.ts";

type Queryable = Pick<PoolClient, "query">;
const STORAGE_DELETE_BATCH_SIZE = 25;

// Same order concurrent writers take: the upload fence in service.ts, then the order a
// users/projects/teams delete's FK actions reach each table. Any inversion deadlocks.
async function lockStorageReferenceTables(db: Queryable): Promise<void> {
  await db.query(
    `LOCK TABLE project_file_upload_sessions, project_file_upload_chunks,
                project_file_upload_assembly_attempts, gallery_items, project_files,
                project_file_versions, site_pages, site_publish_pages, site_publish_assets,
                gallery_publish_files, forum_attachments, skill_versions, video_assets
       IN SHARE ROW EXCLUSIVE MODE`,
  );
}

// This is intentionally the same closed grammar as gallery upload serving. A
// submitted URL is not a storage key; only this exact form is projected into
// the durable gallery/trends/{itemId}/{mediaId}.{ext} namespace.
const GALLERY_UPLOAD_URL_SQL =
  `^/trends/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}` +
  `/uploads/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}` +
  `\\.(jpg|jpeg|png|gif|webp|mp4|webm|mov)$`;
const GALLERY_UPLOAD_URL_REPLACE_SQL = `^/trends/([0-9a-f-]+)/uploads/([0-9a-f-]+)\\.(jpg|jpeg|png|gif|webp|mp4|webm|mov)$`;

// The same closed grammar as parseSkillCoverUrl: only `/skills/{skillId}/cover/{mediaId}.{ext}`
// maps to gallery/skills/{skillId}/{mediaId}.{ext}. Covers are matched lowercased, as the parser does.
const SKILL_COVER_URL_SQL =
  `^/skills/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}` +
  `/cover/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}` +
  `\\.(jpg|png|gif|webp|mp4|webm|mov)$`;
const SKILL_COVER_URL_REPLACE_SQL = `^/skills/([0-9a-f-]+)/cover/([0-9a-f-]+)\\.(jpg|png|gif|webp|mp4|webm|mov)$`;
const SKILL_COVER_KEY_SQL = (column: string) =>
  `regexp_replace(lower(${column}), '${SKILL_COVER_URL_REPLACE_SQL}', 'gallery/skills/\\1/\\2.\\3')`;

// The same closed grammar as parseTeamLogoVersion: only this team's own
// `/api/teams/{teamId}/logo?v={version}` maps to teams/{teamId}/logo-{version};
// anything else yields NULL and is dropped by the outer filter.
const TEAM_LOGO_KEY_SQL = (team: string) =>
  `'teams/' || ${team}.id::text || '/logo-' ||
     substring(${team}.logo_url FROM '^/api/teams/' || ${team}.id::text || '/logo\\?v=(${TEAM_LOGO_VERSION_SOURCE})$')`;

// The same closed grammar as parseTeamBrandLogoVersion: only this team's own
// `/api/teams/{teamId}/brand-logo?v={version}` maps to
// teams/{teamId}/brand/logo-{version} (buildBrandLogoKey); anything else is NULL.
const BRAND_LOGO_KEY_SQL = (team: string, url: string) =>
  `'teams/' || ${team}.id::text || '/brand/logo-' ||
     substring(${url} FROM '^/api/teams/' || ${team}.id::text || '/brand-logo\\?v=(${BRAND_LOGO_VERSION_SOURCE})$')`;

export async function collectAccountDeletionStoragePaths(
  db: Queryable,
  userId: string,
  deletedProjectIds: readonly string[],
  /** Chats deleted with the account: their direct-message files go with them. */
  deletedChatIds: readonly string[] = [],
): Promise<string[]> {
  const result = await db.query<{ storage_path: string }>(
    `SELECT DISTINCT storage_path
       FROM (
         SELECT pf.storage_path
           FROM project_files pf
          WHERE pf.project_id = ANY($2::uuid[]) AND pf.storage_path IS NOT NULL
         UNION ALL
         SELECT pf.storage_path
           FROM project_files pf
          WHERE pf.private_chat_id = ANY($3::uuid[]) AND pf.storage_path IS NOT NULL
         UNION ALL
         SELECT pfv.storage_path
           FROM project_file_versions pfv
           JOIN project_files pf ON pf.id = pfv.file_id
          WHERE pf.project_id = ANY($2::uuid[])
         UNION ALL
         SELECT page.html_storage_path
           FROM site_pages page
           JOIN sites site ON site.id = page.site_id
          WHERE site.project_id = ANY($2::uuid[]) AND page.html_storage_path IS NOT NULL
         UNION ALL
         SELECT page.storage_path
           FROM site_publish_pages page
           JOIN site_publishes publish ON publish.id = page.publish_id
           JOIN sites site ON site.id = publish.site_id
          WHERE site.project_id = ANY($2::uuid[])
         UNION ALL
         SELECT asset.storage_path
           FROM site_publish_assets asset
           JOIN site_publishes publish ON publish.id = asset.publish_id
           JOIN sites site ON site.id = publish.site_id
          WHERE site.project_id = ANY($2::uuid[])
         UNION ALL
         SELECT file.storage_key
           FROM gallery_publish_files file
           JOIN gallery_publishes publish ON publish.id = file.gallery_publish_id
           JOIN gallery_items item ON item.id = publish.gallery_item_id
          WHERE item.submitted_by = $1 OR item.added_by = $1
         UNION ALL
         SELECT regexp_replace(item.submitted_url,
                                '${GALLERY_UPLOAD_URL_REPLACE_SQL}',
                                'gallery/trends/\\1/\\2.\\3') AS storage_path
           FROM gallery_items item
          WHERE (item.submitted_by = $1 OR item.added_by = $1)
            AND item.submitted_url ~ '${GALLERY_UPLOAD_URL_SQL}'
         UNION ALL
         SELECT asset.storage_path
           FROM video_assets asset
           JOIN video_projects video ON video.id = asset.video_project_id
          WHERE video.created_by = $1
            AND NOT ${survivingTeamMemberSql("video.team_id", "$1")}
         UNION ALL
         SELECT version.storage_path
           FROM skill_versions version
           JOIN skills skill ON skill.id = version.skill_id
          WHERE skill.created_by = $1
            AND skill.source_kind = 'manual'
            AND skill.visibility = 'private'
         UNION ALL
         SELECT ${SKILL_COVER_KEY_SQL("cover.url")} AS storage_path
           FROM skills skill
          CROSS JOIN LATERAL (VALUES (skill.cover_url), (skill.cover_poster_url)) AS cover(url)
          WHERE skill.created_by = $1
            AND skill.source_kind = 'manual'
            AND skill.visibility = 'private'
            AND lower(cover.url) ~ '${SKILL_COVER_URL_SQL}'
            AND split_part(lower(cover.url), '/', 3) = skill.id::text
         UNION ALL
         SELECT attachment.storage_key
           FROM forum_attachments attachment
           LEFT JOIN forum_posts post ON post.id = attachment.post_id
           LEFT JOIN forum_comments comment ON comment.id = attachment.comment_id
           LEFT JOIN forum_posts comment_post ON comment_post.id = comment.post_id
          WHERE attachment.uploaded_by = $1
             OR post.created_by = $1
             OR comment.created_by = $1
             OR comment_post.created_by = $1
         UNION ALL
         SELECT c.staging_key
           FROM project_file_upload_chunks c
           JOIN project_file_upload_sessions s ON s.id = c.session_id
          WHERE s.uploader_id = $1 OR s.project_id = ANY($2::uuid[])
         UNION ALL
         SELECT a.candidate_key
           FROM project_file_upload_assembly_attempts a
           JOIN project_file_upload_sessions s ON s.id = a.session_id
          WHERE s.uploader_id = $1 OR s.project_id = ANY($2::uuid[])
         UNION ALL
         SELECT pf.storage_path
           FROM project_files pf
          WHERE pf.uploaded_by = $1
            AND pf.project_id <> ALL($2::uuid[])
            AND pf.upload_status = 'pending'
            AND pf.storage_path IS NOT NULL
         UNION ALL
         -- The personal team's uploaded logo: the versioned key its logo_url
         -- names (buildTeamLogoKey) and the legacy key (buildLegacyTeamLogoKey).
         SELECT ${TEAM_LOGO_KEY_SQL("team")} AS storage_path
           FROM teams team
          WHERE team.slug = 'personal-' || $1::text
         UNION ALL
         SELECT 'teams/' || team.id::text || '/logo.webp'
           FROM teams team
          WHERE team.slug = 'personal-' || $1::text
         UNION ALL
         -- The personal team's brand logos (AWE-244): the one its saved brand
         -- points at, and every one a brief plan in the team still holds.
         SELECT ${BRAND_LOGO_KEY_SQL("team", "brand.logo_urls->>'primary'")} AS storage_path
           FROM brand_configs brand
           JOIN teams team ON team.id = brand.team_id
          WHERE team.slug = 'personal-' || $1::text
         UNION ALL
         SELECT ${BRAND_LOGO_KEY_SQL("team", "brief_plan.brand->'facts'->>'logo_url'")} AS storage_path
           FROM task_brief_plans brief_plan
           JOIN teams team ON team.id = brief_plan.team_id
          WHERE team.slug = 'personal-' || $1::text
       ) paths
      WHERE storage_path IS NOT NULL AND storage_path <> ''
      ORDER BY storage_path`,
    [userId, deletedProjectIds, deletedChatIds],
  );
  return [...new Set([buildUserAvatarKey(userId), ...result.rows.map((row) => row.storage_path)])].sort();
}

async function storagePathsWithSurvivingReferences(
  db: Queryable,
  storagePaths: readonly string[],
): Promise<Set<string>> {
  if (storagePaths.length === 0) return new Set();
  const result = await db.query<{ storage_path: string }>(
    `SELECT DISTINCT storage_path
       FROM (
         SELECT storage_path FROM project_files WHERE storage_path = ANY($1::text[])
         UNION ALL SELECT storage_path FROM project_file_versions WHERE storage_path = ANY($1::text[])
         UNION ALL SELECT html_storage_path AS storage_path FROM site_pages WHERE html_storage_path = ANY($1::text[])
         UNION ALL SELECT storage_path FROM site_publish_pages WHERE storage_path = ANY($1::text[])
         UNION ALL SELECT storage_path FROM site_publish_assets WHERE storage_path = ANY($1::text[])
         UNION ALL SELECT storage_key AS storage_path FROM gallery_publish_files WHERE storage_key = ANY($1::text[])
         UNION ALL
         SELECT regexp_replace(submitted_url,
                                '${GALLERY_UPLOAD_URL_REPLACE_SQL}',
                                'gallery/trends/\\1/\\2.\\3') AS storage_path
           FROM gallery_items
          WHERE submitted_url ~ '${GALLERY_UPLOAD_URL_SQL}'
            AND regexp_replace(submitted_url,
                               '${GALLERY_UPLOAD_URL_REPLACE_SQL}',
                               'gallery/trends/\\1/\\2.\\3') = ANY($1::text[])
         UNION ALL SELECT storage_path FROM skill_versions WHERE storage_path = ANY($1::text[])
         UNION ALL
         SELECT ${SKILL_COVER_KEY_SQL("cover.url")} AS storage_path
           FROM skills
          CROSS JOIN LATERAL (VALUES (cover_url), (cover_poster_url)) AS cover(url)
          WHERE lower(cover.url) ~ '${SKILL_COVER_URL_SQL}'
            AND ${SKILL_COVER_KEY_SQL("cover.url")} = ANY($1::text[])
         UNION ALL SELECT storage_path FROM video_assets WHERE storage_path = ANY($1::text[])
         UNION ALL SELECT storage_key AS storage_path FROM forum_attachments WHERE storage_key = ANY($1::text[])
         UNION ALL SELECT c.staging_key AS storage_path FROM project_file_upload_chunks c WHERE c.staging_key = ANY($1::text[])
         UNION ALL SELECT a.candidate_key AS storage_path FROM project_file_upload_assembly_attempts a WHERE a.candidate_key = ANY($1::text[])
       ) surviving_references`,
    [storagePaths],
  );
  return new Set(result.rows.map((row) => row.storage_path));
}

export async function deleteUnreferencedAccountStorage(
  db: PgPool,
  storage: Pick<StorageDriver, "delete" | "head">,
  operationId: string,
  storagePaths: readonly string[],
): Promise<void> {
  const candidates = [...new Set(storagePaths)];
  const client = await db.connect();
  try {
    const reserved: string[] = [];
    for (let offset = 0; offset < candidates.length; offset += STORAGE_DELETE_BATCH_SIZE) {
      const batch = candidates.slice(offset, offset + STORAGE_DELETE_BATCH_SIZE);
      await client.query("BEGIN");
      await lockStorageReferenceTables(client);
      const referenced = await storagePathsWithSurvivingReferences(client, batch);
      const unreferenced = batch.filter((storagePath) => !referenced.has(storagePath));
      if (referenced.size > 0) {
        await client.query(
          `DELETE FROM account_deletion_storage_reservations
            WHERE operation_id = $1 AND storage_path = ANY($2::text[])`,
          [operationId, [...referenced]],
        );
      }
      if (unreferenced.length > 0) {
        const reservation = await client.query<{ storage_path: string }>(
          `INSERT INTO account_deletion_storage_reservations (operation_id, storage_path)
           SELECT $1, path FROM unnest($2::text[]) AS path
           ON CONFLICT (operation_id, storage_path) DO UPDATE
             SET reserved_at = account_deletion_storage_reservations.reserved_at
           RETURNING storage_path`,
          [operationId, unreferenced],
        );
        reserved.push(...reservation.rows.map((row) => row.storage_path));
      }
      await client.query("COMMIT");
    }

    // A prior attempt may have deleted the object and crashed before settling
    // its reservation. Head-first retry avoids issuing a second remote delete.
    for (const storagePath of reserved) {
      // Assembly holds this same storage-key advisory lock from before candidate creation
      // through activation or discard. Never let account deletion finish while
      // a writer can still publish the reserved key after our final readback.
      await acquireUploadStorageLock(client, storagePath);
      try {
        if (await storage.head(storagePath)) {
          await storage.delete(storagePath);
          if (await storage.head(storagePath)) throw new Error("ACCOUNT_DELETION_STORAGE_READBACK_FAILED");
        }
      } finally {
        await releaseUploadStorageLock(client, storagePath);
      }
    }

    await client.query("BEGIN");
    await lockStorageReferenceTables(client);
    const residualReferences = await storagePathsWithSurvivingReferences(client, reserved);
    await client.query(
      `DELETE FROM account_deletion_storage_reservations
        WHERE operation_id = $1 AND storage_path = ANY($2::text[])`,
      [operationId, reserved],
    );
    await client.query("COMMIT");
    if (residualReferences.size > 0) throw new Error("ACCOUNT_DELETION_STORAGE_REFERENCE_READBACK_FAILED");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
