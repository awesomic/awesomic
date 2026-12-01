import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatSendButton } from "../chat-send-button";

describe("ChatSendButton", () => {
  it("is a submit button labelled Send with an arrow", () => {
    const html = renderToStaticMarkup(createElement(ChatSendButton, {}));
    expect(html).toContain('type="submit"');
    expect(html).toContain('data-size="composer"');
    expect(html).toMatch(/>Send<svg/);
  });

  it("takes a type, a label, a disabled state and extra classes", () => {
    const html = renderToStaticMarkup(
      createElement(ChatSendButton, { type: "button", label: "Queue", disabled: true, className: "phone:h-11!" }),
    );
    expect(html).toContain('type="button"');
    expect(html).toContain(">Queue<");
    expect(html).toMatch(/\sdisabled=""/);
    expect(html).toContain("phone:h-11!");
  });
});
