import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureProbedDriveWrite } from "@/project-files/__tests__/drive-write-probe.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import {
  CHAT_ATTACHMENT_UPLOAD_PURPOSE,
  projectWorkspaceChatAttachment,
  releaseWorkspaceChatAttachmentCandidate,
} from "../workspace-chat-attachment-projection.ts";

const PROJECT_ID = "00000000-0000-4000-8000-000000000001";
const FILE_ID = "00000000-0000-4000-8000-000000000002";
const VERSION_ID = "00000000-0000-4000-8000-000000000003";

describe("workspace chat attachment projection", () => {
  const cleanup: string[] = [];
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  test("writes exact canonical bytes before committing the marked Files projection", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-projection-"));
    cleanup.push(artifactsRoot);
    const db = new ProjectionDb();
    const bytes = new TextEncoder().encode("pixel bytes");
    const result = await projectWorkspaceChatAttachment(db.pool(), {
      artifactsRoot,
      projectId: PROJECT_ID,
      fileId: FILE_ID,
      storage: storageFor(bytes),
      binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
    });

    expect(result).toEqual({ fileId: FILE_ID, versionId: VERSION_ID, name: "image.png", path: "image.png" });
    expect(await readFile(join(artifactsRoot, "projects", PROJECT_ID, "image.png"))).toEqual(Buffer.from(bytes));
    expect(db.marked).toBe(true);
    expect(db.committed).toBe(true);
    expect(db.activated).toBe(true);
  });

  test("on a project VM the Drive lease opens and refreshes outside the projection transaction", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-drive-"));
    cleanup.push(artifactsRoot);
    const db = new ProjectionDb();
    const { fake, steps } = configureProbedDriveWrite(() => db.inTransaction);
    try {
      await projectWorkspaceChatAttachment(db.pool(), {
        artifactsRoot,
        projectId: PROJECT_ID,
        fileId: FILE_ID,
        storage: storageFor(new TextEncoder().encode("pixel bytes")),
        binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
      });
    } finally {
      configureDriveWriteThrough(null);
    }
    expect(db.committed).toBe(true);
    expect(fake.paths(PROJECT_ID)).toEqual(["image.png"]);
    expect(steps).toEqual([
      { step: "bootstrap", locked: false },
      { step: "refresh", locked: false },
    ]);
  });

  // The Drive stream used to run inside the transaction after `projects FOR
  // UPDATE` (a pool slot and the project lock held for the whole upload),
  // replace a Drive-only file at the chosen name, and still write a host copy.
  test("on a project VM the bytes reach the Drive under a free name before the transaction, with no host copy", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-drive-free-"));
    cleanup.push(artifactsRoot);
    const db = new ProjectionDb();
    const { fake } = configureProbedDriveWrite(() => db.inTransaction);
    const agent = await fake.access.open({ projectId: PROJECT_ID, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    await agent.writeFile("image.png", new TextEncoder().encode("agent file"));
    await agent.release();
    const streamedInTransaction: boolean[] = [];
    const stream = fake.state.runAsApp;
    fake.state.runAsApp = async (command) => {
      streamedInTransaction.push(db.inTransaction);
      return stream(command);
    };
    try {
      const result = await projectWorkspaceChatAttachment(db.pool(), {
        artifactsRoot,
        projectId: PROJECT_ID,
        fileId: FILE_ID,
        storage: storageFor(new TextEncoder().encode("pixel bytes")),
        binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
      });
      expect(result.name).toBe("image (1).png");
    } finally {
      configureDriveWriteThrough(null);
    }
    expect(streamedInTransaction).toEqual([false]);
    expect(new TextDecoder().decode(fake.fileBytes(PROJECT_ID, "image.png") ?? new Uint8Array())).toBe("agent file");
    expect(fake.paths(PROJECT_ID)).toEqual(["image (1).png", "image.png"]);
    expect(db.committed).toBe(true);
    expect(await readdir(join(artifactsRoot, "projects", PROJECT_ID)).catch(() => [])).toEqual([]);
  });

  /** The VM's stream fetch lands `bytes` at the temp path the command names. */
  function streamBytes(fake: ReturnType<typeof configureProbedDriveWrite>["fake"], bytes: string) {
    fake.state.runAsApp = async (command) => {
      const lease = await fake.access.open({ projectId: PROJECT_ID, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      await lease.writeFile(command.args[3] ?? "", new TextEncoder().encode(bytes));
      await lease.release();
      return { exitCode: 0, stdout: "", stderr: "" };
    };
  }

  // Production 02.11: the VM's curl of an attachment from the broker reset (exit 56)
  // or timed out (exit 28); the raw throw crashed the turn job on every delivery
  // and the chat ended in "retries were exhausted".
  test("on a project VM an attachment the VM cannot pull from the broker lands in Files owed, and the turn goes on", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-drive-owed-"));
    cleanup.push(artifactsRoot);
    const db = new ProjectionDb();
    const { fake } = configureProbedDriveWrite(() => db.inTransaction);
    fake.state.runAsApp = async () => ({ exitCode: 56, stdout: "", stderr: "curl: (56) Recv failure" });
    try {
      const result = await projectWorkspaceChatAttachment(db.pool(), {
        artifactsRoot,
        projectId: PROJECT_ID,
        fileId: FILE_ID,
        storage: storageFor(new TextEncoder().encode("pixel bytes")),
        binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
      });
      expect(result).toEqual({ fileId: FILE_ID, versionId: VERSION_ID, name: "image.png", path: "image.png" });
    } finally {
      configureDriveWriteThrough(null);
    }
    expect(db.activated).toBe(true);
    // Marked inside the activation transaction, so no refresh ever sees the row active and not owed.
    expect(db.owed).toEqual([{ fileId: FILE_ID, versionId: VERSION_ID, inTransaction: true }]);
    expect(db.committed).toBe(true);
    expect(fake.paths(PROJECT_ID)).toEqual([]);
  });

  test("an owed attachment claims a name the Drive does not hold, never an agent's Drive-only file", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-drive-owed-name-"));
    cleanup.push(artifactsRoot);
    const db = new ProjectionDb();
    const { fake } = configureProbedDriveWrite(() => db.inTransaction);
    const agent = await fake.access.open({ projectId: PROJECT_ID, reason: PROJECT_DRIVE_LEASE_REASONS.Turn });
    await agent.writeFile("image.png", new TextEncoder().encode("agent file"));
    await agent.release();
    fake.state.runAsApp = async () => ({ exitCode: 28, stdout: "", stderr: "" });
    try {
      const result = await projectWorkspaceChatAttachment(db.pool(), {
        artifactsRoot,
        projectId: PROJECT_ID,
        fileId: FILE_ID,
        storage: storageFor(new TextEncoder().encode("pixel bytes")),
        binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
      });
      expect(result.name).toBe("image (1).png");
    } finally {
      configureDriveWriteThrough(null);
    }
    expect(db.owed).toEqual([{ fileId: FILE_ID, versionId: VERSION_ID, inTransaction: true }]);
    expect(new TextDecoder().decode(fake.fileBytes(PROJECT_ID, "image.png") ?? new Uint8Array())).toBe("agent file");
  });

  test("a Drive failure that is not the broker stream still fails the projection", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-drive-other-"));
    cleanup.push(artifactsRoot);
    const db = new ProjectionDb();
    const { fake } = configureProbedDriveWrite(() => db.inTransaction);
    fake.state.runAsApp = async () => {
      throw new Error("sandbox command transport failed");
    };
    try {
      await expect(
        projectWorkspaceChatAttachment(db.pool(), {
          artifactsRoot,
          projectId: PROJECT_ID,
          fileId: FILE_ID,
          storage: storageFor(new TextEncoder().encode("pixel bytes")),
          binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
        }),
      ).rejects.toThrow("sandbox command transport failed");
    } finally {
      configureDriveWriteThrough(null);
    }
    expect(db.activated).toBe(false);
    expect(db.owed).toEqual([]);
  });

  test("on a project VM a failed projection keeps a chat's edit made to the placed file in the gap", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-drive-edit-"));
    cleanup.push(artifactsRoot);
    const db = new ProjectionDb({ failActivation: true });
    const { fake } = configureProbedDriveWrite(() => db.inTransaction);
    // Different bytes than the attachment's: a chat rewrote image.png before the rollback ran.
    streamBytes(fake, "chat's edit");
    try {
      await expect(
        projectWorkspaceChatAttachment(db.pool(), {
          artifactsRoot,
          projectId: PROJECT_ID,
          fileId: FILE_ID,
          storage: storageFor(new TextEncoder().encode("pixel bytes")),
          binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
        }),
      ).rejects.toThrow("activation failed");
    } finally {
      configureDriveWriteThrough(null);
    }
    expect(new TextDecoder().decode(fake.fileBytes(PROJECT_ID, "image.png") ?? new Uint8Array())).toBe("chat's edit");
  });

  test("on a project VM a failed projection removes the file it placed on the Drive", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-drive-fail-"));
    cleanup.push(artifactsRoot);
    const db = new ProjectionDb({ failActivation: true });
    const { fake } = configureProbedDriveWrite(() => db.inTransaction);
    streamBytes(fake, "pixel bytes");
    try {
      await expect(
        projectWorkspaceChatAttachment(db.pool(), {
          artifactsRoot,
          projectId: PROJECT_ID,
          fileId: FILE_ID,
          storage: storageFor(new TextEncoder().encode("pixel bytes")),
          binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
        }),
      ).rejects.toThrow("activation failed");
    } finally {
      configureDriveWriteThrough(null);
    }
    expect(fake.paths(PROJECT_ID)).toEqual([]);
    expect(db.rolledBack).toBe(true);
  });

  test("removes only its exact canonical candidate when the durable projection fails", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-rollback-"));
    cleanup.push(artifactsRoot);
    const db = new ProjectionDb({ failActivation: true });
    const bytes = new TextEncoder().encode("rollback me");
    db.checksum = createHash("sha256").update(bytes).digest("hex");

    await expect(
      projectWorkspaceChatAttachment(db.pool(), {
        artifactsRoot,
        projectId: PROJECT_ID,
        fileId: FILE_ID,
        storage: storageFor(bytes),
        binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
      }),
    ).rejects.toThrow("activation failed");

    await expect(readFile(join(artifactsRoot, "projects", PROJECT_ID, "image.png"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(db.rolledBack).toBe(true);
    expect(db.commitCount).toBe(1);
  });

  test("reuses the durable candidate after an unknown commit instead of orphaning a suffixed copy", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-retry-"));
    cleanup.push(artifactsRoot);
    const db = new ProjectionDb({ failProjectionCommitOnce: true });
    const bytes = new TextEncoder().encode("pixel bytes");
    const input = {
      artifactsRoot,
      projectId: PROJECT_ID,
      fileId: FILE_ID,
      storage: storageFor(bytes),
      binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
    };

    await expect(projectWorkspaceChatAttachment(db.pool(), input)).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_ATTACHMENT_PARTIAL_COMMIT",
    });
    expect(await readFile(join(artifactsRoot, "projects", PROJECT_ID, "image.png"))).toEqual(Buffer.from(bytes));

    const retried = await projectWorkspaceChatAttachment(db.pool(), input);
    expect(retried.name).toBe("image.png");
    await expect(readFile(join(artifactsRoot, "projects", PROJECT_ID, "image (1).png"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("never adopts a matching-byte hardlink as the durable canonical file", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-hardlink-"));
    cleanup.push(artifactsRoot);
    const bytes = new TextEncoder().encode("pixel bytes");
    const workspace = join(artifactsRoot, "projects", PROJECT_ID);
    const outside = join(artifactsRoot, "outside.png");
    await writeFile(outside, bytes);
    await mkdir(workspace, { recursive: true });
    await link(outside, join(workspace, "image.png"));
    const db = new ProjectionDb({ existingCandidate: true });

    const projected = await projectWorkspaceChatAttachment(db.pool(), {
      artifactsRoot,
      projectId: PROJECT_ID,
      fileId: FILE_ID,
      storage: storageFor(bytes),
      binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
    });

    expect(projected.name).toBe("image (1).png");
    expect(await readFile(outside)).toEqual(Buffer.from(bytes));
    expect(await readFile(join(workspace, "image (1).png"))).toEqual(Buffer.from(bytes));
  });

  test("retries a failed projection through the original durable message binding", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-turn-retry-"));
    cleanup.push(artifactsRoot);
    const bytes = new TextEncoder().encode("pixel bytes");
    const db = new ProjectionDb();
    const binding = { sessionId: PROJECT_ID, messageId: VERSION_ID };

    await expect(
      projectWorkspaceChatAttachment(db.pool(), {
        artifactsRoot,
        projectId: PROJECT_ID,
        fileId: FILE_ID,
        storage: { getStream: async () => Promise.reject(new Error("storage temporarily unavailable")) } as never,
        binding,
      }),
    ).rejects.toThrow("storage temporarily unavailable");

    const retried = await projectWorkspaceChatAttachment(db.pool(), {
      artifactsRoot,
      projectId: PROJECT_ID,
      fileId: FILE_ID,
      storage: storageFor(bytes),
      binding,
    });
    expect(retried.name).toBe("image.png");
    expect(await readFile(join(artifactsRoot, "projects", PROJECT_ID, "image.png"))).toEqual(Buffer.from(bytes));
  });

  test("streams attachments above the workspace-sync document cap without buffering or rejecting them", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-large-"));
    cleanup.push(artifactsRoot);
    const bytes = Buffer.alloc(20 * 1024 * 1024 + 1, 7);
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const db = new ProjectionDb({ sizeBytes: bytes.byteLength, checksum });

    await projectWorkspaceChatAttachment(db.pool(), {
      artifactsRoot,
      projectId: PROJECT_ID,
      fileId: FILE_ID,
      storage: storageFor(bytes),
      binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
    });

    expect((await readFile(join(artifactsRoot, "projects", PROJECT_ID, "image.png"))).byteLength).toBe(
      bytes.byteLength,
    );
  });

  test("uses a named purpose that cannot collide with manual Files metadata", () => {
    expect(CHAT_ATTACHMENT_UPLOAD_PURPOSE).toBe("chat_attachment");
  });

  test("releases only the exact pre-durable turn reservation", async () => {
    const db = new ProjectionDb({ existingCandidate: true });

    await expect(
      releaseWorkspaceChatAttachmentCandidate(db.pool(), {
        projectId: PROJECT_ID,
        fileId: FILE_ID,
        binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
      }),
    ).resolves.toBe(true);
    expect(db.marked).toBe(true);
    expect(db.candidateReserved).toBe(false);
  });

  test("returns every pooled client when the workspace directory cannot be opened", async () => {
    const db = new ProjectionDb({ existingCandidate: true });
    const missingRoot = join(tmpdir(), "chat-attachment-absent-root", "never-created");

    await expect(
      projectWorkspaceChatAttachment(db.pool(), {
        artifactsRoot: missingRoot,
        projectId: PROJECT_ID,
        fileId: FILE_ID,
        storage: storageFor(new TextEncoder().encode("pixel bytes")),
        binding: { sessionId: PROJECT_ID, messageId: VERSION_ID },
      }),
    ).rejects.toThrow();

    expect(db.releasedClients).toBe(db.checkedOutClients);
  });
});

class ProjectionDb {
  marked = false;
  inTransaction = false;
  committed = false;
  commitCount = 0;
  rolledBack = false;
  activated = false;
  owed: Array<{ fileId: string; versionId: string; inTransaction: boolean }> = [];
  candidateReserved = false;
  checkedOutClients = 0;
  releasedClients = 0;
  checksum = createHash("sha256").update("pixel bytes").digest("hex");

  constructor(
    private readonly options: {
      failActivation?: boolean;
      failProjectionCommitOnce?: boolean;
      sizeBytes?: number;
      checksum?: string;
      existingCandidate?: boolean;
    } = {},
  ) {
    if (options.checksum) this.checksum = options.checksum;
    this.candidateReserved = options.existingCandidate === true;
  }

  pool() {
    const client = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql === "BEGIN") {
          this.inTransaction = true;
          return { rows: [] };
        }
        if (sql === "COMMIT" || sql === "ROLLBACK") this.inTransaction = false;
        if (sql === "COMMIT") {
          if (this.options.failProjectionCommitOnce && this.commitCount === 1) {
            this.options.failProjectionCommitOnce = false;
            throw new Error("commit outcome unknown");
          }
          this.committed = true;
          this.commitCount += 1;
          return { rows: [] };
        }
        if (sql === "ROLLBACK") {
          this.rolledBack = true;
          return { rows: [] };
        }
        if (sql === "SELECT set_config($1, 'on', true)") {
          this.marked = params?.[0] === "somic.workspace_sync_projection";
          return { rows: [] };
        }
        if (sql.includes("SELECT workspace_model_enabled FROM projects")) {
          return { rows: [{ workspace_model_enabled: true }] };
        }
        if (sql.includes("project_workspace_rollout_state")) {
          return { rows: [{ origin: "migrated_project", state: "enabled" }] };
        }
        if (sql.includes("FROM agent_messages am")) return { rows: [{ id: VERSION_ID }] };
        if (sql.includes("SELECT name FROM project_files") && !sql.includes("mime_type")) return { rows: [] };
        if (sql.includes("SELECT metadata, uploaded_by")) {
          return {
            rows: [
              {
                uploaded_by: null,
                metadata: {
                  chat_attachment_ready: true,
                  ...(this.candidateReserved
                    ? {
                        chat_attachment_candidate_path: "image.png",
                        chat_attachment_session_id: PROJECT_ID,
                        chat_attachment_message_id: VERSION_ID,
                      }
                    : {}),
                },
              },
            ],
          };
        }
        if (sql.includes("SELECT name, mime_type, size_bytes")) {
          return {
            rows: [
              {
                name: "image.png",
                mime_type: "image/png",
                size_bytes: this.options.sizeBytes ?? 11,
                storage_path: "uploads/image.png",
                uploaded_by: null,
                metadata: {
                  chat_attachment_ready: true,
                  chat_attachment_checksum_sha256: this.checksum,
                  chat_attachment_session_id: PROJECT_ID,
                  chat_attachment_message_id: VERSION_ID,
                  ...(this.committed || this.candidateReserved ? { chat_attachment_candidate_path: "image.png" } : {}),
                },
              },
            ],
          };
        }
        if (sql.includes("metadata = COALESCE(metadata, '{}'::jsonb) - $2::text[]")) {
          this.candidateReserved = false;
          return { rows: [{ id: FILE_ID }] };
        }
        if (sql.includes("INSERT INTO project_file_versions")) return { rows: [{ id: VERSION_ID }] };
        if (sql.includes("AS skipped(file_id, version_id)")) {
          const [fileIds, versionIds] = [params?.[2] as string[], params?.[3] as string[]];
          this.owed.push(
            ...fileIds.map((fileId, index) => ({
              fileId,
              versionId: versionIds[index] as string,
              inTransaction: this.inTransaction,
            })),
          );
          return { rows: [] };
        }
        if (sql.includes("UPDATE project_files SET") && sql.includes("upload_status = 'active'")) {
          if (this.options.failActivation) throw new Error("activation failed");
          this.activated = true;
          return { rows: [{ id: FILE_ID }] };
        }
        return { rows: [] };
      },
      release: () => {
        this.releasedClients += 1;
      },
    };
    return {
      connect: async () => {
        this.checkedOutClients += 1;
        return client;
      },
    } as never;
  }
}

function storageFor(bytes: Uint8Array) {
  const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return {
    getStream: async () => new Response(body).body as ReadableStream,
  } as never;
}
