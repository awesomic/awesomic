import { describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionComment } from "../../../api/preview-comments";
import { sessionToPreview, toComment } from "../PreviewCommentLayer";
import { ThreadMessage } from "../thread-parts";

describe("PreviewCommentLayer detached identity", () => {
  it("preserves a deleted teammate marker through preview conversion into ThreadMessage", () => {
    const sessionComment: SessionComment = {
      id: "comment-1",
      taskId: "task-1",
      sessionId: "session-1",
      text: "Retained team feedback",
      status: "open",
      nodeId: null,
      x: null,
      y: null,
      viewport: "desktop",
      artifactVersion: null,
      author: "Former teammate",
      authorId: null,
      authorDetachedReason: "account_deleted",
      parentCommentId: null,
      targetPath: "index.html",
      pageSlug: null,
      createdAt: "2026-08-31T12:00:00.000Z",
      updatedAt: "2026-08-31T12:00:00.000Z",
    };

    const comment = toComment(sessionToPreview(sessionComment));
    const html = renderToStaticMarkup(
      <ThreadMessage comment={comment} canManage={false} onUpdate={() => {}} onDelete={() => {}} />,
    );
    const { document } = parseHTML(html);

    expect(comment.authorDetachedReason).toBe("account_deleted");
    expect(html).toContain("Former teammate");
    expect(document.querySelector('[data-slot="avatar"]')).toBeNull();
  });
});
