import { z } from "zod/v4";

export const CONNECT_PAGE_DEFAULT = 20;
export const CONNECT_PAGE_MAX = 50;
export const CONNECT_FILE_MAX_CHARS = 20_000;
export const CONNECT_FILE_MAX_BYTES = 256 * 1024;
export const CONNECT_CURSOR_MAX_CHARS = 4_096;

export const CONNECT_FILE_KINDS = ["html", "image", "video", "document", "code", "other"] as const;
export type ConnectFileKind = (typeof CONNECT_FILE_KINDS)[number];

const uuid = z.string().uuid();
const page = {
  limit: z.number().int().min(1).max(CONNECT_PAGE_MAX).optional(),
  cursor: z.string().min(1).max(CONNECT_CURSOR_MAX_CHARS).optional(),
};

export const ListProjectsInputSchema = z
  .object({ ...page, query: z.string().trim().min(1).max(200).optional() })
  .strict();

export const ListProjectFilesInputSchema = z
  .object({
    project_id: uuid,
    ...page,
    folder: z.string().trim().min(1).max(500).optional(),
    kind: z.enum(CONNECT_FILE_KINDS).optional(),
    query: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export const ReadProjectFileInputSchema = z
  .object({
    project_id: uuid,
    file_id: uuid,
    encoding: z.enum(["text", "base64"]).optional(),
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    limit: z.number().int().min(1).max(CONNECT_FILE_MAX_CHARS).optional(),
    file_version: z.string().min(1).max(512).optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if ((input.offset ?? 0) > 0 && input.file_version === undefined) {
      ctx.addIssue({ code: "custom", path: ["file_version"], message: "file_version is required after offset 0" });
    }
  });

export const ListChatsInputSchema = z.object({ project_id: uuid.optional(), ...page }).strict();
export const GetChatInputSchema = z.object({ chat_id: uuid, ...page }).strict();

export const READ_TOOL_INPUT_SCHEMAS = {
  list_projects: ListProjectsInputSchema,
  list_project_files: ListProjectFilesInputSchema,
  read_project_file: ReadProjectFileInputSchema,
  list_chats: ListChatsInputSchema,
  get_chat: GetChatInputSchema,
} as const;

export type ListProjectsInput = z.infer<typeof ListProjectsInputSchema>;
export type ListProjectFilesInput = z.infer<typeof ListProjectFilesInputSchema>;
export type ReadProjectFileInput = z.infer<typeof ReadProjectFileInputSchema>;
export type ListChatsInput = z.infer<typeof ListChatsInputSchema>;
export type GetChatInput = z.infer<typeof GetChatInputSchema>;

export type ConnectPage<T> = { items: T[]; next_cursor: string | null; has_more: boolean };
