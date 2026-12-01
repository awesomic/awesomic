import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload } from "../../../api/agent-session";
import { formatNativeTranscript } from "../format";

describe("formatNativeTranscript", () => {
  test("formats the universal CLI line kinds and active streaming text", () => {
    const lines = formatNativeTranscript({
      envelopes: [
        envelope(1, {
          type: "lifecycle",
          status: "running",
          providerInit: {
            provider: "codex",
            model: "gpt-5.6-sol",
            toolCount: 1,
            toolNames: ["Bash"],
            mcpServerCount: 0,
            mcpServerNames: [],
          },
          usage: { inputTokens: 10, outputTokens: 5 },
        }),
        envelope(2, { type: "message", role: "user", text: "Inspect the repo" }),
        envelope(3, { type: "thinking", text: "I should inspect the files." }),
        envelope(4, { type: "tool_use", toolName: "Bash", toolUseId: "tool-1", input: { command: "rg --files" } }),
        envelope(5, {
          type: "tool_result",
          toolUseId: "tool-1",
          output: "\u001b[32mui/src/App.tsx\u001b[0m",
          isError: false,
        }),
        envelope(6, { type: "message", role: "assistant", text: "The repo is ready.", model: "gpt-5.6-sol" }),
        envelope(7, { type: "error", message: "session stopped", recoverable: true }),
      ],
      streamingMessages: new Map([["draft-1", "Still working…"]]),
    });

    expect(lines.map(({ kind, text }) => ({ kind, text }))).toEqual([
      { kind: "meta", text: "model: gpt-5.6-sol" },
      { kind: "meta", text: "tokens: 15" },
      { kind: "user", text: "> Inspect the repo" },
      { kind: "thinking", text: "I should inspect the files." },
      { kind: "command", text: "$ rg --files" },
      { kind: "output", text: "ui/src/App.tsx" },
      { kind: "message", text: "The repo is ready." },
      { kind: "error", text: "error: session stopped" },
      { kind: "message", text: "Still working…" },
    ]);
  });

  test("keeps HTML inert, strips ANSI garbage, marks failed tools red, and bounds long output", () => {
    const unsafe = `<script>alert("x")</script>\u001b[31m${"line\n".repeat(250)}\u001b[0m`;
    const [line] = formatNativeTranscript({
      envelopes: [envelope(1, { type: "tool_result", toolUseId: "tool-1", output: unsafe, isError: true })],
      streamingMessages: new Map(),
    });

    expect(line?.kind).toBe("error");
    expect(line?.text).toStartWith('error: <script>alert("x")</script>line');
    expect(line?.text).not.toContain("\u001b[");
    expect(line?.text).toEndWith("… output truncated");
  });

  test("ignores non-shell tools and renders mixed-provider envelopes through the same path", () => {
    const lines = formatNativeTranscript({
      envelopes: [
        envelope(1, { type: "tool_use", toolName: "Read", toolUseId: "read-1", input: { path: "README.md" } }),
        envelope(2, { type: "tool_use", toolName: "shellToolCall", toolUseId: "shell-1", input: { cmd: "pwd" } }),
        envelope(3, { type: "message", role: "assistant", text: "Done", model: "claude-sonnet-4-6" }),
      ],
      streamingMessages: new Map(),
    });

    expect(lines.map((line) => line.text)).toEqual(["$ pwd", "model: claude-sonnet-4-6", "Done"]);
  });
});

function envelope(seq: number, content: AgentEventPayload): AgentEventEnvelope {
  return {
    id: `event-${seq}`,
    sessionId: "session-1",
    seq,
    role: content.type === "message" ? content.role : content.type === "tool_result" ? "tool" : "assistant",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: "2026-08-29T00:00:00.000Z",
  } as AgentEventEnvelope;
}

describe("secret redaction parity with the studio evidence path", () => {
  const envelope = (content: Record<string, unknown>, id = "s1"): never =>
    ({
      id,
      sessionId: "sess",
      seq: 1,
      role: "assistant",
      messageType: String(content.type),
      content,
      parentId: null,
      subagentId: null,
      createdAt: "2026-08-29T00:00:00.000Z",
    }) as never;

  test("a credential assignment in a shell command never reaches a native line", () => {
    const lines = formatNativeTranscript({
      envelopes: [
        envelope({
          type: "tool_use",
          toolName: "Bash",
          toolUseId: "t1",
          input: { command: "export OPENAI_API_KEY=sk-super-secret-123 && run" },
        }),
      ],
      streamingMessages: new Map(),
    });
    const command = lines.find((line) => line.kind === "command");
    expect(command?.text).toContain("[REDACTED]");
    expect(command?.text).not.toContain("sk-super-secret-123");
  });

  test("a bearer token in tool output never reaches a native line", () => {
    const lines = formatNativeTranscript({
      envelopes: [
        envelope({
          type: "tool_result",
          toolUseId: "t1",
          output: "Authorization: Bearer abc.def.ghi-secret\ndone",
          isError: false,
        }),
      ],
      streamingMessages: new Map(),
    });
    const output = lines.find((line) => line.kind === "output");
    expect(output?.text).toContain("[REDACTED BEARER TOKEN]");
    expect(output?.text).not.toContain("abc.def.ghi-secret");
  });
});
