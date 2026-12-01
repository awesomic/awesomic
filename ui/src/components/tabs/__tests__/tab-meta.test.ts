import { describe, expect, test } from "bun:test";
import type { TabDescriptor } from "../../../stores/tabs-store";
import { tabTaskId, tabTitle } from "../tab-meta";

const tab = (over: Partial<TabDescriptor>): TabDescriptor => ({
  id: "t",
  kind: "chat",
  path: "/tasks/a",
  title: "",
  ...over,
});

describe("tab meta", () => {
  test("names the chat a tab belongs to, its panels and query included", () => {
    expect(tabTaskId("/tasks/abc")).toBe("abc");
    expect(tabTaskId("/agent-v2/abc?view=files")).toBe("abc");
    expect(tabTaskId("/inbox/abc")).toBe("abc");
    expect(tabTaskId("/tasks/abc/extra")).toBeNull();
    expect(tabTaskId("/projects/p/files")).toBeNull();
  });

  test("titles a chat from its task, falling back to the tab and the brief", () => {
    expect(tabTitle(tab({ title: "Old" }), { id: "a", title: "Fresh", brief: "b" })).toBe("Fresh");
    expect(tabTitle(tab({ title: "Old" }), { id: "a", title: null, brief: "b" })).toBe("Old");
    expect(tabTitle(tab({ title: "" }), { id: "a", title: null, brief: "Brief" })).toBe("Brief");
    expect(tabTitle(tab({ title: "" }), null)).toBe("a");
  });

  test("titles other tabs from their kind and address", () => {
    expect(tabTitle(tab({ kind: "link", path: "/link?url=https%3A%2F%2Fexample.com%2Fx" }), null)).toBe("example.com");
    expect(tabTitle(tab({ kind: "file", path: "/projects/p/files" }), null)).toBe("Files");
    expect(tabTitle(tab({ kind: "preview", path: "/tasks/a?view=preview&file=site%2Findex.html" }), null)).toBe(
      "index.html",
    );
  });

  test("shows a chat title's machine paths plainly, leaving the stored title alone", () => {
    const task = {
      id: "a",
      title: "Fix /vercel/sandbox/artifacts/projects/d10bc013-7e14-4838-8f0b-3302a7b80f23/src/app.ts",
      brief: "b",
    };
    expect(tabTitle(tab({ title: "" }), task)).toBe("Fix ./src/app.ts");
    expect(task.title).toBe("Fix /vercel/sandbox/artifacts/projects/d10bc013-7e14-4838-8f0b-3302a7b80f23/src/app.ts");
  });
});
