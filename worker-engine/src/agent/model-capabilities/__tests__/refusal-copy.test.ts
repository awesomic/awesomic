import { describe, expect, test } from "bun:test";
import { ROUTE_REFUSED_MESSAGE_PREFIX } from "@/shared/types/events.ts";
import { ROUTE_REFUSAL_COPY, routeRefusalMessage } from "../refusal-copy.ts";
import { ROUTE_REFUSAL_REASONS } from "../types.ts";

describe("route refusal copy", () => {
  test("every closed refusal reason has copy — the map cannot silently miss one", () => {
    for (const reason of ROUTE_REFUSAL_REASONS) {
      expect(ROUTE_REFUSAL_COPY[reason]).toBeTruthy();
    }
    expect(Object.keys(ROUTE_REFUSAL_COPY).sort()).toEqual([...ROUTE_REFUSAL_REASONS].sort());
  });

  test("no copy leaks its enum identifier to the user", () => {
    for (const reason of ROUTE_REFUSAL_REASONS) {
      expect(ROUTE_REFUSAL_COPY[reason]).not.toContain(reason);
      expect(ROUTE_REFUSAL_COPY[reason]).not.toMatch(/_/);
    }
  });

  test("every message opens with the prefix the sanitizer bypass keys on", () => {
    for (const reason of ROUTE_REFUSAL_REASONS) {
      expect(routeRefusalMessage(reason).startsWith(ROUTE_REFUSED_MESSAGE_PREFIX)).toBe(true);
    }
  });

  test("the confinement refusal names confinement, not a generic failure", () => {
    const message = routeRefusalMessage("filesystem_confinement_unavailable");
    expect(message.toLowerCase()).toContain("file");
    expect(message.toLowerCase()).not.toContain("retries were exhausted");
  });

  test("every message states that nothing reached a provider", () => {
    for (const reason of ROUTE_REFUSAL_REASONS) {
      expect(routeRefusalMessage(reason).toLowerCase()).toContain("provider");
    }
  });

});
