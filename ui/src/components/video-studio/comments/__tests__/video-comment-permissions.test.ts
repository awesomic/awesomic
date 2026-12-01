import { describe, expect, it } from "bun:test";
import { canModifyVideoComment } from "../video-comment-permissions";

const comment = { authorId: "author-1" };

// The worker lets only a comment's author or a platform admin edit or delete it
// (video-comments.ts), so the popover offers those actions to nobody else.
describe("canModifyVideoComment", () => {
  it("lets the author edit and delete their own comment", () => {
    expect(canModifyVideoComment(comment, { id: "author-1", role: "user" })).toBe(true);
  });

  it("lets a platform admin edit and delete anyone's comment", () => {
    expect(canModifyVideoComment(comment, { id: "admin-1", role: "admin" })).toBe(true);
  });

  it("does not offer it to a teammate who did not write the comment", () => {
    expect(canModifyVideoComment(comment, { id: "teammate-1", role: "user" })).toBe(false);
  });

  it("does not offer it when nobody is signed in or the author left", () => {
    expect(canModifyVideoComment(comment, null)).toBe(false);
    expect(canModifyVideoComment({ authorId: null }, { id: "teammate-1", role: "user" })).toBe(false);
  });
});
