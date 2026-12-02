/**
 * A Studio with no provider key boots, and a chat turn on it is refused before
 * any provider instead of crashing. Checked for every native provider that reads
 * a Studio key (claude, codex, opencode). Awesomic Production keeps today's
 * sign-in sentence; a self-hosted Studio (instance-defaults `awesomicUrl` set)
 * points to Settings → Models (`refusal-copy.ts`, pinned by the edition's public-only
 * test under oss/public).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { providerAuthAvailable } from "@/agent/route-facts.ts";
import { loadConfig } from "@/shared/config.ts";
import { CAPABILITY_ROWS } from "../catalog.ts";
import { routeRefusalMessage } from "../refusal-copy.ts";
import { resolveRoute } from "../resolve-route.ts";

const KEYS = ["ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "REDIS_URL", "DATABASE_URL"] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("a Studio without provider keys", () => {
  test("boots: neither ANTHROPIC_API_KEY nor OPENROUTER_API_KEY is required", () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    process.env.REDIS_URL = "redis://localhost:6379";
    process.env.DATABASE_URL = "postgres://localhost/test";

    const config = loadConfig();
    expect(config.anthropicApiKey).toBeUndefined();
    expect(config.openrouterApiKey).toBeUndefined();
  });

  test.each([
    "claude",
    "codex",
    "opencode",
  ] as const)("refuses a %s turn before the provider, in prose that names no reason id", (provider) => {
    expect(providerAuthAvailable(provider, {})).toBe(false);
    const row = CAPABILITY_ROWS.find((candidate) => candidate.provider === provider && candidate.selectable)!;
    const result = resolveRoute({
      provider,
      model: row.id,
      effort: null,
      facts: {
        providerEnabled: true,
        authAvailable: providerAuthAvailable(provider, {}),
        runtime: "host",
        filesystemAuthority: true,
        availableTools: [
          "workspace_files",
          "browser_mcp",
          "studio_docs_mcp",
          "media_mcp",
          "quality_mcp",
          "schedule_mcp",
        ],
      },
    });

    expect(result).toMatchObject({ outcome: "refused", reason: "auth_unavailable" });
    expect(routeRefusalMessage("auth_unavailable")).not.toContain("auth_unavailable");
    expect(routeRefusalMessage("auth_unavailable").toLowerCase()).toContain("provider");
  });
});
