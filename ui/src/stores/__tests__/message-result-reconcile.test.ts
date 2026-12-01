import { beforeEach, describe, expect, it, mock } from "bun:test";
import type { SessionMessagesPage } from "../../api/session-messages";
import type { TurnResult } from "../../api/turn-result";
import { RESULT_RECONCILE_SEQ_WINDOW, reconcileMessageResults, useMessageResultStore } from "../message-result-store";

const site: TurnResult = { v: 1, kind: "website", main: { path: "index.html" }, files: ["index.html"], extraFiles: 0 };
const siteWithNext: TurnResult = { ...site, next: [{ text: "Add a pricing page", kind: "keep_going" }] };

function reply(id: string, role: "assistant" | "user", result?: TurnResult): SessionMessagesPage["messages"][number] {
  return {
    id,
    sessionId: "session-1",
    seq: 10,
    role,
    parentId: null,
    subagentId: null,
    createdAt: "2026-11-23T00:00:00.000Z",
    messageType: "message",
    content: { type: "message", role, text: "Ready.", ...(result ? { result } : {}) },
  } as unknown as SessionMessagesPage["messages"][number];
}

function pageOf(...messages: SessionMessagesPage["messages"]): SessionMessagesPage {
  return { messages, nextFromSeq: null };
}

describe("reconcileMessageResults", () => {
  beforeEach(() => {
    useMessageResultStore.setState({ byMessageId: {}, slotsByTask: {} });
  });

  it("adopts a stored result whose live event was missed while the stream was down", async () => {
    const fetchPage = mock(() => Promise.resolve(pageOf(reply("reply-1", "assistant", site))));

    const adopted = await reconcileMessageResults("session-1", 40, fetchPage);

    expect(adopted).toBe(1);
    expect(useMessageResultStore.getState().byMessageId["reply-1"]).toEqual(site);
    expect(fetchPage).toHaveBeenCalledWith("session-1", {
      fromSeq: 40 - RESULT_RECONCILE_SEQ_WINDOW > 0 ? 40 - RESULT_RECONCILE_SEQ_WINDOW : 0,
      toSeq: 40,
    });
  });

  it("reads only the window behind the resume point", async () => {
    const fetchPage = mock(() => Promise.resolve(pageOf()));

    await reconcileMessageResults("session-1", 1_000, fetchPage);

    expect(fetchPage).toHaveBeenCalledWith("session-1", { fromSeq: 1_000 - RESULT_RECONCILE_SEQ_WINDOW, toSeq: 1_000 });
  });

  it("reads the window behind the resume point and the one behind where replay ended", async () => {
    const fetchPage = mock(() => Promise.resolve(pageOf()));

    // Resumed after 300, replay ended at 3000: the reply delivered at 300 and the newest replayed rows are both read.
    await reconcileMessageResults("session-1", 300, fetchPage, 3_000);

    expect(fetchPage.mock.calls).toEqual([
      ["session-1", { fromSeq: 300 - RESULT_RECONCILE_SEQ_WINDOW, toSeq: 300 }],
      ["session-1", { fromSeq: 3_000 - RESULT_RECONCILE_SEQ_WINDOW, toSeq: 3_000 }],
    ]);
  });

  it("joins the two windows when replay ended close to the resume point", async () => {
    const fetchPage = mock(() => Promise.resolve(pageOf()));

    await reconcileMessageResults("session-1", 300, fetchPage, 350);

    expect(fetchPage.mock.calls).toEqual([
      ["session-1", { fromSeq: 300 - RESULT_RECONCILE_SEQ_WINDOW, toSeq: 300 }],
      ["session-1", { fromSeq: 301, toSeq: 350 }],
    ]);
  });

  it("never shrinks the read below the resume point, whatever replay reports", async () => {
    const fetchPage = mock(() => Promise.resolve(pageOf()));

    await reconcileMessageResults("session-1", 300, fetchPage, 10);
    await reconcileMessageResults("session-1", 300, fetchPage, Number.NaN);

    expect(fetchPage.mock.calls).toEqual([
      ["session-1", { fromSeq: 300 - RESULT_RECONCILE_SEQ_WINDOW, toSeq: 300 }],
      ["session-1", { fromSeq: 300 - RESULT_RECONCILE_SEQ_WINDOW, toSeq: 300 }],
    ]);
  });

  it("still reads the replay window when the resume point is 0 (a chat whose first turn just ended)", async () => {
    const fetchPage = mock(() => Promise.resolve(pageOf(reply("reply-1", "assistant", site))));

    const adopted = await reconcileMessageResults("session-1", 0, fetchPage, 9);

    expect(adopted).toBe(1);
    expect(fetchPage.mock.calls).toEqual([["session-1", { fromSeq: 1, toSeq: 9 }]]);
  });

  it("keeps a live result that already has next steps over a stored one without them", async () => {
    useMessageResultStore.getState().setResult("reply-1", siteWithNext);

    const adopted = await reconcileMessageResults("session-1", 40, () =>
      Promise.resolve(pageOf(reply("reply-1", "assistant", site))),
    );

    expect(adopted).toBe(0);
    expect(useMessageResultStore.getState().byMessageId["reply-1"]).toEqual(siteWithNext);
  });

  it("upgrades a live result that lacks next steps to the stored one that has them", async () => {
    useMessageResultStore.getState().setResult("reply-1", site);

    const adopted = await reconcileMessageResults("session-1", 40, () =>
      Promise.resolve(pageOf(reply("reply-1", "assistant", siteWithNext))),
    );

    expect(adopted).toBe(1);
    expect(useMessageResultStore.getState().byMessageId["reply-1"]).toEqual(siteWithNext);
  });

  it("ignores user messages and replies without a result", async () => {
    const adopted = await reconcileMessageResults("session-1", 40, () =>
      Promise.resolve(pageOf(reply("u-1", "user", site), reply("reply-2", "assistant"))),
    );

    expect(adopted).toBe(0);
    expect(useMessageResultStore.getState().byMessageId).toEqual({});
  });

  it("does nothing before the stream has delivered anything", async () => {
    const fetchPage = mock(() => Promise.resolve(pageOf(reply("reply-1", "assistant", site))));

    expect(await reconcileMessageResults("session-1", 0, fetchPage)).toBe(0);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it("surfaces a failed read so the caller can log it, without touching the store", async () => {
    await expect(reconcileMessageResults("session-1", 40, () => Promise.reject(new Error("offline")))).rejects.toThrow(
      "offline",
    );
    expect(useMessageResultStore.getState().byMessageId).toEqual({});
  });
});
