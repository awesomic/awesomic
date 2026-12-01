import { describe, expect, test } from "bun:test";
import type { NormalizedEvent } from "../../normalized-event.ts";
import { createThinCodexStreamParser } from "../thin-stream-parser.ts";

const line = (value: unknown) => JSON.stringify(value);
const assistant = (text: string) => line({ type: "item.completed", item: { id: "m", type: "agent_message", text } });

function messages(events: NormalizedEvent[]): string[] {
  return events
    .filter((event): event is Extract<NormalizedEvent, { type: "message" }> => event.type === "message")
    .map((event) => event.text);
}

describe("createThinCodexStreamParser framing", () => {
  test("reassembles split JSONL and preserves multiple CRLF records", () => {
    const parser = createThinCodexStreamParser({ model: "gpt-test" });
    const first = assistant("first");
    expect(parser.push(first.slice(0, 12))).toEqual([]);
    expect(messages(parser.push(`${first.slice(12)}\r\n${assistant("second")}\r\n`))).toEqual(["first", "second"]);
  });

  test("flushes one unterminated tail exactly once", () => {
    const parser = createThinCodexStreamParser();
    expect(parser.push(assistant("tail"))).toEqual([]);
    expect(messages(parser.flush())).toEqual(["tail"]);
    expect(parser.flush()).toEqual([]);
  });

  test("ignores blank, prose, malformed, and unknown lines; only prose reaches diagnostics", () => {
    const diagnostics: string[] = [];
    const parser = createThinCodexStreamParser({ onDiagnosticLine: (value) => diagnostics.push(value) });
    expect(parser.unread()).toBeNull();
    expect(parser.push(`\nReading stdin...\n{ broken\n${line({ type: "future.event" })}\n`)).toEqual([]);
    expect(messages(parser.push(`${assistant("ok")}\n`))).toEqual(["ok"]);
    // A cut `{` record carries project paths: it is counted, never handed on.
    expect(diagnostics).toEqual(["Reading stdin..."]);
    expect(parser.unread()).toEqual({
      unparseable_lines: 1,
      unparseable_bytes: Buffer.byteLength("{ broken"),
      non_json_lines: 1,
      non_json_bytes: Buffer.byteLength("Reading stdin..."),
    });
  });
});

describe("createThinCodexStreamParser terminal state", () => {
  test("maps completion through the classic mapper and records it", () => {
    const parser = createThinCodexStreamParser({ model: "gpt-test" });
    const events = parser.push(`${line({ type: "turn.completed", usage: { input_tokens: 3 } })}\n`);
    expect(parser.terminalEvent()).toBe("completed");
    expect(events).toContainEqual(expect.objectContaining({ type: "session.completed", model: "gpt-test" }));
  });

  test("records provider failure as a real terminal event", () => {
    const parser = createThinCodexStreamParser();
    const events = parser.push(`${line({ type: "turn.failed", error: { message: "nope" } })}\n`);
    expect(parser.terminalEvent()).toBe("failed");
    expect(events).toContainEqual(expect.objectContaining({ type: "session.error", message: "nope" }));
  });

  test("does not observe an unterminated terminal record until flush", () => {
    const parser = createThinCodexStreamParser();
    parser.push(line({ type: "turn.completed" }));
    expect(parser.terminalEvent()).toBeNull();
    parser.flush();
    expect(parser.terminalEvent()).toBe("completed");
  });

  test("a turn that ends on tool work without closing text is still completed", () => {
    const parser = createThinCodexStreamParser();
    parser.push(`${assistant("commentary")}\n`);
    parser.push(`${line({ type: "item.completed", item: { id: "c", type: "command_execution" } })}\n`);
    const events = parser.push(`${line({ type: "turn.completed" })}\n`);
    expect(parser.terminalEvent()).toBe("completed");
    expect(events.map((event) => event.type)).toContain("session.completed");
  });
});

describe("thin Codex stream probe", () => {
  test("counts started and completed items and keeps the last event types, never their text", () => {
    const parser = createThinCodexStreamParser();
    parser.push(
      `${[
        line({ type: "thread.started" }),
        line({ type: "item.started", item: { id: "c1", type: "command_execution", command: "secret cmd" } }),
        line({ type: "item.started", item: { id: "c2", type: "command_execution", command: "secret cmd" } }),
        line({ type: "item.completed", item: { id: "c1", type: "command_execution", aggregated_output: "secret" } }),
        line({ type: "turn.completed" }),
      ].join("\n")}\n`,
    );

    const probe = parser.probe();
    expect(probe).toEqual({
      eventsParsed: 5,
      itemsStarted: 2,
      itemsCompleted: 1,
      lastEventTypes: [
        "thread.started",
        "item.started:command_execution",
        "item.started:command_execution",
        "item.completed:command_execution",
        "turn.completed",
      ],
    });
    expect(JSON.stringify(probe)).not.toContain("secret");
  });

  test("reports a type that is not a short identifier as other", () => {
    const parser = createThinCodexStreamParser();
    parser.push(`${line({ type: "item.completed", item: { id: "x", type: "Print the secret token now" } })}\n`);

    expect(parser.probe().lastEventTypes).toEqual(["item.completed:other"]);
  });
});
