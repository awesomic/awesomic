import { describe, expect, test } from "bun:test";
import {
  buildFileKey,
  buildForumAttachmentKey,
  buildForumCommentAttachmentKey,
  buildLegacyTeamLogoKey,
  buildTeamLogoKey,
  buildTeamLogoUrl,
  buildUserAvatarKey,
  FILE_KEY_REGEX,
  FORUM_ATTACHMENT_KEY_REGEX,
  FORUM_COMMENT_ATTACHMENT_KEY_REGEX,
  parseTeamLogoVersion,
  sanitizeExtension,
  teamLogoKeysForUrl,
  USER_AVATAR_KEY_REGEX,
} from "../keys.ts";

describe("sanitizeExtension", () => {
  test("clean simple extension", () => {
    expect(sanitizeExtension(".png")).toBe(".png");
    expect(sanitizeExtension(".PDF")).toBe(".pdf");
  });

  test("allows .tar.gz double-ext", () => {
    expect(sanitizeExtension(".tar.gz")).toBe(".tar.gz");
  });

  test("strips path separators", () => {
    expect(sanitizeExtension(".png/evil")).toBe("");
    expect(sanitizeExtension(".png\\evil")).toBe("");
  });

  test("strips null bytes", () => {
    expect(sanitizeExtension(".png\0evil")).toBe("");
  });

  test("rejects no leading dot", () => {
    expect(sanitizeExtension("png")).toBe("");
  });

  test("rejects too-long", () => {
    expect(sanitizeExtension(".thisisaverylongextension")).toBe("");
  });

  test("rejects non-alphanumeric", () => {
    expect(sanitizeExtension(".p!ng")).toBe("");
  });

  test("empty in empty out", () => {
    expect(sanitizeExtension("")).toBe("");
  });
});

describe("buildFileKey", () => {
  const uuid = "550e8400-e29b-41d4-a716-446655440000";

  test("basic shape", () => {
    const key = buildFileKey({
      teamId: uuid,
      projectId: uuid,
      fileId: uuid,
      versionNumber: 1,
      originalName: "hero.png",
    });
    expect(key).toBe(`teams/${uuid}/projects/${uuid}/files/${uuid}/v1.png`);
    expect(FILE_KEY_REGEX.test(key)).toBe(true);
  });

  test("v0 is invalid but accepted by builder (enforced by DB CHECK)", () => {
    // The CHECK (version_number > 0) lives in the migration; the builder is a
    // string formatter.
    const key = buildFileKey({
      teamId: uuid,
      projectId: uuid,
      fileId: uuid,
      versionNumber: 0,
      originalName: "x.png",
    });
    expect(key).toContain("/v0.png");
  });

  test("no extension when originalName has none", () => {
    const key = buildFileKey({
      teamId: uuid,
      projectId: uuid,
      fileId: uuid,
      versionNumber: 1,
      originalName: "Dockerfile",
    });
    expect(key.endsWith("/v1")).toBe(true);
  });

  test("traversal in originalName doesn't escape key", () => {
    const key = buildFileKey({
      teamId: uuid,
      projectId: uuid,
      fileId: uuid,
      versionNumber: 1,
      originalName: "../etc/passwd",
    });
    expect(key).not.toContain("..");
    expect(key).not.toContain("passwd");
  });
});

describe("buildUserAvatarKey", () => {
  const uuid = "550e8400-e29b-41d4-a716-446655440000";

  test("returns canonical user-scoped path", () => {
    const key = buildUserAvatarKey(uuid);
    expect(key).toBe(`users/${uuid}/avatar.webp`);
    expect(USER_AVATAR_KEY_REGEX.test(key)).toBe(true);
  });

  test("regex rejects mismatched extensions", () => {
    expect(USER_AVATAR_KEY_REGEX.test(`users/${uuid}/avatar.png`)).toBe(false);
    expect(USER_AVATAR_KEY_REGEX.test(`users/${uuid}/avatar`)).toBe(false);
  });
});

describe("buildForumAttachmentKey", () => {
  const uuid = "550e8400-e29b-41d4-a716-446655440000";
  const attachmentId = "660e8400-e29b-41d4-a716-446655440000";

  test("returns post-scoped attachment path with sanitized extension", () => {
    const key = buildForumAttachmentKey({ postId: uuid, attachmentId, originalName: "screenshot.PNG" });
    expect(key).toBe(`forum/posts/${uuid}/attachments/${attachmentId}/file.png`);
    expect(FORUM_ATTACHMENT_KEY_REGEX.test(key)).toBe(true);
  });

  test("drops unsafe filename content and keeps the key inside the attachment slot", () => {
    const key = buildForumAttachmentKey({ postId: uuid, attachmentId, originalName: "../etc/passwd" });
    expect(key).toBe(`forum/posts/${uuid}/attachments/${attachmentId}/file`);
    expect(key).not.toContain("..");
    expect(FORUM_ATTACHMENT_KEY_REGEX.test(key)).toBe(true);
  });
});

describe("buildForumCommentAttachmentKey", () => {
  const uuid = "550e8400-e29b-41d4-a716-446655440000";
  const attachmentId = "660e8400-e29b-41d4-a716-446655440000";

  test("returns comment-scoped attachment path with sanitized extension", () => {
    const key = buildForumCommentAttachmentKey({ commentId: uuid, attachmentId, originalName: "reply.PNG" });
    expect(key).toBe(`forum/comments/${uuid}/attachments/${attachmentId}/file.png`);
    expect(FORUM_COMMENT_ATTACHMENT_KEY_REGEX.test(key)).toBe(true);
  });

  test("drops unsafe filename content and keeps the key inside the comment attachment slot", () => {
    const key = buildForumCommentAttachmentKey({ commentId: uuid, attachmentId, originalName: "../etc/passwd" });
    expect(key).toBe(`forum/comments/${uuid}/attachments/${attachmentId}/file`);
    expect(key).not.toContain("..");
    expect(FORUM_COMMENT_ATTACHMENT_KEY_REGEX.test(key)).toBe(true);
  });
});

describe("team logo keys", () => {
  const uuid = "550e8400-e29b-41d4-a716-446655440000";

  test("each version gets its own key next to the legacy WebP key", () => {
    expect(buildTeamLogoKey(uuid, "1700000000000-ab12cd34")).toBe(`teams/${uuid}/logo-1700000000000-ab12cd34`);
    expect(buildLegacyTeamLogoKey(uuid)).toBe(`teams/${uuid}/logo.webp`);
  });

  test("a version that could escape the team folder is refused", () => {
    expect(() => buildTeamLogoKey(uuid, "../x")).toThrow();
    expect(() => buildTeamLogoKey(uuid, "")).toThrow();
  });

  test("the stored URL round-trips to its version, only for the same team", () => {
    const url = buildTeamLogoUrl(uuid, "1700000000000-ab12cd34");
    expect(url).toBe(`/api/teams/${uuid}/logo?v=1700000000000-ab12cd34`);
    expect(parseTeamLogoVersion(uuid, url)).toBe("1700000000000-ab12cd34");
    expect(parseTeamLogoVersion("11111111-1111-4111-8111-111111111111", url)).toBeNull();
    expect(parseTeamLogoVersion(uuid, `/api/teams/${uuid}/logo?v=../../x`)).toBeNull();
    expect(parseTeamLogoVersion(uuid, null)).toBeNull();
  });

  test("a stored URL maps to its versioned key, then the legacy key", () => {
    expect(teamLogoKeysForUrl(uuid, `/api/teams/${uuid}/logo?v=1700000000000`)).toEqual([
      `teams/${uuid}/logo-1700000000000`,
      `teams/${uuid}/logo.webp`,
    ]);
    expect(teamLogoKeysForUrl(uuid, null)).toEqual([]);
  });
});
