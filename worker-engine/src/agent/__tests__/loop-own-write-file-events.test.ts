/**
 * A write tool's own file event on a turn whose host watcher is off.
 *
 * With `watchWorkspace: false` (Vercel Sandbox and project-VM turns) nothing
 * watches the host folder, so the successful write tool is the only timely
 * report of the file: `runAgentTurn` turns it into a `file_write` event right
 * after the tool result, which is what the chat's file card, preview and reply
 * link read. Everything here is injected fakes and path strings that are never
 * touched on disk.
 */

import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, FileWritePayload } from "../../shared/types/events.ts";
import { runAgentTurn } from "../loop.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";
import type { AgentProvider } from "../providers/provider.ts";
import type { WorkspaceWatcher } from "../workspace.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";

function fakeWatcher(): { factory: (cwd: string, onFileWrite: (e: FileWritePayload) => void) => WorkspaceWatcher } {
  return { factory: () => ({ async stop() {} }) };
}

async function drain(stream: AsyncGenerator<AgentEventEnvelope>): Promise<AgentEventEnvelope[]> {
  const out: AgentEventEnvelope[] = [];
  for await (const e of stream) out.push(e);
  return out;
}

describe("runAgentTurn: a write tool's own file event", () => {
  test("a turn sharing its folder with other chats claims only its own writes, not a sibling's save", async () => {
    const provider: AgentProvider = {
      id: "claude",
      run() {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.started", provider: "claude", providerSessionId: "shared-folder" };
          // A sibling chat saves `a.html` into the shared host folder mid-turn.
          siblingSave("a.html");
          yield {
            type: "tool_use",
            toolName: "Write",
            toolUseId: "write-own",
            input: { file_path: "/workspace/project/b.html", content: "mine" },
          };
          yield { type: "tool_result", toolUseId: "write-own", output: "created", isError: false };
          yield { type: "session.completed" };
        }
        return { events: events(), async interrupt() {} };
      },
    };
    let siblingSave: (path: string) => void = () => undefined;
    const watcherFactory: ReturnType<typeof fakeWatcher>["factory"] = (_cwd, onFileWrite) => {
      siblingSave = (path) =>
        onFileWrite({ type: "file_write", path, size: 1, mimeType: "text/html", deletedAt: null });
      return { async stop() {} };
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: "/workspace/project",
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory,
      watchWorkspace: false,
    });

    const events = await drain(turn.events);

    // The chat sees its own Write as a file. The watcher is never started, so the sibling's save cannot appear.
    const fileWrites = events.filter((event) => event.message_type === "file_write");
    expect(fileWrites.map((event) => event.content)).toEqual([
      { type: "file_write", path: "b.html", size: 4, mimeType: "text/html", deletedAt: null },
    ]);
    // It lands right after the write's own result, before anything the agent says next.
    const resultIndex = events.findIndex((event) => event.message_type === "tool_result");
    expect(events.indexOf(fileWrites[0] as (typeof events)[number])).toBe(resultIndex + 1);
    // A whole-file Write also records the bytes it left (the Drive overwrite notice reads them).
    expect((await turn.done).touchedFiles).toEqual([
      { path: "b.html", deleted: false, writtenSha256: [expect.any(String)] },
    ]);
  });


  test("a Claude turn in Vercel Sandbox shows each file it edits, and not one it failed to write", async () => {
    const vmRoot = "/vercel/sandbox/artifacts/projects/p1";
    const provider: AgentProvider = {
      id: "claude",
      run() {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.started", provider: "claude", providerSessionId: "claude-vm" };
          yield {
            type: "tool_use",
            toolName: "Edit",
            toolUseId: "edit-vm",
            input: { file_path: `${vmRoot}/site/index.html`, old_string: "a", new_string: "b" },
          };
          yield { type: "tool_result", toolUseId: "edit-vm", output: "updated", isError: false };
          yield {
            type: "tool_use",
            toolName: "Write",
            toolUseId: "write-failed",
            input: { file_path: `${vmRoot}/broken.html`, content: "x" },
          };
          yield { type: "tool_result", toolUseId: "write-failed", output: "EACCES", isError: true };
          yield { type: "message", role: "assistant", text: "Updated site/index.html." };
          yield { type: "session.completed" };
        }
        return { events: events(), async interrupt() {} };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: vmRoot,
      hostWorkspaceRoot: "/workspace/artifacts/projects/p1",
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: fakeWatcher().factory,
      watchWorkspace: false,
    });

    const events = await drain(turn.events);

    const fileWrites = events.filter((event) => event.message_type === "file_write");
    // An Edit does not carry the whole file, so its size is unknown here.
    expect(fileWrites.map((event) => event.content)).toEqual([
      { type: "file_write", path: "site/index.html", size: 0, mimeType: "text/html", deletedAt: null },
    ]);
    const reply = events.find((event) => event.message_type === "message" && event.role === "assistant");
    expect(fileWrites[0]?.seq).toBeLessThan(reply?.seq as number);
  });

  test("a turn the host watcher covers gets no second file event from its write tool", async () => {
    const provider: AgentProvider = {
      id: "claude",
      run() {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.started", provider: "claude", providerSessionId: "host-watch" };
          yield {
            type: "tool_use",
            toolName: "Write",
            toolUseId: "write-host",
            input: { file_path: "/workspace/project/a.html", content: "hi" },
          };
          yield { type: "tool_result", toolUseId: "write-host", output: "created", isError: false };
          yield { type: "session.completed" };
        }
        return { events: events(), async interrupt() {} };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: "/workspace/project",
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: fakeWatcher().factory,
    });

    const events = await drain(turn.events);

    expect(events.filter((event) => event.message_type === "file_write")).toEqual([]);
  });

  test("a sub-agent's write tool is a file write, marked isolated only when the runner says its folder was a copy", async () => {
    const vmRoot = "/vercel/sandbox/artifacts/projects/p1";
    const childWrite = (subagentId: string, isolatedWorkspace: boolean): NormalizedEvent[] => [
      {
        type: "tool_use",
        toolName: "Write",
        toolUseId: `w-${subagentId}`,
        input: { file_path: `${vmRoot}/${subagentId}.html`, content: "hi" },
        subagentId,
      },
      {
        type: "tool_result",
        toolUseId: `w-${subagentId}`,
        output: "created",
        isError: false,
        subagentId,
        ...(isolatedWorkspace ? { isolatedWorkspace: true } : {}),
      },
    ];
    const provider: AgentProvider = {
      id: "claude",
      run() {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.started", provider: "claude", providerSessionId: "children" };
          // Claude's own Task sub-agent: its folder is the project's, and nothing marks it.
          for (const event of childWrite("native-task", false)) yield event;
          // A Studio sub-agent that worked on a throwaway copy: the runner marks it.
          for (const event of childWrite("copy", true)) yield event;
          yield { type: "session.completed" };
        }
        return { events: events(), async interrupt() {} };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd: vmRoot,
      hostWorkspaceRoot: "/workspace/artifacts/projects/p1",
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: fakeWatcher().factory,
      watchWorkspace: false,
    });

    const events = await drain(turn.events);

    const writes = events.filter((event) => event.message_type === "file_write").map((event) => event.content);
    expect(writes).toEqual([
      expect.objectContaining({ path: "native-task.html", subagentId: "native-task" }),
      expect.objectContaining({ path: "copy.html", subagentId: "copy", isolatedWorkspace: true }),
    ]);
    expect(writes[0]).not.toHaveProperty("isolatedWorkspace");
    // The marker is the runner's fact about the child, not part of what the transcript keeps of a tool result.
    const results = events.filter((event) => event.message_type === "tool_result").map((event) => event.content);
    for (const result of results) expect(result).not.toHaveProperty("isolatedWorkspace");
  });
});
