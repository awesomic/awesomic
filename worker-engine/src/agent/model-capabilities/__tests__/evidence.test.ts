import { describe, expect, test } from "bun:test";
import { CAPABILITY_ROWS } from "../catalog.ts";
import {
  ALTERNATIVE_CLAIMS,
  alternativeClaim,
  claimForNativeModel,
  EVIDENCE_RECORDS_DIGEST,
  EVIDENCE_REVISION,
  evidenceStateFor,
  missingEvidenceKinds,
  PINNED_CURSOR_INVENTORY,
} from "../evidence.ts";

describe("inventory evidence proves availability, never equivalence", () => {
  test("an inventory-only claim is never exact", () => {
    // This is the rule the old model-map violated: it read a pinned
    // `--list-models` inventory as an equivalence table.
    const claim = alternativeClaim("cursor/claude-fable-5-high");
    expect(claim).not.toBeNull();
    expect(claim?.records.map((record) => record.kind)).toEqual(["authenticated_inventory"]);
    expect(evidenceStateFor(claim)).toBe("inventory_only");
  });

  test("no current Cursor claim is exact-proven", () => {
    // Studio has no first-party Cursor statement about which model or reasoning
    // policy answers these tokens. Until it does, every pair stays native.
    for (const claim of ALTERNATIVE_CLAIMS) {
      expect({ id: claim.alternativeId, state: evidenceStateFor(claim) }).toEqual({
        id: claim.alternativeId,
        state: "inventory_only",
      });
    }
  });

  test("names exactly what each claim is still missing", () => {
    expect(missingEvidenceKinds(alternativeClaim("cursor/claude-fable-5-high"))).toEqual([
      "first_party_semantics",
      "adapter_argv",
      "capability_parity",
    ]);
  });

  test("an absent claim is missing, and missing needs all four kinds", () => {
    expect(alternativeClaim("cursor/gemini-3.1-pro")).toBeNull();
    expect(evidenceStateFor(null)).toBe("missing");
    expect(missingEvidenceKinds(null)).toEqual([
      "authenticated_inventory",
      "first_party_semantics",
      "adapter_argv",
      "capability_parity",
    ]);
  });
});

describe("claims are anchored to real catalog rows", () => {
  test("both sides of every claim exist in the catalog", () => {
    const ids = new Set(CAPABILITY_ROWS.map((row) => row.id));
    for (const claim of ALTERNATIVE_CLAIMS) {
      expect({ id: claim.alternativeId, known: ids.has(claim.alternativeId) }).toEqual({
        id: claim.alternativeId,
        known: true,
      });
      expect({ id: claim.nativeId, known: ids.has(claim.nativeId) }).toEqual({ id: claim.nativeId, known: true });
    }
  });

  test("a native model proposes at most one alternative", () => {
    const natives = ALTERNATIVE_CLAIMS.map((claim) => claim.nativeId);
    expect(new Set(natives).size).toBe(natives.length);
    expect(claimForNativeModel("moonshotai/kimi-k3")?.alternativeId).toBe("cursor/kimi-k3-high");
    expect(claimForNativeModel("claude-haiku-4-5")).toBeNull();
  });

  test("every claimed Cursor token appears in the pinned inventory", () => {
    const advertised = new Set(PINNED_CURSOR_INVENTORY.tokens);
    for (const claim of ALTERNATIVE_CLAIMS) {
      const row = CAPABILITY_ROWS.find((candidate) => candidate.id === claim.alternativeId);
      expect({ id: claim.alternativeId, advertised: advertised.has(row?.token ?? "") }).toEqual({
        id: claim.alternativeId,
        advertised: true,
      });
    }
  });

  test("the snapshot records no account or credential data", () => {
    const serialized = JSON.stringify(PINNED_CURSOR_INVENTORY);
    expect(serialized).not.toMatch(/token"?\s*:\s*"(?:ey|sk-|cur_)/i);
    expect(Object.keys(PINNED_CURSOR_INVENTORY).sort()).toEqual(["cliVersion", "digest", "observedAt", "tokens"]);
  });

  test("evidence revision is a date stamp bound to the records", () => {
    // The date alone could be reused after a claim changed; the digest half
    // moves with the records, so a decision resolved under older claims stops
    // matching instead of looking current.
    expect(EVIDENCE_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}\+[0-9a-f]{12}$/);
    expect(EVIDENCE_REVISION.endsWith(EVIDENCE_RECORDS_DIGEST.slice(0, 12))).toBe(true);
  });
});
