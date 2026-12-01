import { describe, expect, test } from "bun:test";
import { buildTurnSettlementPublicReceipt, parseTurnSettlementPublicReceipt } from "@/agent/turn-settlement-notice.ts";
import {
  buildWorkspaceSettlementReceipt,
  parseWorkspaceSettlementReceipt,
  serializeWorkspaceSettlementReceipt,
} from "@/agent/workspace-settlement-receipt.ts";
import type { PgPool } from "@/db/pool.ts";
import { saveTurnSettlementReceipt } from "../turn-settlement-store.ts";

const receiptInput: Parameters<typeof buildWorkspaceSettlementReceipt>[0] = {
  pull: {
    status: "completed",
    manifestComplete: true,
    truncation: null,
    changedPaths: ["index.html"],
    deletedPaths: [],
    skipped: [],
  },
  projectFiles: {
    status: "completed",
    mode: "successful",
    manifest: [],
    syncedPaths: ["index.html"],
    updatedPaths: ["index.html"],
    deletedPaths: [],
    skipped: [],
  },
  publications: { status: "completed", artifacts: [], failures: [] },
};
const receipt = buildWorkspaceSettlementReceipt(receiptInput);

const identity = {
  sessionId: "00000000-0000-4000-8000-000000000001",
  turnId: "00000000-0000-4000-8000-000000000002",
};

describe("turn settlement receipt CAS boundary", () => {
  for (const driverShape of ["string", "object"] as const) {
    test(`passes the ${driverShape} driver receipt to the expected-value CAS unchanged`, async () => {
      const stored = serializeWorkspaceSettlementReceipt(receipt);
      const driverReceipt = driverShape === "string" ? stored : (JSON.parse(stored) as unknown);
      const calls: Array<{ sql: string; params: unknown[] }> = [];
      const pool = {
        query: async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params });
          if (sql.includes("SELECT state, receipt, public_receipt")) {
            return {
              rows: [{ state: "settlement_pending", receipt: driverReceipt, public_receipt: null }],
              rowCount: 1,
            };
          }
          if (sql.includes("UPDATE agent_turn_settlements")) {
            return { rows: [{ receipt: params[2], public_receipt: params[4] }], rowCount: 1 };
          }
          throw new Error(`unexpected SQL: ${sql}`);
        },
      } as unknown as PgPool;

      await expect(saveTurnSettlementReceipt(pool, { ...identity, receipt })).resolves.toEqual(receipt);
      const update = calls.find((call) => call.sql.includes("UPDATE agent_turn_settlements"));
      expect(update?.sql).toContain("receipt IS NOT DISTINCT FROM $4::jsonb");
      if (driverShape === "object") expect(update?.params[3]).toBe(driverReceipt);
      else expect(update?.params[3]).toBe(stored);
      expect(parseTurnSettlementPublicReceipt(update?.params[4])).toEqual(buildTurnSettlementPublicReceipt(receipt));
    });
  }

  test("saves a turn whose files are durable but whose site auto-publish failed", async () => {
    // The write re-reads its own public projection; rejecting this shape threw
    // InvalidTurnSettlementRowError, so the turn went back to the queue forever.
    const publishFailed = buildWorkspaceSettlementReceipt({
      ...receiptInput,
      publications: { status: "failed", artifacts: [], failures: [{ path: "index.html", message: "timeout" }] },
    });
    expect(publishFailed.stage).toBe("complete");
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT state, receipt, public_receipt")) {
          return { rows: [{ state: "settlement_pending", receipt: null, public_receipt: null }], rowCount: 1 };
        }
        if (sql.includes("UPDATE agent_turn_settlements")) {
          return { rows: [{ receipt: params[2], public_receipt: params[4] }], rowCount: 1 };
        }
        throw new Error(`unexpected SQL: ${sql}`);
      },
    } as unknown as PgPool;

    await expect(saveTurnSettlementReceipt(pool, { ...identity, receipt: publishFailed })).resolves.toEqual(
      publishFailed,
    );
  });

  test("repairs a stale public projection while pending but never repairs a terminal row", async () => {
    const stored = JSON.parse(serializeWorkspaceSettlementReceipt(receipt)) as unknown;
    let state = "settlement_pending";
    let updates = 0;
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT state, receipt, public_receipt")) {
          return { rows: [{ state, receipt: stored, public_receipt: { version: 1 } }], rowCount: 1 };
        }
        if (sql.includes("UPDATE agent_turn_settlements")) {
          updates += 1;
          return { rows: [{ receipt: params[2], public_receipt: params[4] }], rowCount: 1 };
        }
        throw new Error(`unexpected SQL: ${sql}`);
      },
    } as unknown as PgPool;

    expect(await saveTurnSettlementReceipt(pool, { ...identity, receipt })).toEqual(receipt);
    expect(updates).toBe(1);
    state = "settled";
    expect(await saveTurnSettlementReceipt(pool, { ...identity, receipt })).toEqual(receipt);
    expect(updates).toBe(1);
  });

  test("a CAS loser reloads the winner and returns aligned durable/public truth", async () => {
    const incoming = buildWorkspaceSettlementReceipt({
      ...receipt,
      pull: { ...receipt.pull, changedPaths: ["second.html"] },
      projectFiles: { ...receipt.projectFiles, syncedPaths: ["second.html"], updatedPaths: ["second.html"] },
    });
    const winner = buildWorkspaceSettlementReceipt({
      ...receipt,
      pull: { ...receipt.pull, changedPaths: ["index.html", "second.html"] },
      projectFiles: {
        ...receipt.projectFiles,
        syncedPaths: ["index.html", "second.html"],
        updatedPaths: ["index.html", "second.html"],
      },
    });
    let selects = 0;
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT state, receipt, public_receipt")) {
          selects += 1;
          const current = selects === 1 ? receipt : winner;
          return {
            rows: [
              {
                state: "settlement_pending",
                receipt: JSON.parse(serializeWorkspaceSettlementReceipt(current)),
                public_receipt: selects === 1 ? null : buildTurnSettlementPublicReceipt(current),
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("UPDATE agent_turn_settlements")) {
          expect(parseWorkspaceSettlementReceipt(params[2])).not.toBeNull();
          expect(parseTurnSettlementPublicReceipt(params[4])).not.toBeNull();
          return { rows: [], rowCount: 0 };
        }
        throw new Error(`unexpected SQL: ${sql}`);
      },
    } as unknown as PgPool;

    await expect(saveTurnSettlementReceipt(pool, { ...identity, receipt: incoming })).resolves.toEqual(winner);
    expect(selects).toBe(2);
  });

  test("an applied receipt write that throws converges on redelivery without a second write", async () => {
    let stored: unknown = null;
    let storedPublic: unknown = null;
    let updates = 0;
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("SELECT state, receipt, public_receipt")) {
          return {
            rows: [{ state: "settlement_pending", receipt: stored, public_receipt: storedPublic }],
            rowCount: 1,
          };
        }
        if (sql.includes("UPDATE agent_turn_settlements")) {
          updates += 1;
          stored = JSON.parse(String(params[2]));
          storedPublic = JSON.parse(String(params[4]));
          throw new Error("driver lost the applied receipt acknowledgement");
        }
        throw new Error(`unexpected SQL: ${sql}`);
      },
    } as unknown as PgPool;

    await expect(saveTurnSettlementReceipt(pool, { ...identity, receipt })).rejects.toThrow(
      "driver lost the applied receipt acknowledgement",
    );
    await expect(saveTurnSettlementReceipt(pool, { ...identity, receipt })).resolves.toEqual(receipt);
    expect(updates).toBe(1);
    expect(parseWorkspaceSettlementReceipt(stored)).toEqual(receipt);
    expect(parseTurnSettlementPublicReceipt(storedPublic)).toEqual(buildTurnSettlementPublicReceipt(receipt));
  });
});
