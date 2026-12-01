import { describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import type { TaskConversationItem, TurnSettlementNotice } from "../../../api/task-conversation";
import { makeStorage } from "../../../test-utils/storage-polyfill";

(globalThis as unknown as { localStorage: Storage }).localStorage = makeStorage();
mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | null | false | undefined>) => values.filter(Boolean).join(" "),
}));

const { buildSettlementNoticeMap, MessageSettlementNotice, SettlementNoticeProvider } = await import(
  "../settlement-notice-context"
);

const NOTICE: TurnSettlementNotice = {
  state: "settlement_failed",
  supportId: "0123456789abcdef",
  primary: { phase: "host_context_apply", reason: "host_apply_failed" },
  secondary: null,
};

function reply(id: string, settlement?: TurnSettlementNotice): TaskConversationItem {
  return {
    id,
    epochIndex: 1,
    seq: 2,
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "message",
    sourceSessionId: "session-1",
    role: "assistant",
    text: "Here is the layout.",
    model: "gemini-3.7-flash",
    ...(settlement ? { settlement } : {}),
  };
}

describe("buildSettlementNoticeMap", () => {
  it("indexes each notice by the reply it is bound to", () => {
    const map = buildSettlementNoticeMap([reply("plain"), reply("recovered", NOTICE)]);
    expect(map.get("recovered")).toEqual(NOTICE);
    expect(map.get("plain")).toBeUndefined();
    expect(map.size).toBe(1);
  });

  it("returns one shared empty map for the ordinary conversation", () => {
    expect(buildSettlementNoticeMap([reply("plain")])).toBe(buildSettlementNoticeMap([]));
  });
});

describe("MessageSettlementNotice", () => {
  it("renders the notice for the replayed message id", () => {
    const html = renderToString(
      createElement(
        SettlementNoticeProvider,
        { notices: buildSettlementNoticeMap([reply("recovered", NOTICE)]) },
        createElement(MessageSettlementNotice, { messageId: "recovered" }),
      ),
    );
    const { document } = parseHTML(`<body>${html}</body>`);
    const notice = document.querySelector("[data-testid='settlement-notice']");
    expect(notice?.getAttribute("data-settlement-state")).toBe("settlement_failed");
    expect(notice?.getAttribute("role")).toBe("status");
    expect(html).toContain("0123456789abcdef");
  });

  it("renders nothing for a message with no notice", () => {
    const html = renderToString(
      createElement(
        SettlementNoticeProvider,
        { notices: buildSettlementNoticeMap([reply("recovered", NOTICE)]) },
        createElement(MessageSettlementNotice, { messageId: "some-other-reply" }),
      ),
    );
    expect(html).toBe("");
  });

  /** A transcript with nothing to explain is the normal case, not a misuse. */
  it("renders nothing outside a provider instead of throwing", () => {
    expect(renderToString(createElement(MessageSettlementNotice, { messageId: "recovered" }))).toBe("");
  });
});
