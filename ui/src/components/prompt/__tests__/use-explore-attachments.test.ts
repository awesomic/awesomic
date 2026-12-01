import { describe, expect, it } from "bun:test";
import type { ExploreCard } from "@/api/explore";
import { exploreCardAttachment } from "@/lib/explore-cards";
import type { ComposerExploreAttachment } from "../../../stores/composer-attachment-store";
import {
  buildExploreSubmissionPayload,
  exploreAttachmentBlockingReason,
  unconnectedExploreAttachments,
} from "../use-explore-attachments";

const preview = { kind: "none" as const, url: null, poster: null };

describe("buildExploreSubmissionPayload", () => {
  it("maps Explore entries onto the existing send fields", () => {
    const attachments: ComposerExploreAttachment[] = [
      { kind: "project", ref: "123e4567-e89b-12d3-a456-426614174000", title: "Atlas", preview, meta: {} },
      { kind: "skill", ref: "skill-1", title: "Research", preview, meta: { versionId: "version-1", connected: true } },
      { kind: "prompt", ref: "prompt-1", title: "Critique", preview, meta: { text: "Critique this", connected: true } },
      {
        kind: "app",
        ref: "linear",
        title: "Linear",
        preview,
        meta: { appKind: "mcp", connected: true, installationId: "install-1" },
      },
      { kind: "app", ref: "slack", title: "Slack", preview, meta: { appKind: "composio", connected: true } },
    ];
    const result = buildExploreSubmissionPayload({ text: "Make it calmer", attachments });

    expect(result.text).toContain("/showcase/123e4567-e89b-12d3-a456-426614174000");
    expect(result.skillIds).toEqual(["skill-1", "prompt-1"]);
    expect(result.skillPlacements).toEqual([
      { skillId: "skill-1", versionId: "version-1", insertAt: 14 },
      { skillId: "prompt-1", insertAt: 14 },
    ]);
    expect(result.appIds).toEqual(["install-1"]);
  });

  it("keeps slash-menu payload entries once when an Explore chip matches", () => {
    const result = buildExploreSubmissionPayload({
      text: "Use this",
      attachments: [{ kind: "skill", ref: "skill-1", title: "Research", preview, meta: { connected: true } }],
      skillIds: ["skill-1"],
      skillPlacements: [{ skillId: "skill-1", insertAt: 3 }],
    });
    expect(result.skillIds).toEqual(["skill-1"]);
    expect(result.skillPlacements).toEqual([{ skillId: "skill-1", insertAt: 3 }]);
  });
});

describe("Explore app readiness", () => {
  const featuredApp: ExploreCard = {
    type: "app",
    ref: "google_calendar",
    title: "Google Calendar",
    subtitle: "Plans meetings",
    preview: { kind: "logo", url: "/calendar.svg", poster: null },
    author: null,
    authorPrivate: false,
    models: [],
    href: "/explore/apps/google_calendar",
  };

  it("shows the connect row and blocks Send for an unresolved Featured app", () => {
    const attachment = exploreCardAttachment(featuredApp);
    if (!attachment) throw new Error("Featured app did not produce an attachment");

    expect(unconnectedExploreAttachments([attachment])).toEqual([attachment]);
    expect(exploreAttachmentBlockingReason([attachment])).toBe("Connect Google Calendar or remove it");
  });

  it("removes the row and Send blocker after the app is ready", () => {
    const attachment = exploreCardAttachment(featuredApp, { connected: true });
    if (!attachment) throw new Error("Featured app did not produce an attachment");

    expect(unconnectedExploreAttachments([attachment])).toEqual([]);
    expect(exploreAttachmentBlockingReason([attachment])).toBeNull();
  });
});
