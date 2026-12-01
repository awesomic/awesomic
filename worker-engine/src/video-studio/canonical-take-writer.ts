import type { PoolClient } from "pg";
import { writeCanonicalProjectFileInTransaction } from "../agent/workspace-sync.ts";
import type { StorageDriver } from "../storage/driver.ts";

export interface CanonicalTakeWriterInput {
  projectId: string;
  teamId: string;
  shotId: string;
  bytes?: Uint8Array | ArrayBuffer;
  stream?: ReadableStream<Uint8Array>;
  mimeType: string;
  jobId: string;
  extension: string;
}

export interface CanonicalTakeWriterDeps {
  client: PoolClient;
  storage?: StorageDriver;
  writeFile?: typeof writeCanonicalProjectFileInTransaction;
}

export interface CanonicalTake {
  fileId: string;
  versionId: string;
  path: string;
  storagePath: string;
  sizeBytes: number;
  created: boolean;
}

/** The take's project path, known before any lock so its bytes can reach the Drive first. */
export function canonicalTakePath(input: Pick<CanonicalTakeWriterInput, "shotId" | "jobId" | "extension">): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.jobId)) {
    throw new Error("Canonical take job identity is invalid");
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(input.shotId) || !/^[a-zA-Z0-9]+$/.test(input.extension)) {
    throw new Error("Canonical take path is unsafe");
  }
  return `video/assets/shots/${input.shotId}/take-${input.jobId}.${input.extension}`;
}

export async function writeCanonicalTake(
  deps: CanonicalTakeWriterDeps,
  input: CanonicalTakeWriterInput,
): Promise<CanonicalTake> {
  const bytes = input.bytes
    ? input.bytes instanceof Uint8Array
      ? input.bytes
      : new Uint8Array(input.bytes)
    : input.stream
      ? new Uint8Array(await new Response(input.stream).arrayBuffer())
      : new Uint8Array();
  if (bytes.byteLength === 0) throw new Error("Generated take content was empty");
  const path = canonicalTakePath(input);
  const written = await (deps.writeFile ?? writeCanonicalProjectFileInTransaction)(
    deps.client,
    {
      teamId: input.teamId,
      projectId: input.projectId,
      path,
      bytes,
      mimeType: input.mimeType,
      metadata: { shot_id: input.shotId, generation_job_id: input.jobId },
    },
    deps.storage,
  );
  return {
    fileId: written.fileId,
    versionId: written.versionId,
    path: written.path,
    storagePath: written.storagePath,
    sizeBytes: bytes.byteLength,
    created: written.created,
  };
}
