import { afterAll, describe, expect, mock, test } from "bun:test";
import { renderToString } from "react-dom/server";
import type { ComposerExploreAttachment } from "../../../stores/composer-attachment-store";

// Runs in its own process in the per-file UI sweep: its module mocks would otherwise replace
// ComposerSkillChip and UnconnectedChipRow for every sibling suite in the same `bun test` run.
mock.module(new URL("../../connect/ComposerConnectDialogHost.tsx", import.meta.url).pathname, () => ({
  ComposerConnectDialogHost: () => null,
}));
mock.module(new URL("../AppChip.tsx", import.meta.url).pathname, () => ({ ComposerAppChip: () => null }));
mock.module(new URL("../ComposerSkillChip.tsx", import.meta.url).pathname, () => ({ ComposerSkillChip: () => null }));
mock.module(new URL("../ImageAttachmentControl.tsx", import.meta.url).pathname, () => ({
  ExploreAttachmentAtom: () => <span data-explore-chip />,
}));
mock.module(new URL("../PromptAttachmentPreviewDialog.tsx", import.meta.url).pathname, () => ({
  ExploreAttachmentPreviewDialog: () => null,
}));
mock.module(new URL("../UnconnectedChipRow.tsx", import.meta.url).pathname, () => ({
  UnconnectedChipRow: ({ attachment }: { attachment: ComposerExploreAttachment }) => (
    <div data-connect-row={attachment.ref}>{attachment.title} isn't connected yet</div>
  ),
}));

const { ComposerChipRow } = await import("../ComposerChipRow");

afterAll(() => mock.restore());

const app = (connected: boolean): ComposerExploreAttachment => ({
  kind: "app",
  ref: "google_calendar",
  title: "Google Calendar",
  preview: { kind: "logo", url: "/calendar.svg", poster: null },
  meta: { connected },
});

describe("ComposerChipRow app readiness", () => {
  test("shows one inline connect row only while the app is unconnected", () => {
    const blocked = renderToString(<ComposerChipRow explore={[app(false)]} onRemoveExplore={() => {}} />);
    const ready = renderToString(<ComposerChipRow explore={[app(true)]} onRemoveExplore={() => {}} />);

    expect(blocked).toContain('data-connect-row="google_calendar"');
    expect(blocked).toContain("isn&#x27;t connected yet");
    expect(ready).not.toContain("data-connect-row");
  });
});
