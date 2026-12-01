import { describe, expect, test } from "bun:test";
import { RouteUnavailableError } from "@/agent/model-capabilities/revalidate.ts";
import type { RouteRefusalReason } from "@/agent/model-capabilities/types.ts";
import { AgentFilesystemConfinementUnavailableError } from "@/runtime/agent-filesystem-policy.ts";
import { classifyAgentTurnFailureError } from "../agent-turn-failure-cause.ts";

const requested = { provider: "cursor", model: "cursor/claude-fable-5-high", effort: "high" } as const;

function routeRefusal(reason: RouteRefusalReason): RouteUnavailableError {
  return new RouteUnavailableError({ outcome: "unavailable", reason, routeId: "route-1", requested });
}

describe("route refusals classify as refusals, not crashes", () => {
  test("a confinement failure is attributed, not left unclassified", () => {
    const error = new AgentFilesystemConfinementUnavailableError(
      "workspace-origin file mutation requires host-authoritative filesystem verification",
    );
    expect(classifyAgentTurnFailureError(error)).toBe("route_refused_before_provider");
  });

  test("a confinement failure is found through a wrapping cause chain", () => {
    const inner = new AgentFilesystemConfinementUnavailableError("confinement unavailable");
    const wrapped = new Error("agent turn failed", { cause: new Error("setup failed", { cause: inner }) });
    expect(classifyAgentTurnFailureError(wrapped)).toBe("route_refused_before_provider");
  });

  test("a typed route refusal classifies on the same cause", () => {
    expect(classifyAgentTurnFailureError(routeRefusal("filesystem_confinement_unavailable"))).toBe(
      "route_refused_before_provider",
    );
    expect(classifyAgentTurnFailureError(routeRefusal("no_exact_equivalent"))).toBe("route_refused_before_provider");
  });

  test("an ordinary provider crash is untouched by the new branch", () => {
    expect(classifyAgentTurnFailureError(new Error("something else went wrong"))).toBeUndefined();
  });

  test("a self-referential cause chain terminates", () => {
    const looped: Error & { cause?: unknown } = new Error("loop");
    looped.cause = looped;
    expect(classifyAgentTurnFailureError(looped)).toBeUndefined();
  });
});
