import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import type { McpServer } from "../../../api/mcp";

// No `mock.module` here on purpose. `mock.module`/`mock.restore` are process-global and
// `bun test` evaluates every test file before running any test, so a `@/components/ui`
// remap (or a restore) in this file silently swaps the Drawer stubs AddCustomAppSheet.test.tsx
// installs and makes that file fail at random. These three components only need the real
// `Badge`, so they render against the real module.
const { ConnectionHealthBadge } = await import("../ConnectionHealthBadge");
const { ToolActivityList } = await import("../ToolActivityList");
const { ToolPermissionMatrix } = await import("../ToolPermissionMatrix");
const { AgentToolCategoryBadge, AgentToolSourceBadges, agentToolCardLabel } = await import("../AgentToolSourceBadges");

const baseTool: McpServer = {
  id: "33333333-3333-4333-8333-333333333333",
  slug: "ordinal",
  displayName: "Ordinal",
  description: "Schedule social posts.",
  category: "Marketing",
  tags: ["social"],
  visibility: "public",
  sourceKind: "verified_remote",
  sourceUrl: "https://app.tryordinal.com/mcp",
  sourceRepo: null,
  ownerTeamId: null,
  createdBy: null,
  status: "active",
  latestVersionId: "44444444-4444-4444-8444-444444444444",
  versionLabel: "remote-preview",
  protocolVersion: "2025-06-18",
  transportKind: "streamable_http",
  endpointUrl: "https://app.tryordinal.com/mcp",
  settingsSchema: {},
  secretSchema: {},
  toolManifest: [
    { name: "create_post", label: "Create post", capabilityClass: "draft", defaultPolicy: "always_allow" },
    { name: "schedule_post", label: "Schedule post", capabilityClass: "schedule", defaultPolicy: "always_ask" },
    { name: "delete_post", label: "Delete post", capabilityClass: "delete", defaultPolicy: "always_deny" },
  ],
  contentDigest: "seed:ordinal",
  registryName: "ordinal",
  registryMetadata: {},
  riskLevel: "high",
  validationStatus: "passed",
  validationReport: {},
  totalInstalls: 2,
  activeInstalls: 1,
  totalCalls: 9,
  successfulCalls: 7,
  failedCalls: 2,
  lastSuccessfulCall: null,
  lastFailedCall: null,
  installationId: null,
  installationStatus: null,
  healthStatus: "unknown",
  installationSettings: {},
  lastCheckedAt: null,
  lastErrorCode: null,
  lastErrorMessage: null,
  installed: false,
  connected: false,
  createdAt: "2026-05-28T10:00:00Z",
  updatedAt: "2026-05-28T10:00:00Z",
};

function tool(overrides: Partial<McpServer>): McpServer {
  return { ...baseTool, ...overrides };
}

describe("ConnectionHealthBadge", () => {
  test("renders the healthy configured state as connected", () => {
    const html = renderToString(
      <ConnectionHealthBadge tool={tool({ installationStatus: "configured", healthStatus: "healthy" })} />,
    );
    expect(html).toContain("Connected");
    expect(html).toContain('data-variant="success"');
  });

  test("renders setup and disabled states distinctly", () => {
    const needsSetup = renderToString(
      <ConnectionHealthBadge tool={tool({ installationStatus: "needs_config", healthStatus: "failed" })} />,
    );
    const disabled = renderToString(
      <ConnectionHealthBadge tool={tool({ installationStatus: "disabled", status: "disabled" })} />,
    );

    expect(needsSetup).toContain("Needs setup");
    expect(needsSetup).toContain('data-variant="outline"');
    expect(disabled).toContain("Disabled");
    expect(disabled).toContain('data-variant="destructive"');
  });

  test("says a configured app can't connect instead of calling it connected", () => {
    const html = renderToString(
      <ConnectionHealthBadge
        tool={tool({
          installationStatus: "configured",
          healthStatus: "failed",
          lastErrorMessage: "The server rejected the API key.",
        })}
      />,
    );

    expect(html).toContain("Can&#x27;t connect");
    expect(html).not.toContain("Connected");
    expect(html).toContain('data-variant="destructive"');
    expect(html).toContain('title="The server rejected the API key."');
  });

  test("renders uninstalled approved tools as available", () => {
    const html = renderToString(<ConnectionHealthBadge tool={tool({ validationStatus: "passed" })} />);
    expect(html).toContain("Available");
  });
});

describe("ToolPermissionMatrix", () => {
  test("renders manifest labels, capability classes, and policy copy", () => {
    const html = renderToString(<ToolPermissionMatrix tools={baseTool.toolManifest} />);

    expect(html).toContain("Create post");
    expect(html).toContain("draft");
    expect(html).toContain("Allowed");
    expect(html).toContain("Schedule post");
    expect(html).toContain("Ask first");
    expect(html).toContain("Delete post");
    expect(html).toContain("Denied");
  });

  test("renders an empty state when the server reports no tools", () => {
    const html = renderToString(<ToolPermissionMatrix tools={[]} />);
    expect(html).toContain("No tools reported.");
  });

  test("shows real allow/deny policies with an unreviewed note for a team-private server", () => {
    const tools = baseTool.toolManifest.filter((item) => item.defaultPolicy !== "always_ask");
    const html = renderToString(<ToolPermissionMatrix tools={tools} teamPrivate />);

    expect(html).toContain("Allowed");
    expect(html).toContain("Denied");
    expect(html).not.toContain("Runs automatically");
    expect(html).toContain(
      "Studio hasn&#x27;t reviewed this server&#x27;s tools. Allowed tools run automatically; denied tools stay blocked.",
    );
  });
});

describe("ToolActivityList", () => {
  test("renders an honest empty state instead of unmeasured call counters", () => {
    const html = renderToString(<ToolActivityList />);

    expect(html).toContain("Studio doesn&#x27;t record per-call activity for Apps yet.");
    expect(html).not.toContain("Total calls");
    expect(html).not.toContain("Successful");
    expect(html).not.toContain("Failed");
  });
});

describe("AgentToolSourceBadges", () => {
  const creator = { id: "22222222-2222-4222-8222-222222222222", role: "user", teamRole: "member" };

  function cardBadges(server: McpServer): string {
    return renderToString(
      <>
        <AgentToolCategoryBadge tool={server} />
        <AgentToolSourceBadges tool={server} user={creator} />
      </>,
    );
  }

  test("custom app card shows one scope badge and no category or risk tag", () => {
    const html = cardBadges(
      tool({
        sourceKind: "team_private",
        category: "custom",
        riskLevel: "medium",
        createdBy: creator.id,
        scopeType: "user",
      }),
    );

    expect(html).toContain("Your app · Just me");
    expect(html).not.toContain(">custom<");
    expect(html).not.toContain("medium");
    expect(html.match(/data-slot="badge"/g)).toHaveLength(1);
  });

  test("card name reads the merged badge for a custom app and the category for a catalog app", () => {
    const custom = tool({
      sourceKind: "team_private",
      displayName: "QA Weather",
      category: "custom",
      createdBy: creator.id,
      scopeType: "user",
    });

    expect(agentToolCardLabel(custom, creator)).toBe("App QA Weather, Your app · Just me");
    expect(agentToolCardLabel(baseTool, creator)).toBe("App Ordinal, Marketing");
  });

  test("a system app reads Built-in, never Verified", () => {
    const html = cardBadges(tool({ sourceKind: "system", category: "Design" }));

    expect(html).toContain("Built-in");
    expect(html).toContain('data-variant="info"');
    expect(html).not.toContain("Verified");
  });

  test("catalog card still shows category and risk", () => {
    const html = cardBadges(baseTool);

    expect(html).toContain("Marketing");
    expect(html).toContain("External");
    expect(html).toContain("high");
    expect(html).not.toContain("Custom app");
  });
});
