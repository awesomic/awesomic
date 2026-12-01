// Not in the open-source edition. Private source: same path.
//
// Talent briefs are not in this edition, so no session is ever a brief: a turn keeps the
// customer's own words as its prompt.

export interface HumanBriefTurnContext {
  prompt: string;
  catalog: any;
  brands: any[];
}

export async function openHumanBriefMarketplace(..._args: unknown[]): Promise<null> {
  return null;
}

export async function loadHumanBriefTurnContext(input: {
  sessionId: string;
  customerRequest: string;
  today: string;
  openProvider: () => Promise<unknown>;
}): Promise<HumanBriefTurnContext> {
  return { prompt: input.customerRequest, catalog: null, brands: [] };
}

/** A settled brief turn's write; with no briefs it answers the agent's own text. */
export type HumanBriefSettlementHook = (
  client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  assistantText: string,
) => Promise<string>;

/** No session is a brief here: should one ever be, the turn runs on the customer's own words. */
export async function prepareHumanBriefTurn(input: {
  pool: unknown;
  sessionId: string;
  customerRequest: string;
}): Promise<
  | { kind: "held"; error: { message: string; causeCode: "studio_provider_circuit_open" } }
  | { kind: "run"; context: HumanBriefTurnContext; settle: HumanBriefSettlementHook }
> {
  return {
    kind: "run",
    context: { prompt: input.customerRequest, catalog: null, brands: [] },
    settle: async (_client, assistantText) => assistantText,
  };
}
