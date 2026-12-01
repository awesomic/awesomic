import { describe, expect, test } from "bun:test";
import {
  drawerCloseReturnsFocusToToggle,
  resolveSidebarPresentation,
  sidebarOverlaysContent,
} from "../sidebar-presentation";

describe("sidebar presentation", () => {
  test("a phone gets the full-width sheet", () => {
    expect(resolveSidebarPresentation({ phone: true, tabletCompact: false })).toBe("phone-sheet");
  });

  test("an upright iPad or Split View pane gets the slide-over drawer", () => {
    expect(resolveSidebarPresentation({ phone: false, tabletCompact: true })).toBe("tablet-drawer");
  });

  test("everything else docks the sidebar", () => {
    expect(resolveSidebarPresentation({ phone: false, tabletCompact: false })).toBe("docked");
  });

  test("the phone shell wins if both predicates ever agree", () => {
    expect(resolveSidebarPresentation({ phone: true, tabletCompact: true })).toBe("phone-sheet");
  });

  test("only the docked sidebar sits beside the content", () => {
    expect(sidebarOverlaysContent("docked")).toBe(false);
    expect(sidebarOverlaysContent("phone-sheet")).toBe(true);
    expect(sidebarOverlaysContent("tablet-drawer")).toBe(true);
  });
});

describe("focus when the tablet drawer closes", () => {
  test("a dismissal (Escape, scrim, Hide sidebar) hands focus back to the header toggle", () => {
    expect(drawerCloseReturnsFocusToToggle({ closedForNavigation: false, focusLost: true })).toBe(true);
  });

  test("a navigation leaves focus to the page it opened", () => {
    expect(drawerCloseReturnsFocusToToggle({ closedForNavigation: true, focusLost: true })).toBe(false);
    expect(drawerCloseReturnsFocusToToggle({ closedForNavigation: true, focusLost: false })).toBe(false);
  });

  test("focus that already moved somewhere real stays there", () => {
    expect(drawerCloseReturnsFocusToToggle({ closedForNavigation: false, focusLost: false })).toBe(false);
  });
});
