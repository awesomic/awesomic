import { describe, expect, test } from "bun:test";
import {
  addComposerMention,
  CHAT_MENTION_RE,
  type ComposerMention,
  chatMentionPreviewToPlainText,
  chatMentionsToPlainText,
  chatMentionToken,
  deserializeComposerMentions,
  editComposerMentionText,
  findComposerMentionQuery,
  pruneComposerMentions,
  replaceComposerMentionQuery,
  sanitizeChatMentionName,
  segmentChatMentions,
  serializeComposerMentions,
} from "../chat-mentions";

const PROJECT_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const USER_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

describe("CHAT_MENTION_RE", () => {
  test("is byte-identical to the shared contract", () => {
    expect(CHAT_MENTION_RE.source).toBe(
      String.raw`\[@([^\[\]\n]{1,120})\]\(\/(projects|u)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)`,
    );
    expect(CHAT_MENTION_RE.flags).toBe("gi");
  });
});

describe("chatMentionToken", () => {
  test("builds project and person tokens in the wire format", () => {
    expect(chatMentionToken({ kind: "project", id: PROJECT_ID, name: "Dev Website" })).toBe(
      `[@Dev Website](/projects/${PROJECT_ID})`,
    );
    expect(chatMentionToken({ kind: "person", id: USER_ID, name: "Ann" })).toBe(`[@Ann](/u/${USER_ID})`);
  });

  test("sanitizes the name it embeds", () => {
    expect(chatMentionToken({ kind: "person", id: USER_ID, name: "A[n]n\nB" })).toBe(`[@Ann B](/u/${USER_ID})`);
  });
});

describe("sanitizeChatMentionName", () => {
  test("strips brackets and newlines, collapses whitespace, caps at 120", () => {
    expect(sanitizeChatMentionName("  [Dev]\n Website  ")).toBe("Dev Website");
    expect(sanitizeChatMentionName("x".repeat(200))).toHaveLength(120);
    expect(sanitizeChatMentionName("[]")).toBe("");
  });
});

describe("segmentChatMentions", () => {
  test("returns one text segment when there are no tokens", () => {
    expect(segmentChatMentions("hello @codex")).toEqual([{ kind: "text", text: "hello @codex" }]);
  });

  test("splits project and person tokens", () => {
    const text = `check [@Dev Website](/projects/${PROJECT_ID}) with [@Ann](/u/${USER_ID})!`;
    expect(segmentChatMentions(text)).toEqual([
      { kind: "text", text: "check " },
      {
        kind: "mention",
        mentionKind: "project",
        id: PROJECT_ID,
        name: "Dev Website",
        raw: `[@Dev Website](/projects/${PROJECT_ID})`,
      },
      { kind: "text", text: " with " },
      { kind: "mention", mentionKind: "person", id: USER_ID, name: "Ann", raw: `[@Ann](/u/${USER_ID})` },
      { kind: "text", text: "!" },
    ]);
  });

  test("normalizes upper-case ids and paths", () => {
    const [segment] = segmentChatMentions(`[@Ann](/U/${USER_ID.toUpperCase()})`);
    expect(segment).toMatchObject({ kind: "mention", mentionKind: "person", id: USER_ID });
  });

  test("ignores malformed tokens", () => {
    const text = "[@Ann](/u/not-a-uuid) [@](/projects/x)";
    expect(segmentChatMentions(text)).toEqual([{ kind: "text", text }]);
  });

  test("is safe to call repeatedly with the global regex", () => {
    const text = `[@Ann](/u/${USER_ID})`;
    expect(segmentChatMentions(text)).toHaveLength(1);
    expect(segmentChatMentions(text)).toHaveLength(1);
  });
});

describe("chatMentionsToPlainText", () => {
  test("renders every token as @name", () => {
    expect(chatMentionsToPlainText(`check [@Dev Website](/projects/${PROJECT_ID}) cc [@Ann](/u/${USER_ID})`)).toBe(
      "check @Dev Website cc @Ann",
    );
  });

  test("leaves plain text alone", () => {
    expect(chatMentionsToPlainText("see [docs](https://x.y)")).toBe("see [docs](https://x.y)");
  });
});

describe("chatMentionPreviewToPlainText", () => {
  test("reads a token cut off at the cap as @name, and full tokens as @name too", () => {
    const text = `cc [@Ann](/u/${USER_ID}) and [@Dev Webs`;
    expect(chatMentionPreviewToPlainText(text, text.length)).toBe("cc @Ann and @Dev Webs");
    expect(chatMentionPreviewToPlainText("see [@Dev](/projects/0e7c", 25)).toBe("see @Dev");
  });

  test("text shorter than the cap was not cut, so a literal trailing [@name] stays", () => {
    expect(chatMentionPreviewToPlainText("ping [@ops]", 200)).toBe("ping [@ops]");
    expect(chatMentionPreviewToPlainText(`cc [@Ann](/u/${USER_ID}) ping [@ops`, 200)).toBe("cc @Ann ping [@ops");
  });

  test("counts the cap in code points, like the server's left()", () => {
    // Two emoji are four UTF-16 units but two characters to Postgres.
    const text = "😀😀 [@Ann";
    expect(text.length).toBe(10);
    expect(chatMentionPreviewToPlainText(text, 8)).toBe("😀😀 @Ann");
    expect(chatMentionPreviewToPlainText(text, 10)).toBe(text);
  });
});

describe("findComposerMentionQuery", () => {
  test("finds an @query before the cursor, spaces included", () => {
    const text = "check project @Dev Web";
    expect(findComposerMentionQuery(text, text.length)).toEqual({ start: 14, end: text.length, query: "Dev Web" });
  });

  test("text after an already-picked @Name is the message, not a new query", () => {
    const text = "@Ann hi";
    const picked = [{ kind: "person" as const, id: "u-1", name: "Ann" }];
    expect(findComposerMentionQuery(text, text.length, picked)).toBeNull();
    expect(findComposerMentionQuery(text, text.length)).toEqual({ start: 0, end: text.length, query: "Ann hi" });
  });

  test("opens on a bare @", () => {
    expect(findComposerMentionQuery("hi @", 4)).toEqual({ start: 3, end: 4, query: "" });
  });

  test("extends the end over the word the cursor sits in", () => {
    expect(findComposerMentionQuery("@Dev rest", 3)).toEqual({ start: 0, end: 4, query: "De" });
  });

  test("closes after a trailing space, a newline, emails, and mid-word @", () => {
    expect(findComposerMentionQuery("@Dev ", 5)).toBeNull();
    expect(findComposerMentionQuery("@Dev\nx", 6)).toBeNull();
    expect(findComposerMentionQuery("mail me@example.com", 19)).toBeNull();
    expect(findComposerMentionQuery("no @", 2)).toBeNull();
  });

  test("closes once the query runs long", () => {
    const text = `@${"word ".repeat(12)}x`;
    expect(findComposerMentionQuery(text, text.length)).toBeNull();
  });
});

describe("replaceComposerMentionQuery", () => {
  test("inserts @Name and a trailing space, cursor after it", () => {
    const text = "check @Dev W tomorrow";
    const query = findComposerMentionQuery(text, 12);
    if (!query) throw new Error("expected query");
    expect(replaceComposerMentionQuery(text, query, "Dev Website")).toEqual({
      value: "check @Dev Website tomorrow",
      cursor: 19,
    });
  });
});

describe("serializeComposerMentions", () => {
  const project: ComposerMention = { kind: "project", id: PROJECT_ID, name: "Dev Website Awesomic" };
  const person: ComposerMention = { kind: "person", id: USER_ID, name: "Ann" };

  test("replaces each picked @Name with its token", () => {
    const result = serializeComposerMentions("check project @Dev Website Awesomic cc @Ann", [project, person]);
    expect(result.text).toBe(`check project [@Dev Website Awesomic](/projects/${PROJECT_ID}) cc [@Ann](/u/${USER_ID})`);
  });

  test("drops mentions whose text was deleted or edited", () => {
    expect(serializeComposerMentions("check @Dev Website cc @Annie", [project, person]).text).toBe(
      "check @Dev Website cc @Annie",
    );
  });

  test("does not match inside a longer word or an email", () => {
    expect(serializeComposerMentions("x@Ann @Anna", [person]).text).toBe("x@Ann @Anna");
  });

  test("prefers the longest name when one is a prefix of another", () => {
    const short: ComposerMention = { kind: "person", id: USER_ID, name: "Dev" };
    expect(serializeComposerMentions("@Dev Website Awesomic", [short, project]).text).toBe(
      `[@Dev Website Awesomic](/projects/${PROJECT_ID})`,
    );
  });

  test("serializes repeated mentions and keeps punctuation after them", () => {
    expect(serializeComposerMentions("@Ann, then @Ann.", [person]).text).toBe(
      `[@Ann](/u/${USER_ID}), then [@Ann](/u/${USER_ID}).`,
    );
  });

  test("maps indices after a token by the growth before them", () => {
    const text = "hi @Ann there";
    const result = serializeComposerMentions(text, [person]);
    const growth = `[@Ann](/u/${USER_ID})`.length - "@Ann".length;
    expect(result.mapIndex(0)).toBe(0);
    expect(result.mapIndex(3)).toBe(3);
    expect(result.mapIndex(text.length)).toBe(text.length + growth);
    expect(result.text.slice(result.mapIndex(7))).toBe(" there");
    // An index inside a mention lands after its token, never inside it.
    expect(result.mapIndex(5)).toBe(3 + `[@Ann](/u/${USER_ID})`.length);
  });

  test("is the identity with no picked mentions", () => {
    const result = serializeComposerMentions("@Ann", []);
    expect(result.text).toBe("@Ann");
    expect(result.mapIndex(2)).toBe(2);
  });
});

describe("pruneComposerMentions", () => {
  test("keeps only mentions still present as @Name", () => {
    const person: ComposerMention = { kind: "person", id: USER_ID, name: "Ann" };
    const project: ComposerMention = { kind: "project", id: PROJECT_ID, name: "Site" };
    expect(pruneComposerMentions("hello @Ann", [person, project])).toEqual([person]);
  });
});

describe("addComposerMention", () => {
  const OTHER_USER_ID = "16fd2706-8baf-433b-82eb-8c7fada847da";
  const ann: ComposerMention = { kind: "person", id: USER_ID, name: "Ann" };
  const otherAnn: ComposerMention = { kind: "person", id: OTHER_USER_ID, name: "Ann" };

  // One `@Ann` in the text can stand for only one mention, so serialization stays unambiguous.
  test("a second pick with the same name replaces the first: the last pick wins", () => {
    const mentions = addComposerMention([ann], otherAnn);
    expect(mentions).toEqual([otherAnn]);
    expect(serializeComposerMentions("@Ann and @Ann", mentions).text).toBe(
      `[@Ann](/u/${OTHER_USER_ID}) and [@Ann](/u/${OTHER_USER_ID})`,
    );
  });

  test("a project sharing a person's name replaces the person", () => {
    const site: ComposerMention = { kind: "project", id: PROJECT_ID, name: " Ann " };
    expect(addComposerMention([ann], site)).toEqual([{ kind: "project", id: PROJECT_ID, name: "Ann" }]);
  });

  test("re-picking the same mention keeps one entry, and different names coexist", () => {
    const project: ComposerMention = { kind: "project", id: PROJECT_ID, name: "Site" };
    expect(addComposerMention([ann, project], ann)).toEqual([project, ann]);
  });
});

describe("deserializeComposerMentions", () => {
  test("turns tokens into @Name and the mentions that serialize them back", () => {
    const wire = `check [@Dev Website](/projects/${PROJECT_ID}) cc [@Ann](/u/${USER_ID}).`;
    const plain = deserializeComposerMentions(wire);
    expect(plain.text).toBe("check @Dev Website cc @Ann.");
    expect(plain.mentions).toEqual([
      { kind: "project", id: PROJECT_ID, name: "Dev Website" },
      { kind: "person", id: USER_ID, name: "Ann" },
    ]);
    expect(serializeComposerMentions(plain.text, plain.mentions).text).toBe(wire);
  });

  test("leaves text without tokens alone", () => {
    expect(deserializeComposerMentions("hello @Ann")).toEqual({ text: "hello @Ann", mentions: [] });
  });
});

describe("editComposerMentionText", () => {
  test("re-serializes an edited plain form with the tokens the text still names", () => {
    const wire = `ask [@Ann](/u/${USER_ID}) about [@Site](/projects/${PROJECT_ID})`;
    expect(editComposerMentionText(wire, "please ask @Ann about it")).toBe(`please ask [@Ann](/u/${USER_ID}) about it`);
  });
});
