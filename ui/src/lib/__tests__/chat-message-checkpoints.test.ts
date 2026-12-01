import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { AgentEventEnvelope, AgentEventPayload } from "../../api/agent-session";
import {
  activeChatCheckpointId,
  buildChatMessageCheckpoints,
  CHAT_CHECKPOINT_DATA_ATTRIBUTE,
  checkpointIdPerRow,
  resolveActiveChatCheckpointId,
  resolveChatCheckpointScrollState,
} from "../chat-message-checkpoints";

function envelope(seq: number, content: AgentEventPayload): AgentEventEnvelope {
  return {
    id: `message-${seq}`,
    sessionId: "session-1",
    seq,
    role: content.type === "message" ? content.role : "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: `2026-07-21T12:0${seq}:00.000Z`,
  };
}

describe("buildChatMessageCheckpoints", () => {
  test("derives ordered checkpoints only from user messages", () => {
    const checkpoints = buildChatMessageCheckpoints([
      envelope(4, { type: "message", role: "user", text: "Make the hero more editorial" }),
      envelope(2, { type: "thinking", text: "Reviewing files" }),
      envelope(1, {
        type: "message",
        role: "user",
        text: "  Create   the launch page\nfor Acme  ",
        author: { id: "user-1", email: "grace@example.test", name: "Grace", avatarUrl: null },
      }),
      envelope(3, { type: "message", role: "assistant", text: "Draft complete" }),
    ]);

    expect(checkpoints).toEqual([
      {
        id: "message-1",
        sessionId: "session-1",
        label: "Create the launch page for Acme",
        authorName: "Grace",
        createdAt: "2026-07-21T12:01:00.000Z",
      },
      {
        id: "message-4",
        sessionId: "session-1",
        label: "Make the hero more editorial",
        authorName: null,
        createdAt: "2026-07-21T12:04:00.000Z",
      },
    ]);
  });

  test("uses attachment names for an attachment-only prompt", () => {
    const checkpoints = buildChatMessageCheckpoints([
      envelope(1, {
        type: "message",
        role: "user",
        text: "",
        attachments: [
          { type: "file", fileId: "file-1", name: "brief.pdf", mimeType: "application/pdf" },
          { type: "image", fileId: "file-2", name: "reference.png", mimeType: "image/png" },
        ],
      }),
    ]);

    expect(checkpoints[0]?.label).toBe("brief.pdf + reference.png");
  });

  test("pins the DOM data attribute used by the history list and message anchors", () => {
    expect(CHAT_CHECKPOINT_DATA_ATTRIBUTE).toBe("data-chat-checkpoint-id");
  });

  test("keeps an explicitly selected older checkpoint active near the tail", () => {
    expect(
      resolveChatCheckpointScrollState({
        selectedCheckpointId: "message-3",
        latestCheckpointId: "message-4",
        isNearTail: true,
      }),
    ).toEqual({
      activeCheckpointId: "message-3",
      followsTail: false,
      shouldMeasure: false,
    });
  });
});

describe("resolveActiveChatCheckpointId", () => {
  const checkpoints = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];

  test("picks the last mounted prompt at or above the activation line", () => {
    const mounted = [
      { id: "b", top: 10 },
      { id: "c", top: 200 },
      { id: "d", top: 900 },
    ];
    expect(resolveActiveChatCheckpointId(mounted, 300, checkpoints)).toBe("c");
  });

  test("falls back to the unmounted prompt before the first mounted one when that one is still below the line", () => {
    expect(resolveActiveChatCheckpointId([{ id: "c", top: 700 }], 300, checkpoints)).toBe("b");
  });

  test("keeps the first prompt of the chat and reports none when nothing is mounted", () => {
    expect(resolveActiveChatCheckpointId([{ id: "a", top: 700 }], 300, checkpoints)).toBe("a");
    expect(resolveActiveChatCheckpointId([], 300, checkpoints)).toBeNull();
  });
});

describe("checkpointIdPerRow", () => {
  test("gives every row of a long turn the prompt that started it, mounted or not", () => {
    const rows = ["a", ...Array<null>(200).fill(null), "b", null, null];
    const perRow = checkpointIdPerRow(rows);
    // Reading deep in turn A while only a distant prompt is mounted still names A.
    expect(perRow[150]).toBe("a");
    expect(perRow[201]).toBe("b");
    expect(perRow[203]).toBe("b");
  });

  test("leaves rows before the first prompt without one", () => {
    expect(checkpointIdPerRow([null, null, "a", null])).toEqual([null, null, "a", "a"]);
    expect(checkpointIdPerRow([])).toEqual([]);
  });
});

describe("activeChatCheckpointId", () => {
  // Rows laid out by `data-top`/`data-height`; the view is 0–900, so its line sits at 300.
  function page(html: string): HTMLElement {
    const { document } = parseHTML(`<!doctype html><html><body><section id="s">${html}</section></body></html>`);
    const rect = (top: number, height: number) => ({ top, bottom: top + height });
    for (const node of document.querySelectorAll<HTMLElement>("[data-top]")) {
      const top = Number(node.getAttribute("data-top"));
      const height = Number(node.getAttribute("data-height") ?? "50");
      node.getBoundingClientRect = () => rect(top, height) as DOMRect;
    }
    const scroller = document.getElementById("s") as unknown as HTMLElement;
    scroller.getBoundingClientRect = () => rect(0, 900) as DOMRect;
    Object.defineProperty(scroller, "clientHeight", { value: 900 });
    return scroller;
  }
  const checkpoints = [{ id: "a" }, { id: "b" }, { id: "c" }];

  test("the history row crossing the line names its prompt, mounted or not", () => {
    const scroller = page(`
      <div data-chat-row-checkpoint-id="a" data-top="100" data-height="400"></div>
      <div data-chat-row-checkpoint-id="c" data-top="500"><div data-chat-checkpoint-id="c" data-top="500"></div></div>`);
    expect(activeChatCheckpointId(scroller, checkpoints)).toBe("a");
  });

  test("below the history, the live turn's own prompt decides", () => {
    const scroller = page(`
      <div data-chat-row-checkpoint-id="a" data-top="-200" data-height="100"></div>
      <div data-chat-checkpoint-id="c" data-top="150"></div>`);
    expect(activeChatCheckpointId(scroller, checkpoints)).toBe("c");
  });

  test("below the history with no prompt of the live turn above the line, the history's last prompt stays", () => {
    const scroller = page(`
      <div data-chat-row-checkpoint-id="a" data-top="-400" data-height="100"></div>
      <div data-chat-row-checkpoint-id="b" data-top="-200" data-height="100"></div>
      <div data-chat-checkpoint-id="c" data-top="700"></div>`);
    expect(activeChatCheckpointId(scroller, checkpoints)).toBe("b");
  });
});
