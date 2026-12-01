import { expect, test } from "bun:test";

const source = await Bun.file(new URL("../agent-worker.ts", import.meta.url)).text();

// `executeAgentTurn` does not only return a failed attempt — it throws on an
// aborted signal, a failed `store.latestSeq` read, and a rejected `turn.done`.
// On that path the broker already observed real upstream media spend, so a
// settlement that only runs when the attempt resolves leaves the charge in
// Redis to be billed to a later turn or dropped with the ledger TTL.
test("turn media spend settles from a finally so a thrown turn still bills broker-observed spend", () => {
  const settlement = source.match(
    /let attempt: Awaited<ReturnType<typeof runTurnAttempt>>;\n\s*try \{[\s\S]*?\n\s*attempt = await runTurnAttempt\(\);\n\s*\} finally \{\n([\s\S]*?)\n\s*\}/,
  );
  expect(settlement).not.toBeNull();
  expect(settlement?.[1]).toContain("await turnMediaSpend.settleRemaining();");
});

test("settleRemaining has no call left on the resolve-only path", () => {
  const calls = source.match(/turnMediaSpend\.settleRemaining\(\)/g) ?? [];
  expect(calls).toHaveLength(1);
});
