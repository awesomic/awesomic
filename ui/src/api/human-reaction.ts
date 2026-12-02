import * as v from "valibot";
import { request } from "./client";

const ReactionsSchema = v.object({
  messageId: v.string(),
  reactions: v.array(
    v.object({
      emojiShortcode: v.string(),
      count: v.number(),
      reactedBy: v.array(v.object({ id: v.string(), name: v.string() })),
      reactedByMe: v.boolean(),
    }),
  ),
});
export type HumanReactionsAnswer = v.InferOutput<typeof ReactionsSchema>;

/**
 * Adds the viewer's emoji to a message, or takes it back when it is already theirs, and answers the
 * message's reactions as they now stand. `emojiShortcode` is an emoji-mart shortcode (`:+1:`), not a glyph.
 */
export const toggleHumanReaction = (taskId: string, messageId: string, emojiShortcode: string) =>
  request<HumanReactionsAnswer>(
    `/tasks/${encodeURIComponent(taskId)}/human-message/${encodeURIComponent(messageId)}/reaction`,
    { method: "PUT", body: { emojiShortcode }, retry: false, schema: ReactionsSchema },
  );
