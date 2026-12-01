import { describe, expect, test } from "bun:test";
import type { ComposerApp } from "../AppChip";
import {
  type ComposerContent,
  composerWithCancelledFollowUps,
  type FollowUpComposerSnapshot,
  prependCancelledFollowUps,
} from "../follow-up-restore";
import type { PromptAttachmentDraft } from "../ImageAttachmentControl";
import type { SelectedPromptSkill } from "../use-composer-skills";

const skill = (id: string, insertAt: number) => ({ skill: { id }, insertAt }) as unknown as SelectedPromptSkill;
const app = (installationId: string) => ({ installationId }) as unknown as ComposerApp;

function content(
  text: string,
  atoms: Array<{ id: string; insertAt: number }> = [],
  skills: SelectedPromptSkill[] = [],
  apps: ComposerApp[] = [],
): ComposerContent {
  return { document: { text, atoms }, selection: { skills, apps } };
}

describe("prependCancelledFollowUps", () => {
  test("restores a single follow-up exactly into an empty composer", () => {
    const followUp = content("Use this brief", [{ id: "a1", insertAt: 14 }], [skill("s1", 3)], [app("linear")]);

    expect(prependCancelledFollowUps(content(""), [followUp])).toEqual(followUp);
  });

  test("puts follow-ups first in sending order, a blank line apart, and shifts what the composer held", () => {
    const restored = prependCancelledFollowUps(
      content("draft", [{ id: "current", insertAt: 5 }], [skill("s-current", 0)], [app("github")]),
      [content("one", [{ id: "a1", insertAt: 3 }]), content("two", [], [skill("s2", 1)], [app("linear")])],
    );

    expect(restored.document.text).toBe("one\n\ntwo\n\ndraft");
    expect(restored.document.atoms).toEqual([
      { id: "a1", insertAt: 3 },
      { id: "current", insertAt: 15 },
    ]);
    expect(restored.selection.skills).toEqual([skill("s2", 6), skill("s-current", 10)]);
    expect(restored.selection.apps).toEqual([app("linear"), app("github")]);
  });

  test("keeps a skill or app selected on both sides once", () => {
    const restored = prependCancelledFollowUps(content("draft", [], [skill("s1", 0)], [app("linear")]), [
      content("again", [], [skill("s1", 0)], [app("linear")]),
    ]);

    expect(restored.selection.skills).toEqual([skill("s1", 0)]);
    expect(restored.selection.apps).toEqual([app("linear")]);
  });

  test("adds no separator around an attachment-only follow-up", () => {
    const restored = prependCancelledFollowUps(content("draft"), [content("", [{ id: "a1", insertAt: 0 }])]);

    expect(restored.document).toEqual({ text: "draft", atoms: [{ id: "a1", insertAt: 0 }] });
  });
});

describe("composerWithCancelledFollowUps", () => {
  test("returns the text of a follow-up that kept no composer snapshot", () => {
    const appended: PromptAttachmentDraft[][] = [];
    const restored = composerWithCancelledFollowUps(content(""), [{ content: "hello" }], (drafts) => {
      appended.push(drafts);
      return drafts;
    });

    expect(restored).toEqual({ ...content("hello"), mentions: [] });
    expect(appended).toEqual([[]]);
  });

  test("brings a text-only follow-up's mention tokens back as @Name with their mentions", () => {
    const userId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    const restored = composerWithCancelledFollowUps(
      content("draft"),
      [{ content: `ask [@Ann](/u/${userId}) now` }],
      (drafts) => drafts,
    );

    expect(restored.document.text).toBe("ask @Ann now\n\ndraft");
    expect(restored.mentions).toEqual([{ kind: "person", id: userId, name: "Ann" }]);
  });

  test("keeps a snapshot's mentions still in its text, then the composer's own", () => {
    const ann = { kind: "person", id: "7c9e6679-7425-40de-944b-e07fc1f90ae7", name: "Ann" } as const;
    const gone = { kind: "person", id: "16fd2706-8baf-433b-82eb-8c7fada847da", name: "Bob" } as const;
    const site = { kind: "project", id: "0f8fad5b-d9cb-469f-a165-70867728950e", name: "Site" } as const;
    const snapshot: FollowUpComposerSnapshot = { ...content("ping @Ann"), attachments: [], mentions: [ann, gone] };

    const restored = composerWithCancelledFollowUps(
      content("and @Site"),
      [{ content: "ignored when a snapshot exists", composer: snapshot }],
      (drafts) => drafts,
      [site],
    );

    expect(restored.document.text).toBe("ping @Ann\n\nand @Site");
    expect(restored.mentions).toEqual([ann, site]);
  });

  test("re-adds attachment drafts with fresh previews and drops a refused one from the document", () => {
    const file = new File(["png"], "shot.png", { type: "image/png" });
    const kept: PromptAttachmentDraft = { id: "kept", file, previewUrl: "blob:revoked", maskFile: null };
    const refused: PromptAttachmentDraft = { id: "refused", file, previewUrl: null, maskFile: null };
    const snapshot: FollowUpComposerSnapshot = {
      ...content("Look", [
        { id: "kept", insertAt: 4 },
        { id: "refused", insertAt: 4 },
      ]),
      attachments: [kept, refused],
    };
    let offered: PromptAttachmentDraft[] = [];

    const restored = composerWithCancelledFollowUps(
      content(""),
      [{ content: "Look", composer: snapshot }],
      (drafts) => {
        offered = drafts;
        return drafts.slice(0, 1);
      },
    );

    expect(offered.map((draft) => draft.id)).toEqual(["kept", "refused"]);
    expect(offered[0]?.previewUrl).not.toBe("blob:revoked");
    expect(offered[0]?.previewUrl).toStartWith("blob:");
    expect(offered[1]?.previewUrl).toBeNull();
    expect(restored.document).toEqual({ text: "Look", atoms: [{ id: "kept", insertAt: 4 }] });
  });
});
