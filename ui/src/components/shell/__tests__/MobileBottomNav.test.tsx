import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { sectionForPath } from "@/components/nav/section-for-path";
import { navTarget, resolveActiveSection, visibleNavSections } from "@/components/nav/sections";
import { MobileBottomNav } from "@/components/shell/MobileBottomNav";
import { SidebarProvider } from "@/components/ui";

function render(path: string, ctx = { role: "user", chatV1: true }): string {
  const sections = visibleNavSections(ctx);
  const active = resolveActiveSection(sectionForPath(path), null, ctx);
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <SidebarProvider>
        <MobileBottomNav sections={sections} active={active} targetFor={(id) => navTarget(id, null)} />
      </SidebarProvider>
    </MemoryRouter>,
  );
}

function labels(html: string): string[] {
  return [...html.matchAll(/aria-label="([^"]+)"/g)].map((match) => match[1] as string);
}

test("with chat v1 the bar is Chats, My tasks, Explore, Projects, Menu", () => {
  expect(labels(render("/explore/apps/slack"))).toEqual([
    "Primary",
    "Chats",
    "My tasks",
    "Explore",
    "Projects",
    "Menu",
  ]);
  expect(render("/explore/apps/slack")).toMatch(/aria-current="page"[^>]*aria-label="Explore"/);
});

test("without chat v1 the bar loses Chats", () => {
  expect(labels(render("/board", { role: "user", chatV1: false }))).toEqual([
    "Primary",
    "My tasks",
    "Explore",
    "Projects",
    "Menu",
  ]);
});

test("an admin gets the same bar: Admin is a section of the Menu sheet", () => {
  expect(labels(render("/board", { role: "admin", chatV1: true }))).toEqual([
    "Primary",
    "Chats",
    "My tasks",
    "Explore",
    "Projects",
    "Menu",
  ]);
});

test("a chat and its task page keep their section's tab lit", () => {
  expect(render("/tasks/t1")).toMatch(/aria-current="page"[^>]*aria-label="My tasks"/);
  expect(render("/recents")).toMatch(/aria-current="page"[^>]*aria-label="My tasks"/);
  expect(render("/chats/c1")).toMatch(/aria-current="page"[^>]*aria-label="Chats"/);
  expect(render("/new")).toMatch(/aria-current="page"[^>]*aria-label="My tasks"/);
  expect(render("/projects")).toMatch(/aria-current="page"[^>]*aria-label="Projects"/);
});

test("Menu stays lit on every Settings and Admin page", () => {
  for (const path of ["/settings/account", "/settings/team", "/referrals"]) {
    expect(render(path)).toMatch(/aria-current="page"[^>]*aria-label="Menu"/);
  }
  expect(render("/admin/users", { role: "admin", chatV1: true })).toMatch(/aria-current="page"[^>]*aria-label="Menu"/);
});
