import { z } from "zod/v4";
import { maxWorkspaceFileBytes } from "@/agent/workspace-file-limits.ts";

/** Sandbox-to-host RPC route for scoped Video Studio MCP tools. */
export const VIDEO_STUDIO_PROXY_PREFIX = "/proxy/video-studio" as const;

/** Internal thin-client action used to build the sandbox MCP tools/list surface. */
export const VIDEO_STUDIO_LIST_TOOLS_ACTION = "list_video_studio_tools" as const;

/** Internal binary transfer; never exposed as an agent tool or arbitrary file reader. */
export const VIDEO_STUDIO_READ_RESULT_ACTION = "read_generated_video_result" as const;
export const VIDEO_STUDIO_RESULT_HEADER = "X-Video-Studio-Result" as const;

export const generatedMediaIdentitySchema = z
  .object({
    job_id: z.uuid(),
    file_id: z.uuid(),
    version_id: z.uuid(),
  })
  .strict();

const generatedMediaReceiptSchema = generatedMediaIdentitySchema
  .extend({
    file_path: z.string().max(512),
    mime_type: z.enum(["video/mp4", "video/webm", "image/png", "image/jpeg", "image/webp"]),
    size_bytes: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
  .superRefine((value, ctx) => {
    const extensions: Record<string, string> = {
      "video/mp4": "mp4",
      "video/webm": "webm",
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/webp": "webp",
    };
    const expectedSuffix = `/take-${value.job_id}.${extensions[value.mime_type]}`;
    if (
      !/^video\/assets\/shots\/[a-zA-Z0-9_-]+\/take-[a-f0-9-]+\.[a-z0-9]+$/.test(value.file_path) ||
      !value.file_path.endsWith(expectedSuffix)
    ) {
      ctx.addIssue({ code: "custom", message: "Generated media path does not match its accepted job" });
    }
    if (value.size_bytes > maxWorkspaceFileBytes({ path: value.file_path, mimeType: value.mime_type })) {
      ctx.addIssue({ code: "custom", message: "Generated media exceeds the workspace file limit" });
    }
  });

export type GeneratedMediaReceipt = z.infer<typeof generatedMediaReceiptSchema>;
export function parseGeneratedMediaReceipt(value: unknown): GeneratedMediaReceipt {
  return generatedMediaReceiptSchema.parse(value);
}
