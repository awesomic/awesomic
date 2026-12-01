import {
  CHAT_ATTACHMENT_MESSAGE_ID_METADATA_KEY,
  CHAT_ATTACHMENT_SESSION_ID_METADATA_KEY,
} from "@/agent/chat-attachment-contract.ts";
import { type PromptAttachment, projectFileWorkspacePath } from "@/agent/prompt-attachments.ts";
import {
  CHAT_ATTACHMENT_READY_METADATA_KEY,
  CHAT_ATTACHMENT_UPLOAD_PURPOSE,
  projectWorkspaceChatAttachment,
  releaseWorkspaceChatAttachmentCandidate,
  reserveWorkspaceChatAttachmentCandidate,
} from "@/api/lib/workspace-chat-attachment-projection.ts";
import type { PgPool } from "@/db/pool.ts";
import { invalidateProjectContext } from "@/project-context/project-context-helpers.ts";
import { loadCanonicalProjectFilePaths } from "@/project-files/canonical-project-file-path.ts";
import { recordProjectActivity } from "@/projects/collaboration.ts";
import { ValidationError } from "@/shared/index.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";

export interface AgentMessageAttachmentInput {
  type: "file" | "image";
  fileId: string;
  mask?: { fileId: string };
  insertAt?: number;
}

interface AttachmentFileRow {
  id: string;
  kind: string;
  name: string;
  mime_type: string | null;
  upload_status: string;
  purpose: string | null;
  uploaded_by: string | null;
}

interface PromptAttachmentResolutionInput {
  attachments: readonly AgentMessageAttachmentInput[];
  projectId: string | null;
  actorUserId?: string;
}

interface BoundPromptAttachmentResolutionInput extends PromptAttachmentResolutionInput {
  artifactsRoot?: string;
  binding: { sessionId: string; messageId: string };
}

function attachmentIds(attachments: readonly AgentMessageAttachmentInput[]): string[] {
  return [
    ...new Set(
      attachments
        .flatMap((attachment) => [attachment.fileId, attachment.mask?.fileId])
        .filter((fileId): fileId is string => typeof fileId === "string"),
    ),
  ];
}

async function loadAndValidateAttachmentRows(
  pool: PgPool,
  input: PromptAttachmentResolutionInput,
): Promise<{ ids: string[]; byId: Map<string, AttachmentFileRow> }> {
  if (input.attachments.length === 0) return { ids: [], byId: new Map() };
  if (!input.projectId) throw new ValidationError("attachments can only be used in project chats");
  const ids = attachmentIds(input.attachments);
  const rows = await pool.query<AttachmentFileRow>(
    `SELECT id::text, kind, name, mime_type, upload_status, purpose, uploaded_by
       FROM project_files
      WHERE id = ANY($1::uuid[])
        AND project_id = $2
        AND deleted_at IS NULL
        AND (
          upload_status = 'active'
          OR (upload_status = 'pending' AND purpose = $3
              AND metadata ->> $4 = 'true')
        )`,
    [ids, input.projectId, CHAT_ATTACHMENT_UPLOAD_PURPOSE, CHAT_ATTACHMENT_READY_METADATA_KEY],
  );
  const byId = new Map(rows.rows.map((row) => [row.id, row]));
  for (const attachment of input.attachments) {
    const source = byId.get(attachment.fileId);
    if (!source) {
      throw new ValidationError("attachment file must exist in this project", { attachments: "file not found" });
    }
    if (source.upload_status === "pending" && input.actorUserId && source.uploaded_by !== input.actorUserId) {
      throw new ValidationError("staged attachment must belong to the message author", {
        attachments: "file not found",
      });
    }
    if (attachment.type === "image" && !source.mime_type?.startsWith("image/")) {
      throw new ValidationError("attachment file must be an image", { attachments: "file is not an image" });
    }
    const mask = attachment.mask ? byId.get(attachment.mask.fileId) : null;
    if (attachment.mask && !mask) {
      throw new ValidationError("attachment mask must exist in this project", { attachments: "mask not found" });
    }
    if (mask && mask.mime_type !== "image/png") {
      throw new ValidationError("attachment mask must be a PNG image", { attachments: "mask must be image/png" });
    }
  }
  return { ids, byId };
}

export async function validatePromptAttachments(pool: PgPool, input: PromptAttachmentResolutionInput): Promise<void> {
  await loadAndValidateAttachmentRows(pool, input);
}

/**
 * Reserve collision-free canonical names while leaving uploaded bytes staged.
 * The worker performs the trusted projection only after this exact user
 * message is durable.
 */
export async function preparePromptAttachments(
  pool: PgPool,
  input: BoundPromptAttachmentResolutionInput,
): Promise<PromptAttachment[]> {
  if (input.attachments.length === 0) return [];
  if (!input.projectId) throw new ValidationError("attachments can only be used in project chats");
  const validated = await loadAndValidateAttachmentRows(pool, input);
  for (const row of validated.byId.values()) {
    if (row.upload_status !== "pending") continue;
    row.name = await reserveWorkspaceChatAttachmentCandidate(pool, {
      artifactsRoot: input.artifactsRoot,
      projectId: input.projectId,
      fileId: row.id,
      actorUserId: input.actorUserId,
      binding: input.binding,
    });
  }
  return buildPromptAttachments(pool, input.projectId, input.attachments, validated.ids, validated.byId);
}

/** Release only reservations whose bound user message never became durable. */
export async function releasePromptAttachmentReservations(
  pool: PgPool,
  input: BoundPromptAttachmentResolutionInput,
): Promise<void> {
  if (input.attachments.length === 0 || !input.projectId) return;
  for (const fileId of attachmentIds(input.attachments)) {
    await releaseWorkspaceChatAttachmentCandidate(pool, {
      artifactsRoot: input.artifactsRoot,
      projectId: input.projectId,
      fileId,
      actorUserId: input.actorUserId,
      binding: input.binding,
    });
  }
}

export async function resolvePromptAttachments(
  pool: PgPool,
  input: {
    attachments: readonly AgentMessageAttachmentInput[];
    projectId: string | null;
    artifactsRoot?: string;
    storage?: StorageDriver;
    actorUserId?: string;
    binding?: { sessionId: string; messageId: string };
  },
): Promise<PromptAttachment[]> {
  if (input.attachments.length === 0) return [];
  if (!input.projectId) {
    throw new ValidationError("attachments can only be used in project chats");
  }
  const validated = await loadAndValidateAttachmentRows(pool, input);
  const staged = [...validated.byId.values()].filter((row) => row.upload_status === "pending");
  if (staged.length > 0 && !input.binding) throw new Error("staged attachments require a durable turn binding");
  const binding = input.binding;
  for (const row of staged) {
    if (!binding) throw new Error("staged attachments require a durable turn binding");
    const projected = await projectStagedAttachment(pool, {
      artifactsRoot: input.artifactsRoot,
      projectId: input.projectId,
      fileId: row.id,
      storage: input.storage ?? getStorageDriver(),
      actorUserId: input.actorUserId,
      binding,
    });
    if (!projected) continue;
    if (input.actorUserId) {
      await recordProjectActivity(pool, {
        projectId: input.projectId,
        actorUserId: input.actorUserId,
        entityKind: "file",
        entityId: row.id,
        action: "uploaded",
        summary: `Attached file ${projected.name}`,
        metadata: { version_number: 1, source: CHAT_ATTACHMENT_UPLOAD_PURPOSE },
      }).catch(() => undefined);
    }
    invalidateProjectContext(input.projectId);
  }
  const ids = validated.ids;
  const rows = await pool.query<AttachmentFileRow>(
    `SELECT id::text, kind, name, mime_type, upload_status, purpose, uploaded_by
       FROM project_files
      WHERE id = ANY($1::uuid[])
        AND project_id = $2
        AND deleted_at IS NULL
        AND upload_status = 'active'`,
    [ids, input.projectId],
  );
  const byId = new Map(rows.rows.map((row) => [row.id, row]));

  return buildPromptAttachments(pool, input.projectId, input.attachments, ids, byId);
}

type StagedAttachmentProjectionInput = Parameters<typeof projectWorkspaceChatAttachment>[1];

/**
 * Projects one staged upload bound to its durable user message. Two owners may project the same
 * message at once (the turn job at pickup and a matching-first send, #4990): the one that waited on
 * the project lock finds the file already projected for this exact message and gets null, not an error.
 */
async function projectStagedAttachment(
  pool: PgPool,
  input: StagedAttachmentProjectionInput,
): Promise<{ name: string } | null> {
  try {
    return await projectWorkspaceChatAttachment(pool, input);
  } catch (error) {
    const projected = await pool.query(
      `SELECT 1 FROM project_files
        WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
          AND upload_status = 'active' AND current_version_id IS NOT NULL
          AND metadata ->> $3 = $4 AND metadata ->> $5 = $6`,
      [
        input.fileId,
        input.projectId,
        CHAT_ATTACHMENT_SESSION_ID_METADATA_KEY,
        input.binding.sessionId,
        CHAT_ATTACHMENT_MESSAGE_ID_METADATA_KEY,
        input.binding.messageId,
      ],
    );
    if ((projected.rowCount ?? 0) > 0) return null;
    throw error;
  }
}

/**
 * Gives the staged uploads one durable user message carried their first version now, through the
 * same projection the turn job runs at pickup, which later finds them projected and only reads
 * them. A matching-first send pins the first message's files right after it is accepted, before
 * pickup (#4990). Files that are not staged for this message (already active, deleted, another
 * turn's) are left to the caller.
 */
export async function projectStagedMessageAttachments(
  pool: PgPool,
  input: {
    projectId: string;
    fileIds: readonly string[];
    binding: { sessionId: string; messageId: string };
    artifactsRoot?: string;
    storage?: StorageDriver;
  },
): Promise<void> {
  if (input.fileIds.length === 0) return;
  const staged = await pool.query<{ id: string }>(
    `SELECT id::text FROM project_files
      WHERE id = ANY($1::uuid[]) AND project_id = $2 AND deleted_at IS NULL
        AND upload_status = 'pending' AND purpose = $3 AND metadata ->> $4 = 'true'
        AND metadata ->> $5 = $6 AND metadata ->> $7 = $8`,
    [
      input.fileIds,
      input.projectId,
      CHAT_ATTACHMENT_UPLOAD_PURPOSE,
      CHAT_ATTACHMENT_READY_METADATA_KEY,
      CHAT_ATTACHMENT_SESSION_ID_METADATA_KEY,
      input.binding.sessionId,
      CHAT_ATTACHMENT_MESSAGE_ID_METADATA_KEY,
      input.binding.messageId,
    ],
  );
  for (const row of staged.rows) {
    await projectStagedAttachment(pool, {
      artifactsRoot: input.artifactsRoot,
      projectId: input.projectId,
      fileId: row.id,
      storage: input.storage ?? getStorageDriver(),
      binding: input.binding,
    });
  }
  if (staged.rows.length > 0) invalidateProjectContext(input.projectId);
}

async function buildPromptAttachments(
  pool: PgPool,
  projectId: string,
  attachments: readonly AgentMessageAttachmentInput[],
  ids: string[],
  byId: Map<string, AttachmentFileRow>,
): Promise<PromptAttachment[]> {
  const activeIds = [...byId.values()].filter((row) => row.upload_status === "active").map((row) => row.id);
  const canonical = await loadCanonicalProjectFilePaths(pool, projectId, activeIds);
  // The resolver leaves out a stored name no project path can carry (`a\b.txt`);
  // tell the sender which file instead of failing the turn.
  const unaddressable = canonical.workspaceModelEnabled ? activeIds.find((id) => !canonical.paths.has(id)) : undefined;
  if (unaddressable) {
    throw new ValidationError(
      `${byId.get(unaddressable)?.name} cannot be attached: its name has a character a project path cannot hold. Rename it in Files and attach it again.`,
    );
  }
  const workspacePathFor = (row: AttachmentFileRow) =>
    row.upload_status === "pending" && canonical.workspaceModelEnabled
      ? row.name
      : projectFileWorkspacePath({
          ...row,
          workspaceModelEnabled: canonical.workspaceModelEnabled,
          canonicalRelativePath: canonical.paths.get(row.id),
        });
  if (byId.size !== ids.length) throw new Error("validated attachment disappeared before prompt preparation");
  return attachments.map((attachment) => {
    const source = byId.get(attachment.fileId);
    if (!source) throw new Error("validated attachment source disappeared");
    const mask = attachment.mask ? byId.get(attachment.mask.fileId) : null;
    return {
      type: attachment.type,
      fileId: source.id,
      name: source.name,
      mimeType: source.mime_type,
      workspacePath: workspacePathFor(source),
      ...(attachment.insertAt === undefined ? {} : { insertAt: attachment.insertAt }),
      ...(mask
        ? {
            mask: {
              fileId: mask.id,
              name: mask.name,
              mimeType: mask.mime_type,
              workspacePath: workspacePathFor(mask),
            },
          }
        : {}),
    };
  });
}
