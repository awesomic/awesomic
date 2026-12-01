import { expect, test } from "bun:test";
import { chatPushAllowed, effectiveChatPushLevel } from "./chat-push-level.ts";

test("chat levels and event matrix follow parent and Off blocks mentions", () => {
  for (const kind of ["dm", "group_chat", "thread", "agent"] as const)
    for (const level of ["all", "mentions", "off"] as const) {
      expect(chatPushAllowed({ kind, level, event: "message" })).toBe(level === "all");
      expect(chatPushAllowed({ kind, level, event: "mention" })).toBe(level !== "off");
      expect(chatPushAllowed({ kind, level, event: "system" })).toBe(false);
      for (const event of ["needs_input", "finished", "failed"] as const)
        for (const isTurnAuthor of [false, true])
          expect(chatPushAllowed({ kind, level, event, isTurnAuthor })).toBe(
            kind === "thread"
              ? level === "all" || (isTurnAuthor && (level === "mentions" || event === "needs_input"))
              : level !== "off",
          );
    }
  expect(effectiveChatPushLevel("agent", null, "off")).toBe("all");
  expect(effectiveChatPushLevel("agent", null, "mentions")).toBe("all");
  expect(effectiveChatPushLevel("agent", "off", "all")).toBe("off");
  expect(effectiveChatPushLevel("dm", null, "off")).toBe("all");
  expect(effectiveChatPushLevel("group_chat", null, "mentions")).toBe("mentions");
  expect(effectiveChatPushLevel("dm", "off", "all")).toBe("off");
});
