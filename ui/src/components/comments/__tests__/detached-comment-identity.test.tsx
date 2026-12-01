import { describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import * as v from "valibot";
import { snakeToCamel } from "../../../api/case";
import { CommentSchema } from "../../../api/schemas";
import type { CommentChatSet } from "../../../stores/comment-seen-store";
import { CommentSetCard } from "../CommentSetCard";
import { CommentIdentity, ThreadMessage } from "../thread-parts";

describe("detached retained comment identity", () => {
  it("renders exactly Former teammate with no avatar in a comment thread", () => {
    const html = renderToStaticMarkup(
      <CommentIdentity author="Former teammate" detached createdAt="2026-08-31T12:00:00.000Z" />,
    );
    const { document } = parseHTML(html);

    expect(html).toContain("Former teammate");
    expect(document.querySelector('[data-slot="avatar"]')).toBeNull();
    expect(html).not.toContain("avatar-image");
  });

  it("preserves detached identity from the task-comment wire payload through rendering", () => {
    const comment = v.parse(
      CommentSchema,
      snakeToCamel({
        id: "comment-1",
        task_id: "task-1",
        run_id: null,
        session_id: "session-1",
        source_comment_id: null,
        source_run_id: null,
        step_id: "index",
        text: "Keep this attribution",
        status: "open",
        node_id: "hero-title",
        x: 24,
        y: 48,
        viewport: "desktop",
        artifact_version: 1,
        author: "Former teammate",
        author_id: null,
        author_detached_reason: "account_deleted",
        parent_comment_id: null,
        created_at: "2026-08-31T12:00:00.000Z",
        updated_at: "2026-08-31T12:00:00.000Z",
        target_path: "index.html",
        target_artifact_run_id: null,
        target_artifact_phase: null,
        page_slug: null,
        scope: "page",
      }),
    );
    const html = renderToStaticMarkup(
      <ThreadMessage comment={comment} canManage={false} onUpdate={() => {}} onDelete={() => {}} />,
    );
    const { document } = parseHTML(html);

    expect(comment.authorDetachedReason).toBe("account_deleted");
    expect(html).toContain("Former teammate");
    expect(document.querySelector('[data-slot="avatar"]')).toBeNull();
  });

  it("does not turn Former teammate into an initials avatar in chat feedback cards", () => {
    const set: CommentChatSet = {
      key: "1:comment",
      version: 1,
      authors: [{ key: "former-teammate", name: "Former teammate", detached: true }],
      count: 1,
      firstCommentId: "comment",
      sortMs: 1,
      hasUnseen: true,
    };
    const html = renderToStaticMarkup(<CommentSetCard set={set} onOpen={() => {}} />);
    const { document } = parseHTML(html);

    expect(html).toContain("Former teammate");
    expect(html).toContain("left 1 comment");
    expect(document.querySelector('[data-slot="avatar"]')).toBeNull();
    expect(html).not.toContain("avatar-fallback");
  });
});
