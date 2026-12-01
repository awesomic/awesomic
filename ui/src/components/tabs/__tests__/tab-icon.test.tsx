import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { TabDescriptor } from "../../../stores/tabs-store";
import type { Task } from "../../../stores/task-store";
import { TabIcon, TabStateMarker } from "../TabIcon";
import type { TabChatState } from "../use-tab-chat";

const chatTab: TabDescriptor = { id: "a", kind: "chat", path: "/tasks/t1", title: "" };
const filesTab: TabDescriptor = { id: "b", kind: "file", path: "/tasks/t1/files", title: "Files" };
const task = { id: "t1", provider: "claude", status: "completed" } as Task;
const chat = (over: Partial<TabChatState> = {}): TabChatState => ({
  task,
  running: false,
  unread: false,
  person: null,
  ...over,
});
const person = { name: "Daria K", avatarUrl: null, label: "Assigned to Daria K" };

describe("TabIcon", () => {
  test("a project's Apps tab shows the Apps puzzle, other Explore tabs the compass", () => {
    const apps: TabDescriptor = { id: "c", kind: "chat", path: "/explore?project=p1&type=apps", title: "Apps" };
    const explore: TabDescriptor = { id: "d", kind: "chat", path: "/explore?type=skills", title: "Explore" };
    expect(renderToStaticMarkup(<TabIcon tab={apps} chat={chat({ task: null })} />)).toContain("lucide-puzzle");
    const appsWithHash = { ...apps, path: "/explore?type=apps#top" };
    expect(renderToStaticMarkup(<TabIcon tab={appsWithHash} chat={chat({ task: null })} />)).toContain("lucide-puzzle");
    expect(renderToStaticMarkup(<TabIcon tab={explore} chat={chat({ task: null })} />)).toContain("lucide-compass");
  });

  test("a chat tab leads with its agent's logo, named as on the Recents row", () => {
    const html = renderToStaticMarkup(<TabIcon tab={chatTab} chat={chat()} />);
    expect(html).toContain('aria-label="Claude chat"');
    expect(html).not.toContain("animate-spin");
  });

  test("keeps the logo while the agent works; the spinner never replaces it", () => {
    const html = renderToStaticMarkup(<TabIcon tab={chatTab} chat={chat({ running: true })} />);
    expect(html).toContain('aria-label="Claude is working"');
    expect(html).not.toContain("animate-spin");
  });

  test("leads with the person's face when the Recents row does", () => {
    const html = renderToStaticMarkup(<TabIcon tab={chatTab} chat={chat({ person })} />);
    expect(html).toContain('data-slot="avatar"');
    expect(html).toContain('aria-label="Assigned to Daria K"');
    expect(html).not.toContain("Claude");
  });

  test("shows no done or on-hold badge", () => {
    const html = renderToStaticMarkup(<TabIcon tab={chatTab} chat={chat()} />);
    expect(html).not.toContain("Done");
    expect(html).not.toContain("On hold");
    expect(html).not.toContain("emerald");
  });

  test("a chat's Files tab keeps its kind icon", () => {
    const html = renderToStaticMarkup(<TabIcon tab={filesTab} chat={chat({ running: true })} />);
    expect(html).toContain("lucide-file-text");
    expect(html).not.toContain("Claude");
  });
});

describe("TabStateMarker", () => {
  test("spins while the agent works; the logo already names it", () => {
    const html = renderToStaticMarkup(<TabStateMarker tab={chatTab} chat={chat({ running: true })} unread />);
    expect(html).toContain("animate-spin");
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain("bg-primary");
  });

  test("shows the unread dot when idle and unread", () => {
    const html = renderToStaticMarkup(<TabStateMarker tab={chatTab} chat={chat()} unread />);
    expect(html).toContain('aria-label="Unread"');
    expect(html).toContain("rounded-full");
  });

  test("is empty when read and idle", () => {
    const html = renderToStaticMarkup(<TabStateMarker tab={chatTab} chat={chat({ unread: true })} unread={false} />);
    expect(html).not.toContain("animate-spin");
    expect(html).not.toContain("rounded-full");
  });

  test("names the work itself where the leading mark does not: a face or a kind icon", () => {
    expect(
      renderToStaticMarkup(<TabStateMarker tab={chatTab} chat={chat({ person, running: true })} unread={false} />),
    ).toContain('aria-label="Working"');
    expect(
      renderToStaticMarkup(<TabStateMarker tab={filesTab} chat={chat({ running: true })} unread={false} />),
    ).toContain('aria-label="Working"');
  });
});
