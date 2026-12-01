import { describe, expect, test } from "bun:test";
import { resolveTurnPromptInputs } from "../turn-prompt-inputs.ts";

const payload = { messageId: "message-1", sessionId: "session-1", taskId: "task-1" };

describe("resolveTurnPromptInputs", () => {
  test("resolves a database prompt, attachments, and authenticated profile", async () => {
    await expect(
      resolveTurnPromptInputs({
        payload,
        queuedPrompt: null,
        serverPrompt: null,
        resolvePrompt: async () => "hello",
        resolvePromptAttachments: async () => [],
        resolvePromptUserProfile: async () => ({ displayName: "Ada" }),
      }),
    ).resolves.toEqual({
      unresolvedPrompt: "hello",
      promptAttachments: [],
      userProfileContext: { displayName: "Ada" },
    });
  });

  test("uses queued content but skips profile context for server prompts", async () => {
    const queued = await resolveTurnPromptInputs({
      payload,
      queuedPrompt: { text: "queued", attachments: [] },
      serverPrompt: null,
      resolvePrompt: async () => "database",
      resolvePromptAttachments: async () => [
        {
          type: "file",
          fileId: "file-1",
          name: "brief.txt",
          mimeType: "text/plain",
          workspacePath: "brief.txt",
        },
      ],
      resolvePromptUserProfile: async () => ({ displayName: "Ada" }),
    });
    expect(queued.unresolvedPrompt).toBe("queued");
    expect(queued.promptAttachments).toHaveLength(1);
    expect(queued.userProfileContext).toEqual({ displayName: "Ada" });

    const server = await resolveTurnPromptInputs({
      payload,
      queuedPrompt: null,
      serverPrompt: "server",
      resolvePrompt: async () => "database",
      resolvePromptUserProfile: async () => ({ displayName: "Ada" }),
    });
    expect(server).toEqual({ unresolvedPrompt: "server", promptAttachments: [], userProfileContext: null });
  });
});
