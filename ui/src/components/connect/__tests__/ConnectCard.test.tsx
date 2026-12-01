import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import type { AppEntry } from "@/api/apps";
import { ConnectCard } from "../ConnectCard";

const app: AppEntry = {
  toolkit: "notion",
  name: "Notion",
  description: "Search and update workspace pages.",
  logoUrl: "/apps/logos/notion",
  categories: ["Productivity"],
  trust: "verified",
  connectKind: "oauth",
  signInLabel: "Sign in with Notion",
  capabilities: [{ label: "Search pages" }, { label: "Create pages" }],
  spendsMoney: false,
};

describe("ConnectCard", () => {
  test("keeps personal app ownership clear before a scoped add", () => {
    const html = renderToString(
      <ConnectCard target={{ kind: "app", app }} onAdd={() => {}} projects={[{ id: "project-1", name: "Launch" }]} />,
    );
    expect(html).toContain("Only your own messages use your");
    expect(html).toContain("Notion");
    expect(html).toContain("Results can appear in chats others in the selected scope can open");
    expect(html).toContain("Search pages");
    expect(html).toContain(">Add<");
  });

  test("does not derive an added scope from the page URL", () => {
    const html = renderToString(
      <ConnectCard target={{ kind: "app", app }} onAdd={() => {}} addedScope={null} projects={[]} />,
    );
    expect(html).not.toContain("Added for");
    expect(html).toContain(">Add<");
  });

  test("keeps personal and team add actions available when projects fail to load", () => {
    const html = renderToString(
      <ConnectCard
        target={{ kind: "app", app }}
        onAdd={() => {}}
        projects={[]}
        allowTeam
        projectReason="Couldn't load your projects — try again"
        onRetryProjects={() => {}}
      />,
    );
    expect(html).toContain("load your projects");
    expect(html).toContain(">Retry<");
    expect(html).toContain(">Add<");
  });
});
