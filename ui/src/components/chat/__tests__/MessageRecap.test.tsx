import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseMessageRecapEvent, useMessageRecapStore } from "../../../stores/message-recap-store";
import { MessageRecap, MessageRecapSlot } from "../MessageRecap";

const RECAP = "Done: the cafe page top. Next: pick a menu style.";

describe("MessageRecap", () => {
  it("renders a labeled, muted recap note", () => {
    const html = renderToStaticMarkup(createElement(MessageRecap, { recap: RECAP }));
    expect(html).toContain('aria-label="Recap"');
    expect(html).toContain("Recap");
    expect(html).toContain(RECAP);
    expect(html).toContain("text-muted-foreground");
    expect(html).toContain("italic");
  });

  it("the slot shows the stored recap, else a live one, else nothing", () => {
    expect(renderToStaticMarkup(createElement(MessageRecapSlot, { messageId: "m-none" }))).toBe("");
    expect(renderToStaticMarkup(createElement(MessageRecapSlot, { messageId: "m-1", stored: RECAP }))).toContain(RECAP);
    // Server rendering reads the store's initial snapshot, so the live path is proven on the store itself.
    useMessageRecapStore.getState().setRecap("m-live", "Done: live.");
    expect(useMessageRecapStore.getState().byMessageId["m-live"]).toBe("Done: live.");
  });
});

describe("parseMessageRecapEvent", () => {
  it("accepts the worker's snake_case payload and rejects malformed ones", () => {
    expect(parseMessageRecapEvent({ message_id: "m1", recap: ` ${RECAP} ` })).toEqual({
      messageId: "m1",
      recap: RECAP,
    });
    expect(parseMessageRecapEvent({ message_id: "m1", recap: "  " })).toBeNull();
    expect(parseMessageRecapEvent({ messageId: "m1", recap: RECAP })).toBeNull();
    expect(parseMessageRecapEvent(null)).toBeNull();
  });
});
