/**
 * A self-hosted Studio's keyless refusal tells its operator what to do: the
 * person who reads it runs the instance and connects a model in Settings → Models.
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

  test("points to Settings → Models, with no env file or restart", () => {
    const message = routeRefusalMessage("auth_unavailable");
    expect(message).toBe(`${ROUTE_REFUSED_MESSAGE_PREFIX} — Connect a model to run this — Settings → Models`);
    expect(message).not.toContain(ROUTE_REFUSAL_COPY.auth_unavailable);
    expect(message).not.toContain(".env");
    expect(message).not.toContain("_API_KEY");
    expect(message).not.toContain("restart");
    expect(message).not.toContain("auth_unavailable");
    expect(message.toLowerCase()).toContain("provider");
  });

  test("every other refusal keeps the shared copy", () => {
    for (const reason of ROUTE_REFUSAL_REASONS.filter((candidate) => candidate !== "auth_unavailable")) {
      expect(routeRefusalMessage(reason)).toBe(`${ROUTE_REFUSED_MESSAGE_PREFIX} — ${ROUTE_REFUSAL_COPY[reason]}`);
    }
  });
});
