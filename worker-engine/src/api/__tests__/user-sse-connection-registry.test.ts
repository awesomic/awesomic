import { describe, expect, test } from "bun:test";
import { UserSseConnectionRegistry } from "../user-sse-connection-registry.ts";

describe("UserSseConnectionRegistry", () => {
  test("disconnects every active stream and immediately closes late registrations", () => {
    const registry = new UserSseConnectionRegistry();
    const disconnected: string[] = [];
    const unregisterFirst = registry.register("user-1", () => disconnected.push("first"));
    registry.register("user-1", () => disconnected.push("second"));
    registry.register("user-2", () => disconnected.push("other"));

    unregisterFirst();
    registry.disconnectUser("user-1");
    registry.register("user-1", () => disconnected.push("late"));

    expect(disconnected).toEqual(["second", "late"]);
  });
});
