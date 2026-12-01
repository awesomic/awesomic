import { authorizeWorkspaceSyncProjection } from "@/agent/workspace-sync-admission.ts";
import { CHAT_MESSAGE_ATTACHMENTS_KEY } from "@/chat/message-attachments.ts";
import type { PgPool } from "@/db/pool.ts";
import { queueUploadCleanupForFile } from "@/project-files/upload-chunks.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { WORKSPACE_ROLLOUT_FENCE_PROJECTOR_CLAIM_EXCLUSION_SQL } from "@/workspace-rollout/workspace-project-rollout-state.ts";

const log = createLogger("private-chat-file-retention");
/** A composer may hold an uploaded file for a while before it is sent; a week covers any draft. */
const UNSENT_PRIVATE_CHAT_FILE_RETENTION_DAYS = 7;
/** `project_files.metadata` key the sweep sets once it finds a DM file on a message: never a candidate again. */
const PRIVATE_CHAT_FILE_SENT_KEY = "sent";
const BATCH_SIZE = 50;
const MAX_BATCHES_PER_PASS = 20;
const STALE_CLAIM_MINUTES = 15;

export interface PrivateChatFileSweepResult {
  removed: number;
  failed: number;
}

interface Claim {
  id: string;
  purge_started_at: string;
}

/** Whether a message of the file's own DM carries it (`pf` is the project_files alias). */
const ON_A_MESSAGE_SQL = `EXISTS (
  SELECT 1 FROM chat_messages m
   WHERE m.task_id = pf.private_chat_id
     AND m.metadata->'${CHAT_MESSAGE_ATTACHMENTS_KEY}' @> jsonb_build_array(jsonb_build_object('file_id', pf.id::text))
)`;

/**
 * Removes DM files that never landed on a message of their DM: the composer uploads a file as
 * soon as it is picked, before the message exists, so a draft that is never sent, an upload that
 * failed or stalled, or a sender who lost the DM leaves a file nobody can read and no quota
 * counts. After the grace period its bytes and row go. A DM file is never soft-deleted and has
 * no version row, so the tombstone sweep never sees it.
 *
 * Claim, then bytes, then row, like the tombstone sweep: a crash leaves a stale claim the next
 * pass retakes, never a row-less blob. Sending share-locks the files it carries and refuses a
 * claimed one, so a file is re-checked against messages after its claim commits.
 */
export async function runPrivateChatFileSweep(
  pool: PgPool,
  storage: StorageDriver,
): Promise<PrivateChatFileSweepResult> {
  let removed = 0;
  let failed = 0;
  // Every DM file passes through once (to be marked sent or removed), so a busy hour can fill
  // several batches; keep going while batches come back full, up to a bound per pass.
  for (let batch = 0; batch < MAX_BATCHES_PER_PASS; batch += 1) {
    const { claims, scanned } = await claimUnsentFiles(pool);
    for (const claim of claims) {
      try {
        if (await removeClaimedFile(pool, storage, claim)) removed += 1;
      } catch (error) {
        failed += 1;
        log.warn("unsent direct-message file cleanup failed; its claim goes stale and a later pass retries", {
          fileId: claim.id,
          error: String(error),
        });
      }
    }
    if (scanned < BATCH_SIZE) break;
  }
  return { removed, failed };
}

async function claimUnsentFiles(pool: PgPool): Promise<{ claims: Claim[]; scanned: number }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await authorizeWorkspaceSyncProjection(client);
    // Driven from inbox projects through idx_project_files_folder (project, folder, status;
    // live rows only): a DM file lives at the root of its team's inbox project.
    const candidates = await client.query<{ id: string; sent: boolean }>(
      `SELECT pf.id::text, ${ON_A_MESSAGE_SQL} AS sent
         FROM projects p
         JOIN project_files pf ON pf.project_id = p.id AND pf.parent_folder_id IS NULL AND pf.deleted_at IS NULL
          AND pf.upload_status IN ('private', 'pending', 'failed')
         LEFT JOIN project_workspace_rollout_state s ON s.project_id = pf.project_id
        WHERE p.kind = 'inbox'
          AND pf.private_chat_id IS NOT NULL
          AND NOT (COALESCE(pf.metadata, '{}'::jsonb) ? '${PRIVATE_CHAT_FILE_SENT_KEY}')
          AND pf.created_at < NOW() - ($1::integer * INTERVAL '1 day')
          AND (pf.purge_started_at IS NULL OR pf.purge_started_at < NOW() - ($2::integer * INTERVAL '1 minute'))
          AND ${WORKSPACE_ROLLOUT_FENCE_PROJECTOR_CLAIM_EXCLUSION_SQL}
        ORDER BY pf.created_at ASC
        FOR UPDATE OF pf SKIP LOCKED
        LIMIT $3`,
      [UNSENT_PRIVATE_CHAT_FILE_RETENTION_DAYS, STALE_CLAIM_MINUTES, BATCH_SIZE],
    );
    const sent = candidates.rows.filter((row) => row.sent).map((row) => row.id);
    if (sent.length > 0) await markSent(client, sent);
    const unsent = candidates.rows.filter((row) => !row.sent).map((row) => row.id);
    const claimed =
      unsent.length > 0
        ? await client.query<Claim>(
            `UPDATE project_files SET purge_started_at = NOW()
              WHERE id = ANY($1::uuid[])
              RETURNING id::text, purge_started_at::text`,
            [unsent],
          )
        : { rows: [] };
    await client.query("COMMIT");
    return { claims: claimed.rows, scanned: candidates.rows.length };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * A deleted DM message takes its files with it: clearing the sent mark makes them sweep
 * candidates again, so the next pass removes each one no other message of the DM still carries
 * (after the grace period, like any unsent file). Called after the message is deleted.
 */
export async function releasePrivateChatFilesOfDeletedMessage(
  pool: PgPool,
  chatId: string,
  fileIds: readonly string[],
): Promise<void> {
  if (fileIds.length === 0) return;
  await withProjection(pool, (client) =>
    client.query(
      // No `? 'sent'` filter: an UPDATE skips a row whose snapshot fails its WHERE without waiting
      // for its lock, so a sweep marking the file right now would put the mark back afterwards.
      // Matching every file makes this wait for that sweep and clear the mark it just wrote.
      `UPDATE project_files
          SET metadata = COALESCE(metadata, '{}'::jsonb) - '${PRIVATE_CHAT_FILE_SENT_KEY}'
        WHERE id = ANY($1::uuid[]) AND private_chat_id = $2`,
      [fileIds, chatId],
    ),
  );
}

/**
 * Marks files sent, re-checking in this statement's own snapshot that a message still carries
 * each one: a message deleted since the caller looked leaves its file unmarked, so the next pass
 * re-checks it. A delete that commits after this snapshot waits on this row lock, then clears it.
 */
async function markSent(client: Pick<PgPool, "query">, fileIds: string[]): Promise<void> {
  await client.query(
    `UPDATE project_files pf
        SET metadata = COALESCE(pf.metadata, '{}'::jsonb) || jsonb_build_object('${PRIVATE_CHAT_FILE_SENT_KEY}', true),
            purge_started_at = NULL
      WHERE pf.id = ANY($1::uuid[]) AND pf.private_chat_id IS NOT NULL AND ${ON_A_MESSAGE_SQL}`,
    [fileIds],
  );
}

async function removeClaimedFile(pool: PgPool, storage: StorageDriver, claim: Claim): Promise<boolean> {
  // A fresh snapshot after the claim committed: a message sent before it is visible now, and
  // none can be sent after it.
  // The stored path is read now, not at claim time: an upload that settled meanwhile moved it.
  const onMessage = await pool.query<{ sent: boolean; storage_path: string | null }>(
    `SELECT ${ON_A_MESSAGE_SQL} AS sent, pf.storage_path
       FROM project_files pf WHERE pf.id = $1 AND pf.purge_started_at::text = $2`,
    [claim.id, claim.purge_started_at],
  );
  const row = onMessage.rows[0];
  if (!row) return false;
  if (row.sent) {
    // Lock first, so markSent's re-check reads a snapshot taken after any delete that beat the lock.
    await withProjection(pool, async (client) => {
      await client.query("SELECT 1 FROM project_files WHERE id = $1 FOR UPDATE", [claim.id]);
      await markSent(client, [claim.id]);
    });
    return false;
  }
  await queueUploadCleanupForFile(pool, claim.id);
  if (row.storage_path) await storage.delete(row.storage_path);
  const deleted = await withProjection(pool, (client) =>
    client.query(
      "DELETE FROM project_files WHERE id = $1 AND purge_started_at::text = $2 AND private_chat_id IS NOT NULL",
      [claim.id, claim.purge_started_at],
    ),
  );
  return (deleted.rowCount ?? 0) > 0;
}

async function withProjection<T>(pool: PgPool, write: (client: Pick<PgPool, "query">) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await authorizeWorkspaceSyncProjection(client);
    const result = await write(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
