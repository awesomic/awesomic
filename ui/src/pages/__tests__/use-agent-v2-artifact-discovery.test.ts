import { describe, expect, it } from "bun:test";
import { artifactDiscoverySessionId, latchArtifactDiscoverySession } from "../use-agent-v2-artifact-discovery";

describe("latchArtifactDiscoverySession", () => {
  it("defers chat discovery, latches after preview, and resets for a new session", () => {
    const chat = latchArtifactDiscoverySession({ sessionId: "session-1", previewOpened: false }, "session-1", "chat");
    expect(chat.previewOpened).toBe(false);
    expect(artifactDiscoverySessionId(chat, "session-1")).toBeNull();

    const preview = latchArtifactDiscoverySession(chat, "session-1", "preview");
    expect(preview.previewOpened).toBe(true);
    expect(artifactDiscoverySessionId(preview, "session-1")).toBe("session-1");

    const backToChat = latchArtifactDiscoverySession(preview, "session-1", "chat");
    expect(artifactDiscoverySessionId(backToChat, "session-1")).toBe("session-1");

    const nextSession = latchArtifactDiscoverySession(preview, "session-2", "chat");
    expect(artifactDiscoverySessionId(nextSession, "session-2")).toBeNull();
    expect(
      latchArtifactDiscoverySession({ sessionId: "session-3", previewOpened: false }, "session-3", "preview")
        .previewOpened,
    ).toBe(true);
  });
});
