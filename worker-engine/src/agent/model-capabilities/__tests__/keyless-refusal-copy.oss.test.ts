/**
 * A self-hosted Studio's keyless refusal tells its operator what to do: the
 * person who reads it runs the instance and is the one who adds the key.
 * Awesomic Production keeps its own sentence (private `refusal-copy.test.ts`).
 */

import { describe, expect, test } from "bun:test";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import { ROUTE_REFUSED_MESSAGE_PREFIX } from "@/shared/types/events.ts";
import { ROUTE_REFUSAL_COPY, routeRefusalMessage } from "../refusal-copy.ts";
import { ROUTE_REFUSAL_REASONS } from "../types.ts";

describe("keyless refusal copy on a self-hosted Studio", () => {
  test("this edition is not Awesomic Production", () => {
    expect(instanceDefaults.awesomicUrl).not.toBeNull();
  });

  test("names the keys to add, where they go and that the worker restarts", () => {
    const message = routeRefusalMessage("auth_unavailable");
    expect(message.startsWith(`${ROUTE_REFUSED_MESSAGE_PREFIX} — `)).toBe(true);
    expect(message).not.toContain(ROUTE_REFUSAL_COPY.auth_unavailable);
    expect(message).toContain("OPENAI_API_KEY");
    expect(message).toContain("ANTHROPIC_API_KEY");
    expect(message).toContain("worker-engine/.env");
    expect(message).toContain("restart the worker");
    expect(message).not.toContain("auth_unavailable");
    expect(message.toLowerCase()).toContain("provider");
  });

  test("every other refusal keeps the shared copy", () => {
    for (const reason of ROUTE_REFUSAL_REASONS.filter((candidate) => candidate !== "auth_unavailable")) {
      expect(routeRefusalMessage(reason)).toBe(`${ROUTE_REFUSED_MESSAGE_PREFIX} — ${ROUTE_REFUSAL_COPY[reason]}`);
    }
  });
});
