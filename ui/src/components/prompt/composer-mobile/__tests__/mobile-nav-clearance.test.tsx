import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { sectionForPath } from "@/components/nav/section-for-path";
import { navTarget, resolveActiveSection, visibleNavSections } from "@/components/nav/sections";
import {
  MOBILE_NAV_COMPOSER_DOCKED_CLASS,
  MOBILE_NAV_COMPOSER_RESERVE_CLASS,
  MOBILE_NAV_DOCKED_CLASS,
  MOBILE_NAV_RESERVE_CLASS,
  PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS,
  PHONE_COVER_LANDSCAPE_FLOW_GUTTER_CLASS,
} from "@/components/prompt/composer-mobile/use-mobile-composer-dock";
import { MobileBottomNav } from "@/components/shell/MobileBottomNav";
import { SidebarProvider } from "@/components/ui";

function renderNav(path: string): string {
  const ctx = { role: "user", chatV1: true };
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <SidebarProvider>
        <MobileBottomNav
          sections={visibleNavSections(ctx)}
          active={resolveActiveSection(sectionForPath(path), null, ctx)}
          targetFor={(id) => navTarget(id, null)}
        />
      </SidebarProvider>
    </MemoryRouter>,
  );
}

function rem(source: string, pattern: RegExp): number {
  const match = source.match(pattern);
  if (!match?.[1]) throw new Error(`no rem value for ${pattern}`);
  return Number(match[1]);
}

test("marks My tasks current on /recents", () => {
  const html = renderNav("/recents");
  const labels = [...html.matchAll(/aria-label="([^"]+)"/g)].map((m) => m[1]);
  expect(labels).toEqual(["Primary", "Chats", "My tasks", "Explore", "Projects", "Menu"]);
  expect(html).toMatch(/aria-current="page"[^>]*aria-label="My tasks"/);
});

test("Explore owns its feed pages", () => {
  for (const path of ["/explore", "/explore/apps/slack"]) {
    expect(renderNav(path)).toMatch(/aria-current="page"[^>]*aria-label="Explore"/);
  }
});

test("docked composers clear the floating tab bar instead of sliding under it", () => {
  const html = renderNav("/board");
  const navBottom = rem(html, /bottom-\[calc\(var\(--app-inset-bottom\)\+([\d.]+)rem\)\]/);
  const navHeightRem = rem(html, /\bh-(\d+)\b/) / 4;
  const navTop = navBottom + navHeightRem;
  const docked = rem(MOBILE_NAV_DOCKED_CLASS, /\+([\d.]+)rem/);
  const reserve = rem(MOBILE_NAV_RESERVE_CLASS, /pb-\[([\d.]+)rem\]/);
  const composerDocked = rem(MOBILE_NAV_COMPOSER_DOCKED_CLASS, /\+([\d.]+)rem/);
  expect(docked).toBeGreaterThanOrEqual(navTop);
  expect(reserve).toBeGreaterThanOrEqual(navTop);
  expect(composerDocked).toBeGreaterThan(navTop);
});

test("the docked new-chat composer keeps the same gap above the tab bar as the Recents composer", () => {
  const recents = readFileSync(new URL("../../../../pages/RecentsPage.tsx", import.meta.url), "utf8");
  const recentsDocked = rem(recents, /bottom-\[calc\(var\(--app-inset-bottom\)\+([\d.]+)rem\)\]/);
  expect(rem(MOBILE_NAV_COMPOSER_DOCKED_CLASS, /\+([\d.]+)rem/)).toBe(recentsDocked);
});

test("Scheduled runs docks its phone composer exactly like Recents", () => {
  const read = (page: string) => readFileSync(new URL(`../../../../pages/${page}`, import.meta.url), "utf8");
  const recents = read("RecentsPage.tsx");
  const scheduled = read("ScheduledRunsPage.tsx");
  for (const literal of [
    "phone:left-[calc(var(--app-inset-left)+0.75rem)] phone:right-[calc(var(--app-inset-right)+0.75rem)]",
    "PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS",
    "phone:[&:not([data-keyboard-open])]:bottom-[calc(var(--app-inset-bottom)+5rem)]",
    'composerClassName: "phone:shadow-lg"',
  ]) {
    expect(recents).toContain(literal);
    expect(scheduled).toContain(literal);
  }
});

test("the in-chat composer keeps the same gap above the tab bar as the Recents composer", () => {
  const recents = readFileSync(new URL("../../../../pages/RecentsPage.tsx", import.meta.url), "utf8");
  const recentsDocked = rem(recents, /bottom-\[calc\(var\(--app-inset-bottom\)\+([\d.]+)rem\)\]/);
  const chatReserve = rem(MOBILE_NAV_COMPOSER_RESERVE_CLASS, /^pb-([\d.]+)$/) / 4;
  expect(chatReserve).toBe(recentsDocked);
});

test("the large phone plus and microphone stay scoped to Recents and the in-chat composer", () => {
  const css = readFileSync(new URL("../../../../index.css", import.meta.url), "utf8");
  const iconRules = [...css.matchAll(/^\s*([^{}\n]*\[data-composer-icon-action\][^{}\n]*)[,{]\s*$/gm)].map((m) =>
    m[1]?.trim(),
  );
  expect(iconRules.length).toBeGreaterThan(0);
  for (const selector of iconRules) {
    expect(selector?.startsWith(".recents-mobile-gutters ") || selector?.startsWith("[data-chat-composer] ")).toBe(
      true,
    );
  }
  // Sizes come from tokens on the components, never from zooming a subtree.
  expect(css).not.toMatch(/^\s*(zoom|scale):/m);
});

test("the Duo's cover screen held sideways insets the tab bar and every composer to one gutter", () => {
  const dockGutter = rem(
    PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS,
    /left-\[calc\(var\(--app-inset-left\)\+([\d.]+)rem\)\]/,
  );
  expect(rem(PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS, /right-\[calc\(var\(--app-inset-right\)\+([\d.]+)rem\)\]/)).toBe(
    dockGutter,
  );
  expect(rem(PHONE_COVER_LANDSCAPE_FLOW_GUTTER_CLASS, /:px-(\d+)$/) / 4).toBe(dockGutter);
  expect(renderNav("/board")).toContain(PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS);
  for (const [file, gutter] of [
    ["../../../project/floating-new-chat-composer.tsx", "PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS"],
    ["../../../../pages/RecentsPage.tsx", "PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS"],
    ["../ChatComposerFooter.tsx", "PHONE_COVER_LANDSCAPE_FLOW_GUTTER_CLASS"],
    ["../../../thread/ThreadView.tsx", "PHONE_COVER_LANDSCAPE_FLOW_GUTTER_CLASS"],
  ] as const) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    expect(source).toContain(gutter);
    expect(source).not.toContain("phone-cover-landscape:left-[");
    expect(source).not.toContain("phone-cover-landscape:px-");
  }
});
