import { describe, expect, test as it } from "bun:test";
import { modifierClickTabPath } from "../use-modifier-click-tabs";

const ORIGIN = "https://studio.example.com/explore";

function click(href: string | null, init: MouseEventInit, attrs: Record<string, string> = {}): MouseEvent {
  const anchor = {
    getAttribute: (name: string) => (name === "href" ? href : (attrs[name] ?? null)),
    hasAttribute: (name: string) => name in attrs,
  };
  const target = { closest: () => (href === null ? null : anchor) };
  return {
    button: 0,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    defaultPrevented: false,
    ...init,
    target,
  } as unknown as MouseEvent;
}

describe("modifierClickTabPath", () => {
  it("opens Cmd, Ctrl and middle clicks on in-app links as tabs", () => {
    expect(modifierClickTabPath(click("/tasks/abc?view=chat", { metaKey: true }), ORIGIN)).toBe("/tasks/abc?view=chat");
    expect(modifierClickTabPath(click("/projects/p1", { ctrlKey: true }), ORIGIN)).toBe("/projects/p1");
    expect(modifierClickTabPath(click("/skills", { button: 1 }), ORIGIN)).toBe("/skills");
  });

  it("leaves plain clicks, other sites, downloads and admin pages to the browser", () => {
    expect(modifierClickTabPath(click("/skills", {}), ORIGIN)).toBeNull();
    expect(modifierClickTabPath(click("https://example.com/x", { metaKey: true }), ORIGIN)).toBeNull();
    expect(modifierClickTabPath(click("/f.png", { metaKey: true }, { download: "" }), ORIGIN)).toBeNull();
    expect(modifierClickTabPath(click("/admin/trends", { metaKey: true }), ORIGIN)).toBeNull();
    expect(modifierClickTabPath(click(null, { metaKey: true }), ORIGIN)).toBeNull();
    expect(modifierClickTabPath(click("#top", { metaKey: true }), ORIGIN)).toBeNull();
    expect(modifierClickTabPath(click("/explore#top", { metaKey: true }), ORIGIN)).toBeNull();
    for (const href of [
      "/api/files/x",
      "/pricing",
      "/u/abc",
      "/share/agent/s/preview",
      "/link?url=x",
      "/trends/a/preview",
      "/settings/team",
      "/agent-v2/t1",
      "/login",
      "/docs",
      "/docs/capabilities/skills",
    ])
      expect(modifierClickTabPath(click(href, { metaKey: true }), ORIGIN)).toBeNull();
  });
});
