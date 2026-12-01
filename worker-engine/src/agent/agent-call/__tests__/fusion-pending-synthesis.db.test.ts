/**
 * Where the chat's next parent run finds the Agent Fusion panels stopped turns
 * saved (#2181), against real PostgreSQL: every saved panel is found, oldest
 * first and across a replacement session, whatever Studio notes, wrap-ups or
 * child rows follow it; a parent launch clears them, and only this chat's.
 */

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  clearSavedFusionPanels,
  type FusionPanelMember,
  loadPendingFusionSynthesis,
  pendingFusionSynthesisReply,
  savedFusionPanelsForTurn,
} from "../fusion-pending-synthesis.ts";

const DB_AVAILABLE = await isDbReachable();
setDefaultTimeout(30_000);

const ids = {
  team: randomUUID(),
  user: randomUUID(),
  task: randomUUID(),
  otherTask: randomUUID(),
  firstSession: randomUUID(),
  replacementSession: randomUUID(),
  otherSession: randomUUID(),
};

const saved = (output: string, panel: FusionPanelMember[]) =>
  pendingFusionSynthesisReply({
    synthesisPrompt: `User request:\nthe pricing page\n\n### Proposal A\nStatus: completed\nOutput:\n${output}`,
    panel,
    finishedProposals: 1,
    totalProposals: 2,
  });
const FIRST = saved("a grid", [{ tag: "claude", model: "claude-opus-5-5" }, { tag: "codex" }]);
const SECOND = saved("a list", [{ tag: "codex", model: "gpt-6.1-sol" }]);

async function seed(pool: PgPool): Promise<void> {
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'fusion pending', $2)`, [
    ids.team,
    `fusion-pending-${ids.team}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'person', $3)`, [
    ids.user,
    `fusion-pending-${ids.user}@test.local`,
    ids.team,
  ]);
  for (const task of [ids.task, ids.otherTask]) {
    await pool.query(`INSERT INTO tasks (id, team_id, created_by, title) VALUES ($1, $2, $3, 'fusion pending')`, [
      task,
      ids.team,
      ids.user,
    ]);
  }
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, created_at)
     VALUES ($1, $2, 'claude', '/tmp/fusion-pending', now() - interval '1 hour'),
            ($3, $4, 'claude', '/tmp/fusion-pending-other', now())`,
    [ids.firstSession, ids.task, ids.otherSession, ids.otherTask],
  );
}

async function append(
  pool: PgPool,
  sessionId: string,
  seq: number,
  role: string,
  messageType: string,
  content: Record<string, unknown>,
  subagentId: string | null = null,
): Promise<void> {
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, subagent_id)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [randomUUID(), sessionId, seq, role, messageType, JSON.stringify(content), subagentId],
  );
}

describe.skipIf(!DB_AVAILABLE)("loadPendingFusionSynthesis (real postgres)", () => {
  let seeded = false;

  afterAll(async () => {
    if (!seeded) return;
    const pool = await getTestPool();
    const sessions = [ids.firstSession, ids.replacementSession, ids.otherSession];
    await pool.query("DELETE FROM agent_messages WHERE session_id = ANY($1::uuid[])", [sessions]);
    await pool.query("DELETE FROM agent_sessions WHERE id = ANY($1::uuid[])", [sessions]);
    await pool.query("DELETE FROM tasks WHERE id = ANY($1::uuid[])", [[ids.task, ids.otherTask]]);
    await pool.query("DELETE FROM users WHERE id = $1", [ids.user]);
    await pool.query("DELETE FROM teams WHERE id = $1", [ids.team]);
  });

  test("finds every saved panel until a parent launch clears them, whatever follows them", async () => {
    const pool = await getTestPool();
    await seed(pool);
    seeded = true;
    if (!FIRST?.fusionSynthesisPending || !SECOND?.fusionSynthesisPending) throw new Error("expected saved replies");
    const assistant = (text: string, extra: Record<string, unknown> = {}) => ({
      type: "message",
      role: "assistant",
      text,
      ...extra,
    });

    await append(pool, ids.firstSession, 1, "user", "message", {
      type: "message",
      role: "user",
      text: "@codex @claude the pricing page",
    });
    expect(await loadPendingFusionSynthesis(pool, ids.task)).toBeNull();
    await append(pool, ids.firstSession, 2, "assistant", "message", assistant("a proposal"), "codex-0");
    await append(pool, ids.firstSession, 3, "assistant", "message", { type: "message", role: "assistant", ...FIRST });
    // What can follow a budget pause before any parent runs: the lifecycle, a
    // Studio turn notice, the person's Wrap up and its note, a post from another
    // chat's agent, and a late child row. None of them is a parent launch.
    await append(pool, ids.firstSession, 4, "system", "lifecycle", { type: "lifecycle", status: "interrupted" });
    await append(pool, ids.firstSession, 5, "assistant", "message", assistant("Some files did not reach Drive."));
    await append(pool, ids.firstSession, 6, "user", "agent_answer", {
      type: "agent_answer",
      selectedOptions: [{ id: "wrap_up", label: "Wrap up with what's done" }],
    });
    await append(pool, ids.firstSession, 7, "assistant", "message", assistant("Wrapped up with what's done."));
    await append(
      pool,
      ids.firstSession,
      8,
      "assistant",
      "message",
      assistant("a note", { agentPost: { sourceTitle: "Other chat" } }),
    );
    await append(pool, ids.firstSession, 9, "assistant", "message", assistant("late child text"), "claude-1");
    expect(await loadPendingFusionSynthesis(pool, ids.task)).toEqual(FIRST.fusionSynthesisPending ?? null);

    // A provider switch archives the session; a second Fusion turn there is stopped too.
    await pool.query(`UPDATE agent_sessions SET status = 'archived' WHERE id = $1`, [ids.firstSession]);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, created_at) VALUES ($1, $2, 'codex', '/tmp/fusion-pending', now())`,
      [ids.replacementSession, ids.task],
    );
    await append(pool, ids.replacementSession, 1, "user", "message", { type: "message", role: "user", text: "again" });
    await append(pool, ids.replacementSession, 2, "assistant", "message", {
      type: "message",
      role: "assistant",
      ...SECOND,
    });
    const both = {
      prompt: `${FIRST.fusionSynthesisPending.prompt}\n\n---\n\n${SECOND.fusionSynthesisPending.prompt}`,
      panel: [...FIRST.fusionSynthesisPending.panel, ...SECOND.fusionSynthesisPending.panel],
    };
    expect(await loadPendingFusionSynthesis(pool, ids.task)).toEqual(both);
    // The parent run that combines them gets the allowlist the chat door reads for this sender and team.
    await pool.query(`UPDATE teams SET allowed_agent_models = $2::text[] WHERE id = $1`, [
      ids.team,
      ["claude-haiku-5-5", "claude-opus-5-5"],
    ]);
    const forTurn = await savedFusionPanelsForTurn(pool, { taskId: ids.task, teamId: ids.team, actorUserId: ids.user });
    expect(forTurn.pendingFusionSynthesis).toEqual({
      ...both,
      teamModelAllowlist: ["claude-haiku-5-5", "claude-opus-5-5"],
    });
    expect(typeof forTurn.onSavedFusionPanelDelivered).toBe("function");

    // Another chat's saved panel is not this chat's, and clearing this chat leaves it.
    await append(pool, ids.otherSession, 1, "assistant", "message", { type: "message", role: "assistant", ...FIRST });
    expect(await loadPendingFusionSynthesis(pool, ids.otherTask)).toEqual(FIRST.fusionSynthesisPending ?? null);

    // A parent launch received them: none is pending, and each reply keeps its text.
    await clearSavedFusionPanels(pool, ids.task);
    expect(await loadPendingFusionSynthesis(pool, ids.task)).toBeNull();
    const kept = await pool.query<{ text: string; has_panel: boolean }>(
      `SELECT content->>'text' AS text, content ? 'fusionSynthesisPending' AS has_panel
         FROM agent_messages WHERE session_id = $1 AND seq = 3`,
      [ids.firstSession],
    );
    expect(kept.rows[0]).toEqual({ text: FIRST.text ?? "", has_panel: false });
    expect(await loadPendingFusionSynthesis(pool, ids.otherTask)).toEqual(FIRST.fusionSynthesisPending ?? null);
  });
});
