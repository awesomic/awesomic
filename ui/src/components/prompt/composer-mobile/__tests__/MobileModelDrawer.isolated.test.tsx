import { describe, expect, mock, test } from "bun:test";
import { createRef, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import type { PromptComposerEditorHandle } from "@/components/prompt/PromptComposerEditor";
import { agentModelPickerGroups, DEFAULT_AGENT_MODEL_TOGGLES } from "@/lib/agent-model-toggles";

// Runs in its own process in the per-file UI sweep because its partial
// `@/components/ui` and mobile-composer-parts stubs are process-global.
function Passthrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

// Spread the real modules and override only what the render needs: the drawer's
// transitive imports read other exports (Button, ...), so a stub that lists
// only these names fails to load.
const realUi = await import("@/components/ui");
mock.module("@/components/ui", () => ({
  ...realUi,
  Drawer: Passthrough,
  DrawerContent: Passthrough,
  DrawerHeader: Passthrough,
  DrawerTitle: Passthrough,
  DrawerTrigger: Passthrough,
}));
const realParts = await import("../mobile-composer-parts");
mock.module("../mobile-composer-parts", () => ({
  ...realParts,
  AgentBrandIcon: () => <span data-testid="agent-brand" />,
  MobileImageBrandIcon: () => <span />,
  MobileVideoBrandIcon: () => <span />,
  MOBILE_IMAGE_PROVIDER_LABELS: [],
  MOBILE_VIDEO_PROVIDER_LABELS: [],
}));

const { MobileModelDrawer } = await import("../MobileModelDrawer");

describe("MobileModelDrawer", () => {
  test("offers Fable 5.2 without an Expensive badge", () => {
    const html = renderToString(
      <MobileModelDrawer
        modelSheetOpen
        modelSheetView="root"
        submitting={false}
        creatingBusy={false}
        selectedModel="claude-fable-5-2"
        favoriteModel={null}
        defaultImageModel={null}
        defaultVideoModel={null}
        mobileModelGroups={agentModelPickerGroups(DEFAULT_AGENT_MODEL_TOGGLES, "claude-fable-5-2")}
        editorRef={createRef<PromptComposerEditorHandle>()}
        setModelSheetOpen={() => {}}
        setModelSheetView={() => {}}
        handleModelChange={() => {}}
        handleFavoriteModelChange={() => {}}
        setDefaultImageModel={() => {}}
        setDefaultVideoModel={() => {}}
      />,
    );

    expect(html).toContain("Fable 5.2");
    expect(html).not.toContain(">Fable 5<");
    expect(html).not.toContain("Fable 5.1");
    expect(html).not.toContain("Expensive");
  });
});
