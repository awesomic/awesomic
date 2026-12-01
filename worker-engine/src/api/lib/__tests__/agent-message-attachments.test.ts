import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/errors.ts";
import { resolvePromptAttachments } from "../agent-message-attachments.ts";

describe("agent message attachment resolution", () => {
  test("rejects a stale source before canonical workspace lookup", async () => {
    const queries: string[] = [];
    const pool = fakePool((sql) => {
      queries.push(sql);
      return { rows: [] };
    });

    await expect(
      resolvePromptAttachments(pool, {
        projectId: randomUUID(),
        attachments: [{ type: "file", fileId: randomUUID() }],
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: "attachment file must exist in this project",
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("FROM project_files");
  });

  test("rejects a stale image mask before canonical workspace lookup", async () => {
    const sourceId = randomUUID();
    const queries: string[] = [];
    const pool = fakePool((sql) => {
      queries.push(sql);
      return { rows: [{ id: sourceId, kind: "upload", name: "source.png", mime_type: "image/png" }] };
    });

    await expect(
      resolvePromptAttachments(pool, {
        projectId: randomUUID(),
        attachments: [{ type: "image", fileId: sourceId, mask: { fileId: randomUUID() } }],
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: "attachment mask must exist in this project",
    });
    expect(queries).toHaveLength(1);
  });

  test("returns the canonical nested path for an active workspace-native file", async () => {
    const projectId = randomUUID();
    const fileId = randomUUID();
    let queryIndex = 0;
    const activeRow = {
      id: fileId,
      kind: "upload",
      name: "brief.txt",
      mime_type: "text/plain",
      upload_status: "active",
      purpose: null,
      uploaded_by: null,
    };
    const pool = fakePool(() => {
      queryIndex += 1;
      if (queryIndex <= 2) return { rows: [activeRow] };
      if (queryIndex === 3) return { rows: [{ workspace_model_enabled: true }] };
      return {
        rows: [{ id: fileId, name: "brief.txt", parent_folder_id: randomUUID(), folder_path: "nested" }],
      };
    });

    await expect(
      resolvePromptAttachments(pool, {
        projectId,
        attachments: [{ type: "file", fileId }],
      }),
    ).resolves.toEqual([
      {
        type: "file",
        fileId,
        name: "brief.txt",
        mimeType: "text/plain",
        workspacePath: "nested/brief.txt",
      },
    ]);
    expect(queryIndex).toBe(4);
  });

  test("refuses, as a validation error, to attach a stored file whose name no project path can carry", async () => {
    // A row stored before names like `invalid\path.txt` were refused has no
    // workspace path; attaching it must not fail the whole message.
    const projectId = randomUUID();
    const fileId = randomUUID();
    let queryIndex = 0;
    const activeRow = {
      id: fileId,
      kind: "upload",
      name: "invalid\\path.txt",
      mime_type: "text/plain",
      upload_status: "active",
      purpose: null,
      uploaded_by: null,
    };
    const pool = fakePool(() => {
      queryIndex += 1;
      if (queryIndex <= 2) return { rows: [activeRow] };
      if (queryIndex === 3) return { rows: [{ workspace_model_enabled: true }] };
      return { rows: [{ id: fileId, name: "invalid\\path.txt", parent_folder_id: null, folder_path: null }] };
    });

    const error = await resolvePromptAttachments(pool, {
      projectId,
      attachments: [{ type: "file", fileId }],
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toContain("Rename it in Files");
  });

  test("rejects a ready staged attachment owned by another user", async () => {
    const fileId = randomUUID();
    const pool = fakePool(() => ({
      rows: [
        {
          id: fileId,
          kind: "upload",
          name: "private.png",
          mime_type: "image/png",
          upload_status: "pending",
          purpose: "chat_attachment",
          uploaded_by: randomUUID(),
        },
      ],
    }));

    await expect(
      resolvePromptAttachments(pool, {
        projectId: randomUUID(),
        actorUserId: randomUUID(),
        attachments: [{ type: "image", fileId }],
      }),
    ).rejects.toMatchObject({ statusCode: 400, message: "staged attachment must belong to the message author" });
  });

  test("requires a durable turn binding before projecting a staged attachment", async () => {
    const fileId = randomUUID();
    const actorUserId = randomUUID();
    const pool = fakePool(() => ({
      rows: [
        {
          id: fileId,
          kind: "upload",
          name: "brief.txt",
          mime_type: "text/plain",
          upload_status: "pending",
          purpose: "chat_attachment",
          uploaded_by: actorUserId,
        },
      ],
    }));

    await expect(
      resolvePromptAttachments(pool, {
        projectId: randomUUID(),
        actorUserId,
        attachments: [{ type: "file", fileId }],
      }),
    ).rejects.toThrow("staged attachments require a durable turn binding");
  });
});

function fakePool(query: (sql: string, params?: unknown[]) => { rows: unknown[] }): PgPool {
  return { query } as unknown as PgPool;
}
