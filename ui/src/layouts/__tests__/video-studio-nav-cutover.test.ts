import { expect, test } from "bun:test";

const navSources = [
  "../AuthenticatedStudioShell.tsx",
  "../../components/project/personal-sidebar-view.tsx",
  "../../components/project/PersonalMiraSidebar.tsx",
  "../../components/project/use-personal-sidebar-controller.ts",
] as const;

test("sidebar and command palette render without the legacy Video Studio entry", async () => {
  const sources = await Promise.all(navSources.map((path) => Bun.file(new URL(path, import.meta.url)).text()));
  expect(sources.join("\n")).not.toContain("Video Studio");
  expect(sources.join("\n")).not.toContain("videoStudioActive");
  expect(sources.join("\n")).not.toContain("onOpenVideoStudio");
});

test("nav sources contain no links to the legacy Video Studio route", async () => {
  const sources = await Promise.all(navSources.map((path) => Bun.file(new URL(path, import.meta.url)).text()));
  expect(sources.join("\n")).not.toContain("/video-studio");
});
