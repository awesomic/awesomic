import { afterEach, describe, expect, it, mock } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { fetchSessionMessages } from "../session-messages";

installStoragePolyfills();

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function toolUseWire(seq: number): Record<string, unknown> {
  return {
    id: `envelope-${seq}`,
    session_id: "session-1",
    seq,
    role: "assistant",
    parent_id: null,
    subagent_id: null,
    created_at: "2026-10-19T00:00:00.000Z",
    message_type: "tool_use",
    content: { type: "tool_use", tool_name: "Read", tool_use_id: `tool-${seq}`, input: { file_path: "a.ts" } },
  };
}

function installResponse(body: unknown, captures: string[] = []): void {
  globalThis.fetch = mock((url: string) => {
    captures.push(url);
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);
  }) as unknown as typeof fetch;
}

describe("fetchSessionMessages", () => {
  it("requests the session seq range and returns parsed envelopes", async () => {
    const captures: string[] = [];
    installResponse({ messages: [toolUseWire(7), toolUseWire(8)], next_from_seq: 9 }, captures);

    const page = await fetchSessionMessages("session/1", { fromSeq: 7, toSeq: 40 });

    expect(captures).toHaveLength(1);
    expect(captures[0]).toContain("/agent/sessions/session%2F1/messages?from_seq=7&to_seq=40");
    expect(page.nextFromSeq).toBe(9);
    expect(page.messages.map((envelope) => envelope.seq)).toEqual([7, 8]);
    const first = page.messages[0]?.content;
    expect(first?.type === "tool_use" ? first.toolName : null).toBe("Read");
  });

  it("drops a malformed envelope instead of failing the whole range", async () => {
    installResponse({ messages: [toolUseWire(1), { id: "broken" }, toolUseWire(3)], next_from_seq: null });

    const page = await fetchSessionMessages("session-1", { fromSeq: 1, toSeq: 3 });

    expect(page.messages.map((envelope) => envelope.seq)).toEqual([1, 3]);
    expect(page.nextFromSeq).toBeNull();
  });

  it("rejects a response whose outer shape is wrong", async () => {
    installResponse({ messages: "nope", next_from_seq: null });

    await expect(fetchSessionMessages("session-1", { fromSeq: 1, toSeq: 2 })).rejects.toThrow();
  });

  it("rejects a resume seq that is not a non-negative integer", async () => {
    installResponse({ messages: [], next_from_seq: -1 });

    await expect(fetchSessionMessages("session-1", { fromSeq: 1, toSeq: 2 })).rejects.toThrow();
  });
});
