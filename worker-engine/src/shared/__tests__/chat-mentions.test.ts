import { describe, expect, test } from "bun:test";
import {
  CHAT_MENTION_RE,
  chatMentionsToPlainText,
  MAX_CHAT_PERSON_MENTIONS,
  parseChatPersonMentions,
} from "../chat-mentions.ts";

const PROJECT_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const USER_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const OTHER_USER_ID = "16fd2706-8baf-433b-82eb-8c7fada847da";

function userId(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
}

describe("CHAT_MENTION_RE", () => {
  test("is byte-identical to the shared contract and its UI twin", () => {
    expect(CHAT_MENTION_RE.source).toBe(
      String.raw`\[@([^\[\]\n]{1,120})\]\(\/(projects|u)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)`,
    );
    expect(CHAT_MENTION_RE.flags).toBe("gi");
  });
});

describe("parseChatPersonMentions", () => {
  test("returns tagged people and ignores project tokens", () => {
    expect(
      parseChatPersonMentions(
        `Hi [@Ann](/u/${USER_ID}), look at [@Dev Website](/projects/${PROJECT_ID}) with [@Bo](/u/${OTHER_USER_ID})`,
      ),
    ).toEqual([
      { userId: USER_ID, name: "Ann" },
      { userId: OTHER_USER_ID, name: "Bo" },
    ]);
  });

  test("dedupes by id, first occurrence wins, and lowercases the id", () => {
    expect(parseChatPersonMentions(`[@Ann](/u/${USER_ID.toUpperCase()}) and again [@Annie](/U/${USER_ID})`)).toEqual([
      { userId: USER_ID, name: "Ann" },
    ]);
  });

  test("ignores malformed tokens", () => {
    expect(
      parseChatPersonMentions(
        [
          `@Ann`,
          `[@](/u/${USER_ID})`,
          `[@Ann](/users/${USER_ID})`,
          `[@Ann](/u/not-a-uuid)`,
          `[@A\nnn](/u/${USER_ID})`,
          `[@${"x".repeat(121)}](/u/${USER_ID})`,
        ].join(" "),
      ),
    ).toEqual([]);
  });

  test("caps the people one message can notify", () => {
    const text = Array.from(
      { length: MAX_CHAT_PERSON_MENTIONS + 5 },
      (_, index) => `[@P${index}](/u/${userId(index)})`,
    ).join(" ");
    const mentions = parseChatPersonMentions(text);
    expect(mentions).toHaveLength(MAX_CHAT_PERSON_MENTIONS);
    expect(mentions.at(-1)?.userId).toBe(userId(MAX_CHAT_PERSON_MENTIONS - 1));
  });

  test("is stable across calls on the shared global regex", () => {
    const text = `[@Ann](/u/${USER_ID})`;
    expect(parseChatPersonMentions(text)).toEqual(parseChatPersonMentions(text));
  });
});

describe("chatMentionsToPlainText", () => {
  test("renders every token as @name and leaves other text alone", () => {
    expect(
      chatMentionsToPlainText(`Ask [@Ann](/u/${USER_ID}) about [@Dev Website](/projects/${PROJECT_ID}) [see](/x) @Bo`),
    ).toBe("Ask @Ann about @Dev Website [see](/x) @Bo");
  });

  test("returns text without tokens unchanged", () => {
    expect(chatMentionsToPlainText("plain [@Ann](/u/oops)")).toBe("plain [@Ann](/u/oops)");
  });
});
