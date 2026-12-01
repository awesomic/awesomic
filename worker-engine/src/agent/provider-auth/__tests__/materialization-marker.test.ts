import { describe, expect, test } from "bun:test";
import {
  PROVIDER_AUTH_MATERIALIZATION_MARKER_VERSION,
  parseProviderAuthMaterializationMarker,
  serializeProviderAuthMaterializationMarker,
} from "../materialization-marker.ts";

const MARKER = {
  version: PROVIDER_AUTH_MATERIALIZATION_MARKER_VERSION,
  generation: "10000000-0000-4000-8000-000000000001",
  selectionId: "20000000-0000-4000-8000-000000000002",
  accountId: "30000000-0000-4000-8000-000000000003",
  authEpoch: "40000000-0000-4000-8000-000000000004",
  provider: "claude" as const,
  runtimeKind: "host" as const,
} as const;

describe("provider auth materialization marker", () => {
  test("round-trips only non-secret lifecycle identity", () => {
    const serialized = serializeProviderAuthMaterializationMarker(MARKER);
    expect(parseProviderAuthMaterializationMarker(JSON.parse(serialized))).toEqual(MARKER);
    expect(serialized).not.toContain("token");
    expect(serialized).not.toContain("credential");
  });

  test.each([
    null,
    {},
    { ...MARKER, version: 2 },
    { ...MARKER, generation: "tampered" },
    { ...MARKER, provider: "cursor" },
    { ...MARKER, runtimeKind: "unknown" },
  ])("rejects malformed or tampered marker %#", (value) => {
    expect(parseProviderAuthMaterializationMarker(value)).toBeNull();
  });
});
