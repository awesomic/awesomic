/**
 * The mobile effort drawer must not offer a tier the turn will be rejected for.
 *
 * It used to branch only on `fixedReasoningEffort`, so `gpt-5.3-codex` and
 * `cursor/gemini-3.1-pro` — whose capability rows accept no Studio tier, and
 * for which the worker answers `400 reasoning_effort is not supported for this
 * model` — fell into the `else` and were handed the full four-level drawer.
 *
 * NOTE ON COVERAGE: `.github/workflows/tests.yml` excludes the `components`
 * area wholesale, so this file runs locally but in no CI lane. The guard that
 * does run in CI is `src/lib/__tests__/model-reasoning-axis.parity.test.ts`,
 * which pins `reasoningControlFor` against the worker catalog. This file covers
 * the remaining risk that guard cannot see: that the drawer actually consults
 * it and is actually passed a model.
 */
import { describe, expect, test } from "bun:test";
import { createRef } from "react";
import { renderToString } from "react-dom/server";

import type { PromptComposerEditorHandle } from "@/components/prompt/PromptComposerEditor";
import { buildContextWindowStats } from "@/lib/context-window-stats";
import { MobileComposerSettingsDrawers } from "../MobileComposerSettingsDrawers";

function render(
  model: string,
  fixed?: "low" | "medium" | "high" | "xhigh",
  saved: "low" | "medium" | "high" | "xhigh" = "high",
): string {
  return renderToString(
    <MobileComposerSettingsDrawers
      effortSheetOpen={false}
      contextSheetOpen={false}
      submitting={false}
      creatingBusy={false}
      reasoningEffort={saved}
      fixedReasoningEffort={fixed}
      model={model as never}
      contextStats={buildContextWindowStats([], "codex")}
      editorRef={createRef<PromptComposerEditorHandle>()}
      setEffortSheetOpen={() => {}}
      setContextSheetOpen={() => {}}
      persistReasoningEffort={() => {}}
    />,
  );
}

describe("mobile effort drawer", () => {
  // `gpt-5.3-codex` (Codex Spark 5.3), the other tierless model, is retired
  // from the picker, so the drawer can no longer be handed it.
  test.each(["cursor/gemini-3.1-pro"])("renders no effort affordance for %s, which accepts no tier", (model) => {
    const html = render(model);

    expect(html).not.toContain('aria-label="Effort:');
  });

  test("still offers a chooser for a model with selectable tiers", () => {
    const html = render("gpt-5.5");

    expect(html).toContain('aria-label="Effort: High"');
  });

  test("shows a saved tier GLM 5.3 does not run as saved, so the person picks again (#2988)", () => {
    // NewChatTypeCards hands the drawer the raw saved preference. It is shown
    // as it is — never as a tier the person did not pick.
    const html = render("z-ai/glm-5.3", undefined, "medium");

    expect(html).toContain('aria-label="Effort: Medium"');
    expect(html).not.toContain('aria-label="Effort: High"');
  });

  test("still locks a fixed-policy model to its own tier", () => {
    const html = render("moonshotai/kimi-k3", "xhigh");

    expect(html).toContain('aria-label="Effort: Extra High"');
    expect(html).toContain("disabled");
  });
});
