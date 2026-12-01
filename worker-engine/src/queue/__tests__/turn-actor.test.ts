import { describe, expect, test } from "bun:test";
import { resolveQueuedPayerTeamId, resolveTurnActorUserId, turnUsageAttribution } from "../turn-actor.ts";

const SENDER = "11111111-1111-4111-8111-111111111111";
const CREATOR = "22222222-2222-4222-8222-222222222222";
const SNAPSHOT = "33333333-3333-4333-8333-333333333333";

describe("resolveTurnActorUserId", () => {
  test("the payload actor wins over the chat creator", () => {
    expect(resolveTurnActorUserId(SENDER, CREATOR)).toBe(SENDER);
  });

  test("a job without an actor falls back to the chat creator", () => {
    expect(resolveTurnActorUserId(undefined, CREATOR)).toBe(CREATOR);
    expect(resolveTurnActorUserId(undefined, null)).toBeNull();
  });

  test("a malformed actor fails closed instead of billing someone else", () => {
    for (const bad of ["", "not-a-uuid", 42, {}, null]) {
      expect(() => resolveTurnActorUserId(bad, CREATOR)).toThrow("actorUserId");
    }
  });
});

describe("resolveQueuedPayerTeamId", () => {
  test("a queued follow-up keeps the team it was admitted against; other jobs carry none", () => {
    expect(resolveQueuedPayerTeamId(SNAPSHOT)).toBe(SNAPSHOT);
    expect(resolveQueuedPayerTeamId(undefined)).toBeUndefined();
  });

  test("a malformed team fails closed instead of billing another team", () => {
    for (const bad of ["", "not-a-uuid", 42, {}, null]) {
      expect(() => resolveQueuedPayerTeamId(bad)).toThrow("payerTeamId");
    }
  });
});

describe("turnUsageAttribution", () => {
  test("without a provider-auth selection the turn actor is billed", () => {
    expect(turnUsageAttribution(null, SENDER)).toEqual({ actorUserId: SENDER });
  });

  test("a provider-auth selection keeps its own frozen actor and id", () => {
    expect(turnUsageAttribution({ id: "sel-1", actor_user_id_snapshot: SNAPSHOT }, SENDER)).toEqual({
      providerAuthSelectionId: "sel-1",
      actorUserId: SNAPSHOT,
    });
  });

  test("no actor at all leaves attribution to the usage writer's task fallback", () => {
    expect(turnUsageAttribution(null, null)).toEqual({});
  });
});
