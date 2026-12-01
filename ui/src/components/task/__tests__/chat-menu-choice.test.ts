import { describe, expect, it, mock } from "bun:test";
import { createChatMenuChoice } from "../chat-menu";

function closeEvent(): Event & { prevented: boolean } {
  const event = { prevented: false, preventDefault() {} } as Event & { prevented: boolean };
  event.preventDefault = () => {
    event.prevented = true;
  };
  return event;
}

describe("createChatMenuChoice", () => {
  // Value: protects the phone's only way into chat search — the action opening
  // the search field must run after the closing sheet lets go of focus, once.
  it("runs an afterClose action only when the menu lets go of focus, and only once", () => {
    const choice = createChatMenuChoice();
    const open = mock(() => undefined);
    choice.choose({ key: "search", label: "Search in chat", icon: () => null, onSelect: open, afterClose: true });
    expect(open).not.toHaveBeenCalled();

    const first = closeEvent();
    choice.handleCloseAutoFocus(first);
    expect(open).toHaveBeenCalledTimes(1);
    expect(first.prevented).toBe(true);

    choice.handleCloseAutoFocus(closeEvent());
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("runs ordinary and keep-open actions at once; a keep-open close still hands focus back", () => {
    const choice = createChatMenuChoice();
    const rename = mock(() => undefined);
    const duplicate = mock(() => undefined);
    choice.choose({ key: "rename", label: "Rename chat", icon: () => null, onSelect: rename });
    expect(rename).toHaveBeenCalledTimes(1);
    choice.handleCloseAutoFocus(closeEvent());

    choice.choose({
      key: "duplicate",
      label: "Duplicate chat",
      icon: () => null,
      onSelect: duplicate,
      keepOpen: true,
      afterClose: true,
    });
    expect(duplicate).toHaveBeenCalledTimes(1);
    const close = closeEvent();
    choice.handleCloseAutoFocus(close);
    expect(close.prevented).toBe(false);
  });
});
