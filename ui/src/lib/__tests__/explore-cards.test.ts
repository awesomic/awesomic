import { afterEach, describe, expect, test } from "bun:test";
import type { ExploreCard } from "@/api/explore";
import type { McpServer } from "@/api/mcp";
import { useComposerAttachmentStore } from "@/stores/composer-attachment-store";
import { exploreCardAttachment, mcpAppAttachment, mcpAppReady, queueExploreCard } from "../explore-cards";

const card = (type: ExploreCard["type"]): ExploreCard => ({
  type,
  ref: "item-1",
  title: "Calendar helper",
  subtitle: "Plans a week",
  preview: { kind: "logo", url: "/logo", poster: null },
  author: null,
  authorPrivate: false,
  models: [],
  href: "/explore/apps/calendar",
});

afterEach(() => useComposerAttachmentStore.setState({ pending: [], explore: [] }));

describe("Explore composer cards", () => {
  test("maps catalog types onto the typed composer kinds", () => {
    expect(exploreCardAttachment(card("made"))?.kind).toBe("project");
    expect(exploreCardAttachment(card("skill"))?.kind).toBe("skill");
    expect(exploreCardAttachment(card("prompt"))?.kind).toBe("prompt");
    expect(exploreCardAttachment(card("app"))?.kind).toBe("app");
    expect(exploreCardAttachment(card("agent"))).toBeNull();
  });

  test("marks Featured apps unconnected unless the caller has resolved them as ready", () => {
    expect(exploreCardAttachment(card("app"))?.meta.connected).toBe(false);
    expect(exploreCardAttachment(card("app"), { connected: true })?.meta.connected).toBe(true);
    expect(exploreCardAttachment(card("skill"))?.meta.connected).toBeUndefined();
  });

  test("uses the composer store queue exactly once for an attachable card", () => {
    expect(queueExploreCard(card("app"))).toBe(true);
    const explore = useComposerAttachmentStore.getState().explore;
    expect(explore).toHaveLength(1);
    expect(explore[0]).toMatchObject({ kind: "app", ref: "item-1", title: "Calendar helper" });
  });

  test("a team app's chip carries its installation, and only a connected install gets one", () => {
    const server = {
      id: "server-1",
      slug: "team-search",
      displayName: "Browser",
      installed: true,
      connected: true,
      installationId: "inst-1",
    };
    expect(mcpAppAttachment(server as McpServer)).toMatchObject({
      // Keyed by slug, so the same app from any surface is one chip.
      ref: "mcp:team-search",
      meta: { appKind: "mcp", installationId: "inst-1", connected: true },
    });
    expect(mcpAppAttachment({ ...server, connected: false } as McpServer)).toBeNull();
    expect(mcpAppAttachment({ ...server, installationId: null } as McpServer)).toBeNull();
  });

  test("an Awesomic system app is ready in every chat though no team ever adds it", () => {
    const browser = {
      id: "server-browser",
      slug: "browser",
      displayName: "Browser",
      sourceKind: "system",
      installed: false,
      connected: false,
      installationId: null,
    } as McpServer;
    expect(mcpAppReady(browser)).toBe(true);
    expect(mcpAppAttachment(browser)).toMatchObject({
      ref: "mcp:browser",
      meta: { appKind: "mcp", connected: true, installationId: null },
    });
    // Anything else is ready only once added and connected.
    expect(mcpAppReady({ ...browser, sourceKind: "verified_remote" })).toBe(false);
  });

  test("a team MCP app named like a partner app is its own chip, never the partner's", () => {
    useComposerAttachmentStore.getState().queue({
      kind: "app",
      ref: "slack",
      title: "Slack",
      preview: { kind: "logo", url: "/apps/logos/slack", poster: null },
      meta: { connected: true, appKind: "composio" },
    });
    const teamSlack = {
      id: "server-slack",
      slug: "slack",
      displayName: "Slack",
      sourceKind: "team_private",
      installed: true,
      connected: true,
      installationId: "inst-slack",
    } as McpServer;
    const chip = mcpAppAttachment(teamSlack);
    expect(chip && useComposerAttachmentStore.getState().queue(chip)).not.toBe("duplicate");
    expect(useComposerAttachmentStore.getState().explore.map((entry) => entry.ref)).toEqual(["slack", "mcp:slack"]);
  });

  test("an app that signs in with OAuth gets a chip only once this person has signed in", () => {
    const server = {
      id: "server-1",
      slug: "acme-wiki",
      displayName: "Acme Wiki",
      sourceKind: "team_private",
      installed: true,
      connected: true,
      installationId: "i",
    };
    const oauth = (state: "needs_sign_in" | "signed_in" | "unavailable") => ({
      userOauth: { issuerHost: "account.acme.example", resourceHost: "api.acme.example", state },
    });
    expect(mcpAppAttachment({ ...server, ...oauth("signed_in") } as McpServer)).toMatchObject({
      meta: { installationId: "i" },
    });
    expect(mcpAppAttachment({ ...server, ...oauth("needs_sign_in") } as McpServer)).toBeNull();
    expect(mcpAppReady({ ...server, ...oauth("needs_sign_in") } as McpServer)).toBe(false);
    // A sign-in does not mount an installation the runtime skips (disabled, needs_config).
    expect(mcpAppReady({ ...server, connected: false, ...oauth("signed_in") } as McpServer)).toBe(false);
    expect(mcpAppAttachment({ ...server, ...oauth("unavailable") } as McpServer)).toBeNull();
  });
});
