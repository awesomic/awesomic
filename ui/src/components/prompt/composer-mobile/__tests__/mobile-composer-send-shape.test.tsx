import { expect, test } from "bun:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MobileComposerLayout,
  type MobileComposerLayoutProps,
} from "@/components/prompt/composer-mobile/MobileComposerLayout";
import type { PromptComposerEditorHandle } from "@/components/prompt/PromptComposerEditor";
import { TooltipProvider } from "@/components/ui";

const noop = () => {};

function renderSend(overrides: Partial<MobileComposerLayoutProps>): string {
  const html = renderToStaticMarkup(
    <TooltipProvider>
      <MobileComposerLayout
        collapsed={false}
        voiceBusy={false}
        submitting={false}
        disabled={false}
        canSubmit
        pendingVoiceStart={false}
        projectId={null}
        editorRef={createRef<PromptComposerEditorHandle>()}
        editorNode={<div />}
        addButton={<button type="button">Add</button>}
        onExpandForVoice={noop}
        onSubmit={noop}
        onVoiceTranscript={noop}
        onVoiceBusyChange={noop}
        onVoiceAnalyserChange={noop}
        onVoiceAutoStartConsumed={noop}
        onVoiceError={noop}
        {...overrides}
      />
    </TooltipProvider>,
  );
  const send = html.match(/<button[^>]*aria-label="Send prompt"[^>]*>/)?.[0];
  if (!send) throw new Error("Send not rendered");
  return send;
}

test("in a chat, Send stays a round 44 px target while Pause shares the row", () => {
  const send = renderSend({ singleActionRow: true, stopAction: <button type="button">Pause</button> });
  expect(send).toContain("size-11!");
  // The narrow-phone Pause rule paints after size-11! and would squeeze Send into a 36×44 oval.
  expect(send).not.toContain("max-[413px]:w-9!");
});

test("outside a chat, Send beside Pause keeps its narrow-phone round arrow", () => {
  const send = renderSend({ stopAction: <button type="button">Pause</button> });
  expect(send).toContain("max-[413px]:w-9!");
  expect(send).not.toContain("size-11!");
});
