import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { ChatProjectCrumb } from "@/lib/chat-project-crumb";
import { ChatTaskBreadcrumb } from "../chat-task-breadcrumb";

function render(project: ChatProjectCrumb, narrowLead = false): string {
  return renderToString(
    <MemoryRouter>
      <ChatTaskBreadcrumb project={project} narrowLead={narrowLead}>
        <span>Logo concepts</span>
      </ChatTaskBreadcrumb>
    </MemoryRouter>,
  );
}

const separators = (html: string) => html.match(/data-slot="breadcrumb-separator"/g)?.length ?? 0;

describe("ChatTaskBreadcrumb", () => {
  test("a found project is a link to it", () => {
    const html = render({ kind: "project", id: "p1", name: "Brand refresh" });
    expect(html).toContain('href="/projects/p1"');
    expect(html).toContain("Brand refresh");
    expect(html).not.toContain("Loading…");
  });

  test("an unavailable project is muted text, not a link", () => {
    const html = render({ kind: "unavailable" });
    expect(html).toContain("Project unavailable");
    expect(html).not.toContain('href="/projects/');
    expect(html).not.toContain("Loading…");
  });

  test("a chat outside any project reads Projects › task, with no project item", () => {
    const html = render({ kind: "none" });
    expect(separators(html)).toBe(1);
    expect(html).not.toContain("Loading…");
    expect(html).not.toContain("Project unavailable");
    expect(html.indexOf("Projects")).toBeLessThan(html.indexOf("Logo concepts"));
  });

  test("the placeholder shows only while loading", () => {
    const html = render({ kind: "loading" });
    expect(html).toContain("Loading…");
    expect(separators(html)).toBe(2);
  });

  test("narrowLead hides Projects › Project in a narrow header and keeps the task name", () => {
    const html = render({ kind: "project", id: "p1", name: "Brand refresh" }, true);
    expect(html.match(/hidden @2xl\/chat-header:inline-flex/g)?.length).toBe(2);
    expect(html.match(/hidden @2xl\/chat-header:list-item/g)?.length).toBe(2);
    expect(html).toMatch(/<li[^>]*class="[^"]*min-w-0 shrink"[^>]*><span>Logo concepts/);
    expect(render({ kind: "project", id: "p1", name: "Brand refresh" })).not.toContain("@2xl/chat-header");
  });
});
