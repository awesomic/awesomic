// Public-only test (open-source edition): with billing hidden the Usage page still reports own spend.
import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createTeamUsageHandlers } from "@/api/routes/team-usage.ts";
import type { PgPool } from "@/db/pool.ts";
import { createBillingComposition } from "../composition.ts";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";

const ctx = {
  userId: USER_ID,
  email: "olena@example.test",
  name: "Olena",
  userRole: "user",
  sessionToken: "token",
  teamId: TEAM_ID,
  teamName: "Bakery",
  teamRole: "member",
} as AuthContext;

const pool = {
  async query(sql: string) {
    if (sql.includes("FROM teams")) {
      return { rows: [{ id: TEAM_ID, name: "Bakery", max_usage_per_user_monthly_usd: null, unlimited_budget: true }] };
    }
    if (sql.includes("GROUP BY ur.model, ur.type")) {
      const row = { model: "claude-opus-4-8", type: "token", total_input_tokens: "100", total_output_tokens: "50" };
      return { rows: [{ ...row, total_cost_usd: "6.004", total_records: "2" }] };
    }
    if (sql.includes("GROUP BY DATE(ur.recorded_at), ur.model")) {
      return { rows: [{ date: "2026-06-10", model: "claude-opus-4-8", cost_usd: "6.004" }] };
    }
    if (sql.includes("WITH user_models")) {
      return { rows: [{ user_id: USER_ID, model: "claude-opus-4-8", recorded_at: "2026-06-10T00:00:00.000Z" }] };
    }
    if (sql.includes("JOIN users u ON ur.user_id = u.id")) {
      const user = { user_id: USER_ID, email: "olena@example.test", name: "Olena", total_records: "2", run_count: "1" };
      const costs = { token_cost_usd: "6.004", image_gen_cost_usd: "0", video_gen_cost_usd: "0", other_cost_usd: "0" };
      const tokens = { total_input_tokens: "100", total_output_tokens: "50", total_cost_usd: "6.004" };
      return { rows: [{ ...user, ...tokens, ...costs }] };
    }
    if (sql.includes("COALESCE(SUM(ur.input_tokens), 0) AS total_input_tokens")) {
      const summary = { total_input_tokens: "100", total_output_tokens: "50", total_cost_usd: "6.004" };
      const costs = { token_cost_usd: "6.004", image_gen_cost_usd: "0", video_gen_cost_usd: "0", other_cost_usd: "0" };
      return {
        rows: [
          { ...summary, ...costs, total_records: "2", image_gen_count: "0", video_gen_count: "0", run_count: "1" },
        ],
      };
    }
    return { rows: [] };
  },
} as unknown as PgPool;

describe("Usage page in the open-source edition", () => {
  test("own spend is reported at raw cost with no billing service", async () => {
    const { billingService } = createBillingComposition(pool, { billingEnabled: true }, null);
    const handlers = createTeamUsageHandlers(pool, billingService);
    const res = await handlers.handleGetUsage(
      new Request("http://local/teams/usage?from=2026-06-01&to=2026-06-30"),
      ctx,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      me: { spend_usd: number; top_model: string | null };
      budget: Record<string, unknown>;
      by_model: Array<{ model: string; spend_usd: number }>;
    };
    expect(body.me.spend_usd).toBe(6.004);
    expect(body.budget).toMatchObject({ used_usd: 6.004, limit_usd: 0, block_reason: null });
    expect(body.me.top_model).toBe("claude-opus-4-8");
    expect(body.by_model[0]).toMatchObject({ model: "claude-opus-4-8", spend_usd: 6.004 });
  });
});
