import { afterEach, describe, expect, test } from "bun:test";
import { type AgentEventEnvelope, parseAgentEventEnvelope } from "../../api/agent-session";
import { snakeToCamel } from "../../api/case";
import {
  CONNECTED_APP_TOOLS,
  personalAppToolkits,
  rememberAppIdentities,
  resetAppDirectoryForTests,
  usedAppsByClosingMessage,
} from "../connected-app-tools";
import {
  collapsedPersonalMark,
  personalConnectionLabel,
  personalConnectionOf,
  personalConnectionOfEntry,
} from "../personal-connection";

/** A tool_use envelope exactly as the worker writes it: snake_case wire, the mark on `content`. */
function wireToolUse(toolName: string, input: unknown, personal_connection?: unknown): unknown {
  return {
    id: "10000000-0000-4000-8000-000000000001",
    session_id: "20000000-0000-4000-8000-000000000002",
    seq: 4,
    role: "assistant",
    message_type: "tool_use",
    parent_id: null,
    subagent_id: null,
    created_at: "2026-10-21T00:00:00.000Z",
    content: {
      type: "tool_use",
      toolName,
      toolUseId: "call-1",
      input,
      ...(personal_connection === undefined ? {} : { personal_connection }),
    },
  };
}

const parse = (raw: unknown): AgentEventEnvelope => parseAgentEventEnvelope(snakeToCamel(raw));

afterEach(() => resetAppDirectoryForTests());

describe("personal_connection on the wire", () => {
  test("is read once at the envelope boundary as camelCase", () => {
    const envelope = parse(
      wireToolUse(CONNECTED_APP_TOOLS.run, { tool_slug: "GMAIL_SEND" }, { kind: "app", owner_name: "Alex" }),
    );
    expect(personalConnectionOf(envelope.content)).toEqual({ kind: "app", ownerName: "Alex" });
  });

  test("an unmarked call and a mark of a kind this client does not know both read as unmarked", () => {
    expect(personalConnectionOf(parse(wireToolUse("Read", {})).content)).toBeNull();
    const future = parse(wireToolUse("Read", {}, { kind: "passkey", owner_name: "Alex" }));
    expect(future.content.type).toBe("tool_use");
    expect(personalConnectionOf(future.content)).toBeNull();
  });
});

describe("personalConnectionOfEntry", () => {
  test("a grouped step is marked when any of its calls is, not only its first", () => {
    const group = [
      parse(wireToolUse("Bash", { command: "git status" })),
      parse(wireToolUse("Bash", { command: "git push" }, { kind: "github", owner_name: "Alex" })),
    ];
    expect(personalConnectionOfEntry(group)).toEqual({ kind: "github", ownerName: "Alex" });
    expect(personalConnectionOfEntry(group.slice(0, 1))).toBeNull();
  });
});

describe("collapsedPersonalMark", () => {
  const app = parse(wireToolUse(CONNECTED_APP_TOOLS.run, {}, { kind: "app", owner_name: "Alex" }));
  const key = parse(wireToolUse("Bash", { command: "ls" }, { kind: "key", owner_name: "Alex" }));

  test("a key use shows even beside a ringed app logo; an app use only when no ringed logo shows", () => {
    expect(collapsedPersonalMark([app, key], true)?.kind).toBe("key");
    expect(collapsedPersonalMark([app], true)).toBeNull();
    expect(collapsedPersonalMark([app], false)?.kind).toBe("app");
    expect(collapsedPersonalMark([], false)).toBeNull();
  });
});

describe("personalConnectionLabel", () => {
  test("names the app and whose connection it is, or the sender when the name is unknown", () => {
    expect(personalConnectionLabel({ kind: "app", ownerName: "Alex" }, "Gmail")).toBe(
      "Personal app — Gmail is using Alex's own connection in a shared project.",
    );
    expect(personalConnectionLabel({ kind: "agent_tool", ownerName: null }, "Notes")).toBe(
      "Personal app — Notes is using the sender's own connection in a shared project.",
    );
    expect(personalConnectionLabel({ kind: "key", ownerName: "Alex" })).toBe(
      "Personal key — this step runs with Alex's own keys in a shared project.",
    );
    expect(personalConnectionLabel({ kind: "github", ownerName: "Alex" })).toBe(
      "Personal GitHub — this step runs with Alex's own GitHub token in a shared project.",
    );
  });
});

describe("personalAppToolkits", () => {
  test("collects the apps whose runs the server marked, never an unmarked run", () => {
    rememberAppIdentities([
      { toolkit: "gmail", name: "Gmail", logoUrl: "" },
      { toolkit: "slack", name: "Slack", logoUrl: "" },
    ]);
    const envelopes = [
      parse(wireToolUse(CONNECTED_APP_TOOLS.run, { tool_slug: "GMAIL_SEND" }, { kind: "app", owner_name: "Alex" })),
      parse(wireToolUse(CONNECTED_APP_TOOLS.run, { tool_slug: "SLACK_POST" })),
    ];
    expect([...personalAppToolkits(envelopes).entries()]).toEqual([["gmail", { kind: "app", ownerName: "Alex" }]]);
  });

  test("a reply's footer rings only the apps its own turn ran personally", () => {
    rememberAppIdentities([{ toolkit: "gmail", name: "Gmail", logoUrl: "" }]);
    const message = (id: string, role: "user" | "assistant") =>
      parse({
        ...(wireToolUse("x", {}) as Record<string, unknown>),
        id,
        message_type: "message",
        content: { type: "message", role, text: "hi" },
      });
    const gmail = { tool_slug: "GMAIL_SEND" };
    const envelopes = [
      message("u1", "user"),
      parse(wireToolUse(CONNECTED_APP_TOOLS.run, gmail)),
      message("a1", "assistant"),
      message("u2", "user"),
      parse(wireToolUse(CONNECTED_APP_TOOLS.run, gmail, { kind: "app", owner_name: "Alex" })),
      message("a2", "assistant"),
    ];
    const used = usedAppsByClosingMessage(envelopes);
    expect(used.get("a1")?.personal.size).toBe(0);
    expect([...(used.get("a2")?.personal.keys() ?? [])]).toEqual(["gmail"]);
  });
});
