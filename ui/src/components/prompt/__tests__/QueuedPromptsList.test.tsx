import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { TooltipProvider } from "../../ui";
import { type QueuedPrompt, QueuedPromptsList } from "../QueuedPromptsList";

const USER_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

function queued(content: string): QueuedPrompt {
  return {
    id: "q1",
    content,
    skillIds: [],
    skillPlacements: [],
    appIds: [],
    attachments: [],
    artifactContext: null,
    videoContext: null,
  };
}

describe("QueuedPromptsList", () => {
  // The queue holds wire text; its editor shows `@Name` and the owner re-serializes edits.
  test("edits a queued message in its plain @Name form, never as a raw mention token", () => {
    const html = renderToString(
      <TooltipProvider>
        <QueuedPromptsList
          serverQueuedPrompts={[{ id: "s1", content: `held for [@Ann](/u/${USER_ID})` }]}
          queuedPrompts={[queued(`ask [@Ann](/u/${USER_ID}) next`)]}
          disabled={false}
          sendingQueuedId={null}
          onEdit={() => {}}
          onRemoveAttachment={() => {}}
          onDelete={() => {}}
        />
      </TooltipProvider>,
    );

    expect(html).toContain("ask @Ann next");
    expect(html).toContain("held for @Ann");
    expect(html).not.toContain("](/u/");
  });
});
