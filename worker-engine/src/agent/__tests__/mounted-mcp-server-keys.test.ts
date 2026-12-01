import { describe, expect, test } from "bun:test";
import { mountedMcpServerKeys } from "../mounted-mcp-server-keys.ts";

const servers = {
  somic_user: { type: "sdk", name: "somic_user", instance: {} },
  schedule: { type: "stdio", command: "bun", args: ["run", "mcp-schedule.ts"] },
  studio_tools: { type: "http", url: "https://studio.example.test/proxy/studio-tools/skills" },
  broken: null,
};

describe("mountedMcpServerKeys", () => {
  test("Claude runs in-process servers, so every entry is mounted", () => {
    expect(mountedMcpServerKeys("claude", servers)).toEqual(["somic_user", "schedule", "studio_tools", "broken"]);
  });

  test.each(["codex", "opencode", "cursor"] as const)("%s mounts only command and url entries", (provider) => {
    expect(mountedMcpServerKeys(provider, servers)).toEqual(["schedule", "studio_tools"]);
  });
});
