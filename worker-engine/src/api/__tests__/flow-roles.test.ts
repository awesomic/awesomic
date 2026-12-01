import { describe, expect, mock, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { createFlowRolesHandlers } from "../routes/flow-roles.ts";

function makePool(queryResult: { rows: unknown[] }): PgPool {
  return {
    query: mock(async () => queryResult),
  } as unknown as PgPool;
}

async function parseResponse<T = unknown>(res: Response): Promise<T> {
  return res.json() as Promise<T>;
}

describe("v2 flow-roles read-only surface", () => {
  test("returns canonical v2 capabilities when DB is empty", async () => {
    const pool = makePool({ rows: [] });
    const { handleListRoles } = createFlowRolesHandlers(pool);

    const res = await handleListRoles(new Request("http://localhost/flows/roles"));

    expect(res.status).toBe(200);
    const body = await parseResponse<{ roles: Array<{ slug: string; allowed_tools: string[] }> }>(res);
    const slugs = body.roles.map((role) => role.slug);
    expect(slugs).toContain("researcher");
    expect(slugs).toContain("designer");
    expect(body.roles.find((role) => role.slug === "designer")?.allowed_tools).toContain("Read");
  });

  test("returns DB rows when present for admin compatibility", async () => {
    const pool = makePool({
      rows: [
        {
          slug: "legacy_role",
          display_name: "Legacy Role",
          model: "claude-sonnet-4-6",
          effort: "medium",
          allowed_tools: JSON.stringify(["Read"]),
          mcp_servers: {},
          updated_at: new Date().toISOString(),
        },
      ],
    });
    const { handleListRoles } = createFlowRolesHandlers(pool);

    const res = await handleListRoles(new Request("http://localhost/flows/roles"));

    expect(res.status).toBe(200);
    const body = await parseResponse<{ roles: Array<{ slug: string; allowed_tools: string[] }> }>(res);
    expect(body.roles).toHaveLength(1);
    expect(body.roles[0]?.slug).toBe("legacy_role");
    expect(body.roles[0]?.allowed_tools).toEqual(["Read"]);
  });

  test("gets a canonical capability by slug", async () => {
    const pool = makePool({ rows: [] });
    const { handleGetRole } = createFlowRolesHandlers(pool);

    const res = await handleGetRole(new Request("http://localhost/flows/roles/designer"), "designer");

    expect(res.status).toBe(200);
    const body = await parseResponse<{ slug: string; prompt_length: number }>(res);
    expect(body.slug).toBe("designer");
    expect(body.prompt_length).toBeGreaterThan(100);
  });

  test("returns canonical prompt text", async () => {
    const pool = makePool({ rows: [] });
    const { handleGetPrompt } = createFlowRolesHandlers(pool);

    const res = await handleGetPrompt(new Request("http://localhost/flows/prompts/researcher"), "researcher");

    expect(res.status).toBe(200);
    const body = await parseResponse<{ slug: string; text: string; is_customized: boolean }>(res);
    expect(body.slug).toBe("researcher");
    expect(body.text).toContain("Awesomic Researcher");
    expect(body.is_customized).toBe(false);
  });

  test("rejects role updates because v2 capabilities are file-managed", async () => {
    const pool = makePool({ rows: [] });
    const { handleUpdateRole } = createFlowRolesHandlers(pool);

    const res = await handleUpdateRole(
      new Request("http://localhost/flows/roles/designer", { method: "PUT" }),
      "designer",
    );

    expect(res.status).toBe(405);
    const body = await parseResponse<{ error: string }>(res);
    expect(body.error).toBe("FLOWS_READ_ONLY");
  });

  test("rejects role test-runs because v2 starts through /agent/message", async () => {
    const pool = makePool({ rows: [] });
    const { handleTestRole } = createFlowRolesHandlers(pool);

    const res = await handleTestRole(
      new Request("http://localhost/flows/roles/designer/test", { method: "POST" }),
      "designer",
    );

    expect(res.status).toBe(410);
    const body = await parseResponse<{ error: string }>(res);
    expect(body.error).toBe("ROLE_TEST_REMOVED");
  });

  test("meta exposes v2 providers and workspace tools", async () => {
    const pool = makePool({ rows: [] });
    const { handleGetMeta } = createFlowRolesHandlers(pool);

    const res = handleGetMeta(new Request("http://localhost/flows/meta"));

    expect(res.status).toBe(200);
    const body = await parseResponse<{
      providers: Array<{ id: string }>;
      models: Array<{ id: string; supports_effort: boolean }>;
      tools: Array<{ name: string }>;
    }>(res);
    expect(body.providers.map((provider) => provider.id)).toEqual(["claude", "codex", "opencode"]);
    expect(body.models.map((model) => model.id)).toEqual([
      "claude-fable-5-2",
      "claude-opus-4-8[1m]",
      "gpt-6.1-terra",
      "z-ai/glm-5.3",
      "moonshotai/kimi-k3",
    ]);
    expect(body.models.find((model) => model.id === "claude-fable-5-2")?.supports_effort).toBe(true);
    expect(body.models.find((model) => model.id === "z-ai/glm-5.3")?.supports_effort).toBe(true);
    expect(body.models.find((model) => model.id === "moonshotai/kimi-k3")?.supports_effort).toBe(false);
    expect(body.models.find((model) => model.id === "claude-opus-4-8[1m]")?.supports_effort).toBe(true);
    expect(body.tools.map((tool) => tool.name)).toContain("mcp__deploy__deploy_preview");
  });
});
