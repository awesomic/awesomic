/**
 * The wire payload must never carry a reasoning effort the turn will be
 * refused for.
 *
 * `gpt-5.3-codex` and `cursor/gemini-3.1-pro` express no Studio reasoning tier,
 * and `assertRequestedEffortSupported` refuses low, medium, high and xhigh for
 * both. The client forwarded the user's last selection regardless of model, so
 * every message on those two models came back
 * `400 reasoning_effort is not supported for this model` — verified against a
 * local worker before this fix.
 *
 * These cases pin the payload rather than the picker on purpose: the effort
 * travels from stored state, so hiding the control does not stop it being sent.
 */
import { describe, expect, test } from "bun:test";

import { buildSendMessageBody } from "../agent-session";

const BASE = { taskId: "t1", content: "hi" } as const;

describe("sendMessage reasoning effort", () => {
  // `gpt-5.3-codex` (Codex Spark 5.3) is retired from the picker and is no
  // longer a model the client can send; its stored selections move to GPT-6 Luna.
  test.each(["cursor/gemini-3.1-pro"] as const)("omits the effort for %s, which accepts no tier", (model) => {
    const body = buildSendMessageBody({ ...BASE, model, reasoningEffort: "high" });

    expect("reasoningEffort" in body).toBe(false);
    expect(body.model).toBe(model);
  });

  test("keeps a selectable effort for a model that accepts one", () => {
    const body = buildSendMessageBody({ ...BASE, model: "gpt-5.5", reasoningEffort: "low" });

    expect(body.reasoningEffort).toBe("low");
  });

  test("still pins a fixed-policy model to its own tier", () => {
    const body = buildSendMessageBody({
      ...BASE,
      model: "moonshotai/kimi-k3",
      reasoningEffort: "low",
    });

    // Kimi K3 always runs xhigh; sending "low" is refused, sending xhigh is not.
    expect(body.reasoningEffort).toBe("xhigh");
  });

  test("leaves a payload without a model untouched", () => {
    const body = buildSendMessageBody({ ...BASE, reasoningEffort: "high" });

    expect(body.reasoningEffort).toBe("high");
  });
});
