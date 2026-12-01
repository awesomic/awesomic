import { maxWorkspaceFileBytes } from "../agent/workspace-file-limits.ts";
import type { PgPool } from "../db/pool.ts";
import { recordBootstrapSkippedRows } from "../project-files/drive-mirror-files-store.ts";
import {
  type BackgroundFilesWrite,
  type FilesDriveWrite,
  openBackgroundFilesWrite,
} from "../project-files/drive-write-through.ts";
import { createLogger } from "../shared/logger.ts";
import type { StorageDriver } from "../storage/driver.ts";
import { getStorageDriver } from "../storage/index.ts";
import {
  type CanonicalTake,
  type CanonicalTakeWriterInput,
  canonicalTakePath,
  writeCanonicalTake,
} from "./canonical-take-writer.ts";

const log = createLogger("canonical-generation-completion");

interface GenerationClaim {
  id: string;
  attempts: number;
  project_id: string | null;
  team_id: string;
}

type GenerationOutput = Omit<CanonicalTakeWriterInput, "projectId" | "teamId" | "jobId"> & {
  costUsd?: number;
  model: string | null;
};

async function readTakeBytes(output: GenerationOutput): Promise<Uint8Array> {
  const maxBytes = maxWorkspaceFileBytes({ path: `take.${output.extension}`, mimeType: output.mimeType });
  let bytes = output.bytes ? new Uint8Array(output.bytes) : new Uint8Array();
  if (!output.bytes && output.stream) {
    const reader = output.stream.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > maxBytes) throw new Error("Generated take exceeds the workspace file limit");
        chunks.push(next.value);
      }
      bytes = Buffer.concat(chunks, size);
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  if (!bytes.byteLength || bytes.byteLength > maxBytes)
    throw new Error("Generated take is empty or exceeds the workspace file limit");
  return bytes;
}

/**
 * Publish only while this exact claim owns the locked job; storage is not transactional.
 * A take on a project VM goes to the Drive too, or the agent never sees it and
 * the next full mirror refresh trashes its Files row. A sleeping or busy VM is
 * never woken or waited on: the take is marked owed, so the mirror keeps it and
 * the next attach copies it.
 */
export async function completeCanonicalGeneration(
  deps: { pool: PgPool; storage?: StorageDriver; writeTake?: typeof writeCanonicalTake },
  claim: GenerationClaim,
  output: GenerationOutput,
): Promise<Awaited<ReturnType<typeof writeCanonicalTake>> | null> {
  if (!claim.project_id) throw new Error("Canonical generation requires a project");
  const projectId = claim.project_id;
  // Read and staged on the Drive before the job row lock: no stream ever runs under it.
  const bytes = await readTakeBytes(output);
  // Opened before any lock: the Drive bootstrap gate and the per-path refresh on dispose use other connections.
  const write = await openBackgroundFilesWrite(projectId);
  let staged = await stageTake(write.drive, () => ({
    path: canonicalTakePath({ ...output, jobId: claim.id }),
    bytes,
    teamId: claim.team_id,
    storage: deps.storage ?? getStorageDriver(),
  }));
  const client = await deps.pool.connect().catch(async (error) => {
    await discardStaged(write, staged);
    await write[Symbol.asyncDispose]();
    throw error;
  });
  try {
    await client.query("BEGIN");
    const lock = await client.query<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM video_generation_jobs WHERE id = $1 FOR UPDATE`,
      [claim.id],
    );
    const current = lock.rows[0];
    if (
      !current ||
      current.attempts !== claim.attempts ||
      (current.status !== "running" && current.status !== "polling")
    ) {
      await client.query("ROLLBACK");
      return null;
    }
    const take = await (deps.writeTake ?? writeCanonicalTake)(
      { client, storage: deps.storage },
      { ...output, bytes, stream: undefined, projectId, teamId: claim.team_id, jobId: claim.id },
    );
    const temp = staged;
    staged = null;
    if (!(await placeTakeOnDrive(write, temp, take))) {
      await recordBootstrapSkippedRows(client, projectId, [{ fileId: take.fileId, versionId: take.versionId }]);
    }
    await client.query(
      `UPDATE video_generation_jobs
          SET status = 'completed', result_file_id = $2, cost_usd = $3,
              model = COALESCE(model, $4), error = NULL, updated_at = NOW()
        WHERE id = $1`,
      [claim.id, take.fileId, output.costUsd ?? null, output.model],
    );
    await client.query("COMMIT");
    return take;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    // A COMMIT error can mean success with a lost acknowledgement. Never delete
    // a file or storage key here: it may now be the accepted durable result.
    throw error;
  } finally {
    client.release();
    await discardStaged(write, staged);
    await write[Symbol.asyncDispose]();
  }
}

/** The take's bytes in a hidden Drive temp, or null (no Drive write, or a hiccup that leaves it owed). */
async function stageTake(
  drive: FilesDriveWrite | null,
  file: () => Parameters<FilesDriveWrite["stageBytes"]>[0],
): Promise<string | null> {
  if (!drive) return null;
  try {
    return await drive.stageBytes(file());
  } catch (error) {
    log.warn("generated take could not be staged on the Drive; it stays owed", { error: String(error) });
    return null;
  }
}

async function discardStaged(write: BackgroundFilesWrite, temp: string | null): Promise<void> {
  if (write.drive && temp) await write.drive.lease.remove(temp).catch(() => undefined);
}

/** True when the take is on the Drive, needs none, or the first bootstrap copies it; false leaves it owed. */
async function placeTakeOnDrive(write: BackgroundFilesWrite, temp: string | null, take: CanonicalTake) {
  if (write.owed) return false;
  if (!write.drive) return true;
  if (!temp) return false;
  try {
    return (await write.drive.placeStaged(temp, take.path, { replace: true })) === "renamed";
  } catch (error) {
    // A paid take is never dropped for a Drive hiccup: it stays owed and the next attach copies it.
    log.warn("generated take did not reach the Drive; it stays owed", { path: take.path, error: String(error) });
    return false;
  }
}
