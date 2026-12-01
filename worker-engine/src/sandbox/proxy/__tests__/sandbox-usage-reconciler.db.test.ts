import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import { AGENT_MESSAGE_PAYER_TEAM_FIELD } from "@/agent/message-execution-context.ts";
import type { PgPool } from "@/db/pool.ts";
import { sweepRuntimeLlmUsage } from "@/runtime/runtime-usage-reconciler.ts";
import { sweepSandboxLlmUsage } from "../sandbox-usage-reconciler.ts";

// Explicit DB only: never fall back to another workspace's port.
const databaseUrl = process.env.DATABASE_URL;
if (process.env.REQUIRE_DB === "1" && !databaseUrl) throw new Error("DATABASE_URL is required");
const DB_REACHABLE = databaseUrl ? await isDbReachable() : false;

const owner = "10000000-0000-4000-8000-000000000001";
const member = "10000000-0000-4000-8000-000000000002";
const team = "10000000-0000-4000-8000-000000000003";
const task = "10000000-0000-4000-8000-000000000004";
const session = "10000000-0000-4000-8000-000000000005";
const ownerTurn = "10000000-0000-4000-8000-000000000006";
const memberTurn = "10000000-0000-4000-8000-000000000007";
const server = "10000000-0000-4000-8000-000000000008";
const project = "10000000-0000-4000-8000-000000000009";
const projectTeam = "10000000-0000-4000-8000-00000000000a";

describe.skipIf(!DB_REACHABLE)("shared-task broker spending belongs to the person who sent the turn", () => {
  const client = new pg.Client({ connectionString: databaseUrl });
  const pool = { connect: async () => ({ query: client.query.bind(client), release() {} }) } as unknown as PgPool;

  beforeAll(async () => {
    await client.connect();
    // Session-local tables: no migrations, public fixture writes, or shared cleanup.
    await client.query(`
      CREATE TEMP TABLE users (id uuid PRIMARY KEY, team_id uuid, role text NOT NULL DEFAULT 'user');
      CREATE TEMP TABLE tasks (
        id uuid PRIMARY KEY, created_by uuid, team_id uuid, project_id uuid, marketplace_task_id bigint
      );
      CREATE TEMP TABLE projects (id uuid PRIMARY KEY, team_id uuid);
      CREATE TEMP TABLE teams (id uuid PRIMARY KEY);
      CREATE TEMP TABLE memberships (team_id uuid, user_id uuid, created_at timestamptz NOT NULL DEFAULT NOW());
      CREATE TEMP TABLE agent_sessions (id uuid PRIMARY KEY, task_id uuid);
      CREATE TEMP TABLE agent_messages (id uuid PRIMARY KEY, session_id uuid, role text, message_type text, content jsonb);
      CREATE TEMP TABLE usage_records (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), session_id uuid, user_id uuid, team_id uuid,
        type text, model text, input_tokens bigint, output_tokens bigint,
        cache_creation_input_tokens bigint, cache_read_input_tokens bigint,
        cost_usd numeric, cost_usd_source text, raw_usage_json jsonb, runtime_server_id uuid,
        funding_source text DEFAULT 'platform',
        studio_billable_cost_usd numeric GENERATED ALWAYS AS
          (CASE WHEN funding_source = 'personal_subscription' THEN 0 ELSE cost_usd END) STORED,
        recorded_at timestamptz DEFAULT NOW()
      );
      CREATE TEMP TABLE sandbox_llm_usage (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), session_id uuid, turn_scope text,
        provider text DEFAULT 'openai', model text DEFAULT 'test-model', input_tokens bigint DEFAULT 10,
        output_tokens bigint DEFAULT 10, cache_creation_input_tokens bigint DEFAULT 0,
        cache_read_input_tokens bigint DEFAULT 0, cost_usd numeric, provider_cost_usd numeric,
        recorded_at timestamptz DEFAULT NOW() - interval '20 minutes',
        reconciled_at timestamptz, billed_usage_record_id uuid
      );
      CREATE TEMP TABLE runtime_tokens (
        id uuid PRIMARY KEY, turn_id uuid, created_at timestamptz DEFAULT NOW() - interval '30 minutes',
        expires_at timestamptz DEFAULT NOW() - interval '20 minutes', revoked_at timestamptz
      );
      CREATE TEMP TABLE runtime_llm_usage (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), token_id uuid, server_id uuid, session_id uuid,
        cost_usd numeric, provider_cost_usd numeric, recorded_at timestamptz DEFAULT NOW() - interval '20 minutes',
        reconciled_at timestamptz, billed_usage_record_id uuid
      );
    `);
  });
  afterAll(async () => {
    await client.end();
  });
  beforeEach(async () => {
    await client.query(`TRUNCATE pg_temp.users, pg_temp.tasks, pg_temp.projects, pg_temp.teams, pg_temp.memberships,
      pg_temp.agent_sessions, pg_temp.agent_messages,
      pg_temp.usage_records, pg_temp.sandbox_llm_usage, pg_temp.runtime_tokens, pg_temp.runtime_llm_usage`);
    await client.query("INSERT INTO users (id) VALUES ($1), ($2)", [owner, member]);
    await client.query("INSERT INTO tasks VALUES ($1, $2, $3)", [task, owner, team]);
    await client.query("INSERT INTO agent_sessions VALUES ($1, $2)", [session, task]);
    await client.query(
      `INSERT INTO agent_messages VALUES
      ($1, $3, 'user', 'message', $4::jsonb), ($2, $3, 'user', 'message', $5::jsonb)`,
      [
        ownerTurn,
        memberTurn,
        session,
        JSON.stringify({ author: { id: owner } }),
        JSON.stringify({ author: { id: member } }),
      ],
    );
  });

  for (const lane of ["sandbox", "runtime"] as const) {
    const sweep = () => (lane === "sandbox" ? sweepSandboxLlmUsage({ pool }) : sweepRuntimeLlmUsage({ pool }));
    const runtimeId = lane === "runtime" ? server : null;
    const observation = async (turn: string | null, cost: number) => {
      if (lane === "sandbox") {
        await client.query("INSERT INTO sandbox_llm_usage (session_id, turn_scope, cost_usd) VALUES ($1, $2, $3)", [
          session,
          turn,
          cost,
        ]);
      } else {
        const token = crypto.randomUUID();
        await client.query("INSERT INTO runtime_tokens (id, turn_id) VALUES ($1, $2)", [token, turn]);
        await client.query(
          "INSERT INTO runtime_llm_usage (token_id, server_id, session_id, cost_usd) VALUES ($1,$2,$3,$4)",
          [token, server, session, cost],
        );
      }
    };
    const parserCharge = async (turn: string, actor: string, cost: number, type = "token", funding = "platform") => {
      await client.query(
        `INSERT INTO usage_records
        (session_id, user_id, team_id, type, model, cost_usd, raw_usage_json, runtime_server_id, funding_source, recorded_at)
        VALUES ($1,$2,$3,$4,'parser',$5,$6::jsonb,$7,$8,NOW() - interval '20 minutes')`,
        [session, actor, team, type, cost, JSON.stringify({ message_id: turn }), runtimeId, funding],
      );
    };
    const debits = async () =>
      (
        await client.query(
          "SELECT user_id, cost_usd::text, raw_usage_json FROM usage_records WHERE model <> 'parser' ORDER BY cost_usd",
        )
      ).rows;

    // run_agent children bill under their parent's turn: a child's usage row carries the turn's
    // message_id (cursor-fusion-worker -> recordTokenUsageAttempt), and its broker calls ride the
    // parent's turn-scoped token. So a stopped child that reported nothing is still billed here,
    // and a child that did report is never billed twice.
    test(`${lane}: a stopped run_agent child's unreported broker spend is billed under its turn`, async () => {
      // Root on the platform thin lane reports zero; the stopped Codex child reported nothing.
      await parserCharge(ownerTurn, owner, 0);
      await observation(ownerTurn, 0.036);
      expect((await sweep()).billedUsd).toBe(0.036);
      expect(await debits()).toEqual([
        { user_id: owner, cost_usd: "0.036", raw_usage_json: expect.objectContaining({ message_id: ownerTurn }) },
      ]);
    });

    test(`${lane}: a run_agent child's own usage row offsets its broker spend`, async () => {
      await observation(ownerTurn, 0.4);
      await client.query(
        `INSERT INTO usage_records
        (session_id, user_id, team_id, type, model, cost_usd, raw_usage_json, runtime_server_id, recorded_at)
        VALUES ($1,$2,$3,'token','parser',0.4,$4::jsonb,$5,NOW() - interval '20 minutes')`,
        [
          session,
          owner,
          team,
          JSON.stringify({ message_id: ownerTurn, occurrence_key: `run_agent:${ownerTurn}:child-1` }),
          runtimeId,
        ],
      );
      expect((await sweep()).billedUsd).toBe(0);
    });

    test(`${lane}: in a talent's chat in a client project, a client member's spend lands on the client's team`, async () => {
      // The chat is filed under the talent's team (`team`); its project belongs to the client's team.
      await client.query("UPDATE tasks SET project_id = $1 WHERE id = $2", [project, task]);
      await client.query("INSERT INTO projects VALUES ($1, $2)", [project, projectTeam]);
      await client.query("INSERT INTO memberships VALUES ($1, $2), ($3, $4)", [team, owner, projectTeam, member]);
      await observation(ownerTurn, 2);
      await observation(memberTurn, 3);
      expect((await sweep()).billedUsd).toBe(5);
      const teams = await client.query<{ user_id: string; team_id: string }>(
        "SELECT user_id, team_id FROM usage_records WHERE model <> 'parser' ORDER BY cost_usd",
      );
      expect(teams.rows).toEqual([
        { user_id: owner, team_id: team },
        { user_id: member, team_id: projectTeam },
      ]);
    });

    test(`${lane}: a client member's spend stays on the team that admitted the turn after they leave it`, async () => {
      // The talent's chat (`team`) in the client's project (`projectTeam`). The member's turn was
      // admitted against the client's team, which admission recorded on the turn's message; the
      // member then left that team, so the live rule alone would now bill the talent's team.
      await client.query("UPDATE tasks SET project_id = $1 WHERE id = $2", [project, task]);
      await client.query("INSERT INTO projects VALUES ($1, $2)", [project, projectTeam]);
      await client.query("INSERT INTO teams VALUES ($1), ($2)", [team, projectTeam]);
      await client.query("INSERT INTO memberships VALUES ($1, $2)", [team, owner]);
      await client.query("UPDATE agent_messages SET content = content || $2::jsonb WHERE id = $1", [
        memberTurn,
        JSON.stringify({ executionContext: { provider: "claude", [AGENT_MESSAGE_PAYER_TEAM_FIELD]: projectTeam } }),
      ]);
      await observation(ownerTurn, 2);
      await observation(memberTurn, 3);
      expect((await sweep()).billedUsd).toBe(5);
      const teams = await client.query<{ user_id: string; team_id: string }>(
        "SELECT user_id, team_id FROM usage_records WHERE model <> 'parser' ORDER BY cost_usd",
      );
      // The owner's turn recorded no paying team (a turn admitted before it was recorded): the live rule.
      expect(teams.rows).toEqual([
        { user_id: owner, team_id: team },
        { user_id: member, team_id: projectTeam },
      ]);
    });

    test(`${lane}: a platform admin's spend in a chat outside any project lands on the admin's own team`, async () => {
      // The chat (`team`) has no project. A platform admin pays with their own team there too
      // (migration 428, #4613); `projectTeam` stands in for it. The client's own spend stays on `team`.
      await client.query("UPDATE users SET role = 'admin', team_id = $2 WHERE id = $1", [member, projectTeam]);
      await observation(ownerTurn, 2);
      await observation(memberTurn, 3);
      expect((await sweep()).billedUsd).toBe(5);
      const teams = await client.query<{ user_id: string; team_id: string }>(
        "SELECT user_id, team_id FROM usage_records WHERE model <> 'parser' ORDER BY cost_usd",
      );
      expect(teams.rows).toEqual([
        { user_id: owner, team_id: team },
        { user_id: member, team_id: projectTeam },
      ]);
    });

    test(`${lane}: two people in one chat cannot consume each other's parser offsets`, async () => {
      await observation(ownerTurn, 2);
      await observation(memberTurn, 3);
      await parserCharge(ownerTurn, owner, 2);
      expect((await sweep()).billedUsd).toBe(3);
      expect(await debits()).toEqual([
        { user_id: member, cost_usd: "3", raw_usage_json: expect.objectContaining({ message_id: memberTurn }) },
      ]);
      expect((await sweep()).billedUsd).toBe(0);
    });

    test(`${lane}: late observations bill only the remaining difference`, async () => {
      await observation(memberTurn, 3);
      await parserCharge(memberTurn, member, 1);
      expect((await sweep()).billedUsd).toBe(2);
      await observation(memberTurn, 2);
      const second = await sweep();
      expect(second.billedUsd).toBe(2);
      expect(second.settledRows).toBe(1);
      expect((await debits()).map((row) => Number(row.cost_usd))).toEqual([2, 2]);
    });

    test(`${lane}: a small late broker-only charge cannot disappear into earlier spend`, async () => {
      await observation(memberTurn, 3);
      expect((await sweep()).billedUsd).toBe(3);
      await observation(memberTurn, 0.0042);
      expect((await sweep()).billedUsd).toBe(0.0042);
    });

    test(`${lane}: a late row never reprices old settlements without turn metadata`, async () => {
      await observation(memberTurn, 3);
      // Historical settled observations may have no debit or a debit attributed
      // to the task creator without message_id. Neither becomes new debt.
      await client.query(`UPDATE ${lane}_llm_usage SET reconciled_at = NOW()`);
      await observation(memberTurn, 2);
      expect((await sweep()).billedUsd).toBe(2);
      expect((await debits()).map((row) => Number(row.cost_usd))).toEqual([2]);
      expect((await debits())[0].user_id).toBe(member);
    });

    test(`${lane}: media, compute and personal charges do not mask a small first LLM debit`, async () => {
      await observation(memberTurn, 0.0042);
      await parserCharge(memberTurn, member, 4, "image_gen");
      await parserCharge(memberTurn, member, 4, "sandbox_compute");
      await parserCharge(memberTurn, member, 4, "token", "personal_subscription");
      expect((await sweep()).billedUsd).toBe(0.0042);
      expect((await debits())[0].user_id).toBe(member);
    });

    test(`${lane}: a queued question-answer turn is billed to the person who answered`, async () => {
      const answerTurn = crypto.randomUUID();
      await client.query("INSERT INTO agent_messages VALUES ($1, $2, 'user', 'agent_answer', $3::jsonb)", [
        answerTurn,
        session,
        JSON.stringify({ type: "agent_answer", questionId: "q-1", text: "Yes", author: { id: member } }),
      ]);
      await observation(answerTurn, 2);
      expect((await sweep()).billedUsd).toBe(2);
      expect(await debits()).toEqual([
        { user_id: member, cost_usd: "2", raw_usage_json: expect.objectContaining({ message_id: answerTurn }) },
      ]);
    });

    test(`${lane}: missing or cross-session author never falls back to the task owner`, async () => {
      await observation(memberTurn, 1);
      await client.query("UPDATE agent_messages SET session_id = $1 WHERE id = $2", [crypto.randomUUID(), memberTurn]);
      expect((await sweep()).settledRows).toBe(0);
      expect(await debits()).toEqual([]);
      await client.query("UPDATE agent_messages SET session_id = $1, content = '{}'::jsonb WHERE id = $2", [
        session,
        memberTurn,
      ]);
      expect((await sweep()).settledRows).toBe(0);
      expect(await debits()).toEqual([]);
    });

    test(`${lane}: historical observations without a turn retain task-owner attribution`, async () => {
      await observation(null, 1);
      expect((await sweep()).billedUsd).toBe(1);
      expect((await debits())[0].user_id).toBe(owner);
    });
  }
});
