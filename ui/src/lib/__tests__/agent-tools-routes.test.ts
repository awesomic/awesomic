import { describe, expect, test } from "bun:test";
import { isSupportedAgentToolOAuthSlug, requiresAgentToolOAuthConnector } from "../agent-tool-setup";
import {
  buildAgentToolConnectDraftPath,
  buildAgentToolConnectPrompt,
  buildAgentToolDoctorDraftPath,
  buildAgentToolDoctorPrompt,
  buildAgentToolPath,
  buildAgentToolsPath,
  getAgentToolInstallationGuide,
  readAgentToolsAppsPath,
} from "../agent-tools-routes";

describe("agent tools routes", () => {
  test("reads back the Apps list address it builds, with or without a project", () => {
    expect(readAgentToolsAppsPath(buildAgentToolsPath({ projectId: "p1", from: "/tasks/t1" }))).toEqual({
      projectId: "p1",
    });
    expect(readAgentToolsAppsPath(buildAgentToolsPath())).toEqual({ projectId: null });
    expect(readAgentToolsAppsPath("/explore?type=apps&project=p1#top")).toEqual({ projectId: "p1" });
    expect(readAgentToolsAppsPath("/explore?type=skills&project=p1")).toBeNull();
    expect(readAgentToolsAppsPath("/explore/apps/slack?project=p1")).toBeNull();
  });

  test("keeps the canonical apps surface under Explore", () => {
    expect(buildAgentToolsPath()).toBe("/explore?type=apps");
    expect(buildAgentToolPath("ordinal")).toBe("/explore/apps/ordinal");
  });

  test("preserves scoped project and task context in query params", () => {
    expect(
      buildAgentToolPath("github-prs", {
        projectId: "66666666-6666-4666-8666-666666666666",
        taskId: "77777777-7777-4777-8777-777777777777",
      }),
    ).toBe(
      "/explore/apps/github-prs?project=66666666-6666-4666-8666-666666666666&task=77777777-7777-4777-8777-777777777777",
    );
  });

  test("carries the contextual back source through the apps surface", () => {
    expect(buildAgentToolsPath({ from: "/tasks/abc" })).toBe("/explore?from=%2Ftasks%2Fabc&type=apps");
    expect(buildAgentToolPath("github-prs", { from: "/tasks/abc" })).toBe(
      "/explore/apps/github-prs?from=%2Ftasks%2Fabc",
    );
  });

  test("builds a safe chat prompt for connecting a tool", () => {
    const prompt = buildAgentToolConnectPrompt({
      displayName: "Ordinal",
      slug: "ordinal",
      endpointUrl: "https://app.tryordinal.com/mcp",
      transportKind: "streamable_http",
      installationStatus: "needs_config",
      secretSchema: { oauth: { required: true } },
      registryMetadata: {
        installationGuide: {
          summary: "Ordinal requires an OAuth connection.",
          prerequisites: ["Ordinal workspace access"],
          steps: [{ title: "Authorize Ordinal", body: "Create or approve the OAuth connection in Ordinal." }],
        },
      },
    });

    expect(prompt).toContain('Connect the App "Ordinal"');
    expect(prompt).toContain("App slug: ordinal");
    expect(prompt).toContain("Required setup: oauth");
    expect(prompt).toContain("Installation instructions:");
    expect(prompt).toContain("1. Authorize Ordinal: Create or approve the OAuth connection in Ordinal.");
    expect(prompt).toContain("Do not ask the user to guess authentication methods");
    expect(prompt).not.toContain("[object Object]");
  });

  test("prefills the generic new-chat setup flow when no project is scoped", () => {
    expect(
      buildAgentToolConnectDraftPath({
        displayName: "Ordinal",
        slug: "ordinal",
        endpointUrl: "https://app.tryordinal.com/mcp",
        transportKind: "streamable_http",
        installationStatus: "needs_config",
        secretSchema: { oauth: { required: true } },
      }),
    ).toStartWith("/recents?prompt=Connect+the+App+%22Ordinal%22");
  });

  test("builds an App Doctor prompt for connected app investigation", () => {
    const prompt = buildAgentToolDoctorPrompt({
      displayName: "Ordinal",
      slug: "ordinal",
      endpointUrl: "https://app.tryordinal.com/mcp",
      transportKind: "streamable_http",
      installationStatus: "configured",
      healthStatus: "degraded",
      lastErrorMessage: "Last probe timed out",
    });

    expect(prompt).toContain('Run App Doctor for the connected App "Ordinal"');
    expect(prompt).toContain("App slug: ordinal");
    expect(prompt).toContain("Health status: degraded");
    expect(prompt).toContain("Last error: Last probe timed out");
    expect(prompt).toContain("Do not publish, schedule, delete, or mutate external data");
    expect(prompt).not.toContain("[object Object]");
  });

  test("prefills the generic App Doctor flow when no project is scoped", () => {
    expect(
      buildAgentToolDoctorDraftPath({
        displayName: "Ordinal",
        slug: "ordinal",
        installationStatus: "configured",
      }),
    ).toStartWith("/recents?prompt=Run+App+Doctor+for+the+connected+App+%22Ordinal%22");
  });

  test("extracts installation guidance from tool registry metadata", () => {
    expect(
      getAgentToolInstallationGuide({
        registryMetadata: {
          installationGuide: {
            summary: "Connect the OAuth app before enabling the tool.",
            prerequisites: ["Admin access"],
            steps: [{ title: "Create app", body: "Create the OAuth app in the vendor dashboard." }],
            docsUrl: "https://example.com/docs",
          },
        },
      }),
    ).toEqual({
      summary: "Connect the OAuth app before enabling the tool.",
      prerequisites: ["Admin access"],
      steps: [{ title: "Create app", body: "Create the OAuth app in the vendor dashboard." }],
      docsUrl: "https://example.com/docs",
    });
  });

  test("detects generic OAuth setup that needs a real connector", () => {
    expect(requiresAgentToolOAuthConnector({ oauth: { required: true } })).toBe(true);
    expect(requiresAgentToolOAuthConnector({ token: { type: "oauth" } })).toBe(true);
    expect(requiresAgentToolOAuthConnector({ SLACK_MCP_ACCESS_TOKEN: { type: "oauth_access_token" } })).toBe(false);
    expect(requiresAgentToolOAuthConnector({ API_KEY: { required: true } })).toBe(false);
  });

  test("recognizes installed OAuth Agent Tool providers", () => {
    expect(isSupportedAgentToolOAuthSlug("slack")).toBe(true);
    expect(isSupportedAgentToolOAuthSlug("ordinal")).toBe(true);
    expect(isSupportedAgentToolOAuthSlug("figma")).toBe(true);
    expect(isSupportedAgentToolOAuthSlug("custom-oauth")).toBe(false);
  });

  test("rejects malformed installation guidance instead of half-rendering it", () => {
    expect(
      getAgentToolInstallationGuide({
        registryMetadata: {
          installationGuide: {
            summary: "Missing nested body fields.",
            prerequisites: ["Admin access"],
            steps: [{ title: "Create app" }],
          },
        },
      }),
    ).toBeNull();
  });
});
