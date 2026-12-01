import { describe, expect, test } from "bun:test";
import {
  ATTENTION_ONLY_AGENT_MESSAGE_TYPES,
  attentionOnlyAgentMessagePredicateSql,
  READABLE_AGENT_MESSAGE_TYPE,
  readableAgentMessagePredicateSql,
} from "../readable-chat-message.ts";

describe("what the unread dot is allowed to notice", () => {
  test("the attention set is the two rows that wait on the reader without being transcript lines", () => {
    // Pinned by name, not by count. The dot going quiet for a question only the
    // user can answer is the failure this set exists to prevent, so a change
    // here has to be deliberate enough to edit this line.
    expect([...ATTENTION_ONLY_AGENT_MESSAGE_TYPES]).toEqual(["agent_question", "error"]);
  });

  test("the transcript line is not in it: the preview lateral already reads that one", () => {
    expect(ATTENTION_ONLY_AGENT_MESSAGE_TYPES).not.toContain(READABLE_AGENT_MESSAGE_TYPE);
  });

  test("the predicate admits named members, so a new message type fails closed", () => {
    // An allow-list, never a reject-list: a row type nobody has classified must
    // not light the dot by default, and the exhaustive map in the module means
    // a new `AgentEventType` cannot compile until someone decides.
    const sql = attentionOnlyAgentMessagePredicateSql("am");
    expect(sql).toBe("am.message_type IN ('agent_question', 'error')");
    expect(sql).not.toContain("<>");
    expect(sql).not.toContain("NOT IN");
  });

  test("the attention predicate never reads content, so it cannot pay a detoast", () => {
    // Migration 231 exists because evaluating a text filter on every row of a
    // session detoasted `content` and OOMed production. These rows are
    // recognized by type alone, which is what keeps that cost away.
    const sql = attentionOnlyAgentMessagePredicateSql("am");
    expect(sql).not.toContain("content");
    // Where the preview's own predicate must read it.
    expect(readableAgentMessagePredicateSql("am")).toContain("content");
  });
});
