import { describe, expect, it } from "bun:test";
import { latchAgentV2WorkspaceLoads } from "../use-agent-v2-workspace";

describe("latchAgentV2WorkspaceLoads", () => {
  it("keeps the catalog requested after returning from Files to chat and resets for another project", () => {
    const chat = { projectId: "project-1", catalog: false, details: false };
    const files = latchAgentV2WorkspaceLoads(chat, "project-1", true, false);
    const backToChat = latchAgentV2WorkspaceLoads(files, "project-1", false, false);

    expect(files.catalog).toBe(true);
    expect(backToChat.catalog).toBe(true);
    expect(latchAgentV2WorkspaceLoads(backToChat, "project-2", false, false).catalog).toBe(false);
  });
});
