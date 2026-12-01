import { describe, expect, test } from "bun:test";
import {
  CHAT_ATTACHMENT_MESSAGE_ID_METADATA_KEY,
  CHAT_ATTACHMENT_READY_METADATA_KEY,
  CHAT_ATTACHMENT_SESSION_ID_METADATA_KEY,
  CHAT_ATTACHMENT_UPLOAD_PURPOSE,
} from "@/agent/chat-attachment-contract.ts";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { createFileContentHandlers } from "@/api/routes/files-content-handlers.ts";
import { type FileRow, stagedChatAttachmentBinding } from "@/api/routes/files-helpers.ts";
import type { StorageDriver } from "@/storage/index.ts";

const FILE_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_ID = "33333333-3333-4333-8333-333333333333";
const MESSAGE_ID = "44444444-4444-4444-8444-444444444444";

const boundMetadata = {
  [CHAT_ATTACHMENT_READY_METADATA_KEY]: true,
  [CHAT_ATTACHMENT_SESSION_ID_METADATA_KEY]: SESSION_ID,
  [CHAT_ATTACHMENT_MESSAGE_ID_METADATA_KEY]: MESSAGE_ID,
};

function stagedFile(overrides: Partial<FileRow> = {}): FileRow {
  return {
    id: FILE_ID,
    project_id: PROJECT_ID,
    kind: "upload",
    name: "image (2).png",
    mime_type: "image/png",
    size_bytes: 5,
    storage_path: "teams/team-1/projects/project-1/files/file-1/upload.png",
    purpose: CHAT_ATTACHMENT_UPLOAD_PURPOSE,
    metadata: boundMetadata,
    upload_status: "pending",
    deleted_at: null,
    ...overrides,
  } as FileRow;
}

function projectAccess(): ProjectAccessContext {
  return { userId: "user-2", projectId: PROJECT_ID } as ProjectAccessContext;
}

function handlersFor(file: FileRow, { messageDurable = true } = {}) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  let storageReads = 0;
  const storage = {
    getStream: async () => {
      storageReads += 1;
      return new Response("bytes").body as ReadableStream;
    },
  } as unknown as StorageDriver;
  const handlers = createFileContentHandlers({
    pool: {
      query: async (sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        return { rows: messageDurable ? [{ "?column?": 1 }] : [] };
      },
    } as never,
    fileIdFromUrl: () => FILE_ID,
    versionNumberFromUrl: () => 1,
    loadFile: async () => file,
    storage,
  });
  return { handlers, queries, storageReads: () => storageReads };
}

const streamUrl = `http://studio.test/files/${FILE_ID}/stream`;

describe("stagedChatAttachmentBinding", () => {
  test("returns the reserved message of an assembled chat attachment", () => {
    expect(stagedChatAttachmentBinding(stagedFile())).toEqual({ sessionId: SESSION_ID, messageId: MESSAGE_ID });
  });

  test("ignores anything that is not an assembled, reserved chat attachment", () => {
    for (const overrides of [
      { upload_status: "active" },
      { upload_status: "failed" },
      { purpose: null },
      { storage_path: null },
      { size_bytes: null },
      { metadata: null },
      { metadata: { ...boundMetadata, [CHAT_ATTACHMENT_READY_METADATA_KEY]: false } },
      { metadata: { [CHAT_ATTACHMENT_READY_METADATA_KEY]: true } },
      { metadata: { ...boundMetadata, [CHAT_ATTACHMENT_MESSAGE_ID_METADATA_KEY]: "" } },
    ] as Array<Partial<FileRow>>) {
      expect(stagedChatAttachmentBinding(stagedFile(overrides))).toBeNull();
    }
  });
});

describe("GET /files/:id/stream for a staged chat attachment", () => {
  test("serves the image once its user message is durable, while the turn is still queued", async () => {
    const { handlers, queries } = handlersFor(stagedFile());
    const response = await handlers.stream(new Request(streamUrl), projectAccess());

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(await response.text()).toBe("bytes");
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain("agent_messages");
    expect(queries[0]?.params).toEqual([MESSAGE_ID, SESSION_ID]);
  });

  test("stays hidden while the reserved message is not durable", async () => {
    const { handlers, storageReads } = handlersFor(stagedFile(), { messageDurable: false });
    await expect(handlers.stream(new Request(streamUrl), projectAccess())).rejects.toThrow();
    await expect(handlers.download(new Request(streamUrl), projectAccess())).rejects.toThrow();
    expect(storageReads()).toBe(0);
  });

  test("an unreserved staged upload is never served and never probes messages", async () => {
    const { handlers, queries, storageReads } = handlersFor(
      stagedFile({ metadata: { [CHAT_ATTACHMENT_READY_METADATA_KEY]: true } }),
    );
    await expect(handlers.stream(new Request(streamUrl), projectAccess())).rejects.toThrow();
    expect(queries).toEqual([]);
    expect(storageReads()).toBe(0);
  });

  test("a version pin cannot reach staged bytes", async () => {
    const { handlers, queries, storageReads } = handlersFor(stagedFile());
    await expect(
      handlers.stream(new Request(`${streamUrl}?video_version=${MESSAGE_ID}`), projectAccess()),
    ).rejects.toThrow();
    expect(queries).toEqual([]);
    expect(storageReads()).toBe(0);
  });

  test("the lightbox download serves the same bound bytes", async () => {
    const { handlers } = handlersFor(stagedFile());
    const response = await handlers.download(new Request(streamUrl), projectAccess());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("bytes");
  });
});
