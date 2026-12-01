import { z } from "zod/v4";
import { readStoredBrief } from "@/agent/brief-planner/compose-brief.ts";

/**
 * The chips a user message showed when it was sent — skills, apps,
 * attachments, preview comments and a planned task's brief — read back from
 * the message row's own content so a reopened chat renders them without the
 * live stream. Each entry
 * is validated against the stored camelCase shape and emitted snake_case; a
 * malformed entry is dropped instead of failing the page.
 */
/**
 * Mirrors the client's `PersistedAttachmentInsertAtSchema`: a stored position
 * that is not a number (null, a string) reads as absent and keeps the chip.
 */
const InsertAtSchema = z
  .unknown()
  .transform((value) => (typeof value === "number" ? value : undefined))
  .optional();
const SkillSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  insertAt: InsertAtSchema,
});
const AppSchema = z.object({
  installationId: z.string(),
  slug: z.string(),
  displayName: z.string(),
});
const AttachmentFileSchema = z.object({
  fileId: z.string(),
  name: z.string(),
  mimeType: z.string().nullable(),
  workspacePath: z.string().optional(),
});
const AttachmentSchema = AttachmentFileSchema.extend({
  type: z.enum(["image", "file"]),
  insertAt: InsertAtSchema,
  mask: AttachmentFileSchema.optional(),
});
const CommentSchema = z.object({
  id: z.string(),
  text: z.string(),
  x: z.number().nullable(),
  y: z.number().nullable(),
  page: z.string().nullable(),
  viewport: z.string().nullable(),
});

/** Validated entries with snake_case keys, as the conversation wire sends them. */
type WireEntry = Record<string, unknown>;

export interface TaskConversationUserPresentation {
  skills?: WireEntry[];
  apps?: WireEntry[];
  attachments?: WireEntry[];
  comments?: WireEntry[];
  /** The planned brief "Your brief" renders after a reload; a malformed one is dropped. */
  brief?: WireEntry;
}

export function userMessagePresentation(content: Record<string, unknown>): TaskConversationUserPresentation {
  const skills = validEntries(content.skills, SkillSchema);
  const apps = validEntries(content.apps, AppSchema);
  const attachments = validEntries(content.attachments, AttachmentSchema);
  const comments = validEntries(content.comments, CommentSchema);
  const brief = readStoredBrief(content);
  return {
    ...(skills.length > 0 ? { skills } : {}),
    ...(apps.length > 0 ? { apps } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(comments.length > 0 ? { comments } : {}),
    ...(brief && brief !== "invalid" ? { brief: snakeKeys(brief) as WireEntry } : {}),
  };
}

function validEntries(raw: unknown, schema: z.ZodType<object>): WireEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const parsed = schema.safeParse(entry);
    return parsed.success ? [snakeKeys(parsed.data) as WireEntry] : [];
  });
}

function snakeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snakeKeys);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
      snakeKeys(entry),
    ]),
  );
}
