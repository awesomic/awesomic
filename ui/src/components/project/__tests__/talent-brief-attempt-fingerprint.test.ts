import { describe, expect, test } from "bun:test";
import type { ComposerExploreAttachment } from "../../../stores/composer-attachment-store";
import type { PromptAttachmentDraft } from "../../prompt/ImageAttachmentControl";
import type { PromptDocument } from "../../prompt/prompt-document";
import { buildTalentBriefAttemptFingerprint } from "../talent-brief-attempt-fingerprint";

const document: PromptDocument = {
  text: "Animate the logo",
  atoms: [{ id: "atom-1", insertAt: 0 }],
};

const baseInput = {
  responsibility: "human" as const,
  pinnedTaskTypeId: "12866",
  preferredTalentId: null as string | null,
  projectId: "project-1",
  submittedDocument: document,
  provider: "anthropic",
  trendItemId: null,
  model: "claude-opus-5",
  reasoningEffort: "high" as const,
  imageModel: "google/gemini-3-pro-image" as const,
  promptAttachments: [] as PromptAttachmentDraft[],
};

describe("buildTalentBriefAttemptFingerprint", () => {
  test("serializes every submitted input, including the pinned task type and Best match as null", () => {
    const parsed = JSON.parse(buildTalentBriefAttemptFingerprint(baseInput));

    expect(parsed).toEqual({
      responsibility: "human",
      pinnedTaskTypeId: "12866",
      preferredTalentId: null,
      teammateId: null,
      projectId: "project-1",
      body: "Animate the logo",
      provider: "anthropic",
      trendItemId: null,
      model: "claude-opus-5",
      reasoningEffort: "high",
      imageModel: "google/gemini-3-pro-image",
      atoms: [{ id: "atom-1", insertAt: 0 }],
      drafts: [],
      explore: [],
      workItemId: null,
    });
  });

  // The composer compares the raw string against the previous attempt, so the serialized field
  // order is part of the contract and not just an implementation detail. This pins it: a
  // reordering must be a deliberate, reviewed change, not a silent drift.
  test("a different teammate is a different attempt", () => {
    expect(buildTalentBriefAttemptFingerprint({ ...baseInput, teammateId: "user-2" })).not.toBe(
      buildTalentBriefAttemptFingerprint({ ...baseInput, teammateId: "user-3" }),
    );
  });

  test("pins the exact serialized order of the fingerprint fields", () => {
    expect(buildTalentBriefAttemptFingerprint(baseInput)).toBe(
      '{"responsibility":"human","pinnedTaskTypeId":"12866","preferredTalentId":null,"teammateId":null,"projectId":"project-1",' +
        '"body":"Animate the logo","provider":"anthropic","trendItemId":null,' +
        '"model":"claude-opus-5","reasoningEffort":"high",' +
        '"imageModel":"google/gemini-3-pro-image",' +
        '"atoms":[{"id":"atom-1","insertAt":0}],"drafts":[],"explore":[],"workItemId":null}',
    );
  });

  // The work item reaches the worker with the create: two work items must never share a create key.
  test("another work item is a different attempt", () => {
    expect(buildTalentBriefAttemptFingerprint({ ...baseInput, workItemId: "wi-1" })).not.toBe(
      buildTalentBriefAttemptFingerprint({ ...baseInput, workItemId: "wi-2" }),
    );
    expect(buildTalentBriefAttemptFingerprint({ ...baseInput, workItemId: "wi-1" })).not.toBe(
      buildTalentBriefAttemptFingerprint(baseInput),
    );
  });

  test("a changed task-type pin is a different attempt, so the composer mints a new create key", () => {
    const pinned = buildTalentBriefAttemptFingerprint(baseInput);
    const repinned = buildTalentBriefAttemptFingerprint({
      ...baseInput,
      pinnedTaskTypeId: "12867",
    });

    expect(repinned).not.toBe(pinned);
  });

  test("a changed talent is a different attempt, and Best match differs from any talent", () => {
    const bestMatch = buildTalentBriefAttemptFingerprint(baseInput);
    const maria = buildTalentBriefAttemptFingerprint({ ...baseInput, preferredTalentId: "4821" });
    const joao = buildTalentBriefAttemptFingerprint({ ...baseInput, preferredTalentId: "4822" });

    expect(JSON.parse(maria).preferredTalentId).toBe("4821");
    expect(maria).not.toBe(bestMatch);
    expect(joao).not.toBe(maria);
  });

  test("identical inputs produce an identical fingerprint so a retry reuses the create key", () => {
    expect(buildTalentBriefAttemptFingerprint(baseInput)).toBe(buildTalentBriefAttemptFingerprint({ ...baseInput }));
  });

  test("editing the body or clearing the pin both start a new attempt", () => {
    const original = buildTalentBriefAttemptFingerprint(baseInput);

    expect(
      buildTalentBriefAttemptFingerprint({
        ...baseInput,
        submittedDocument: { ...document, text: "Animate the logo twice" },
      }),
    ).not.toBe(original);
    expect(buildTalentBriefAttemptFingerprint({ ...baseInput, pinnedTaskTypeId: null })).not.toBe(original);
  });

  test("an added upload changes the fingerprint through its identity, not its name", () => {
    const withUpload = (file: File): string =>
      buildTalentBriefAttemptFingerprint({
        ...baseInput,
        promptAttachments: [{ id: "draft-1", file } as unknown as PromptAttachmentDraft],
      });
    const first = withUpload(new File(["a"], "logo.png", { type: "image/png" }));
    const sameBytesAgain = withUpload(new File(["a"], "logo.png", { type: "image/png" }));

    // Distinct File objects get distinct identities, so a retry of the same draft is a new upload.
    expect(sameBytesAgain).not.toBe(first);
    expect(JSON.parse(first).drafts[0]).toMatchObject({
      id: "draft-1",
      name: "logo.png",
      sourceType: "image/png",
      maskSize: null,
      revision: 0,
      fileId: null,
    });
  });

  test("an added Explore chip is a different attempt, so the composer mints a new create key", () => {
    const chip = {
      kind: "skill",
      ref: "launch-email",
      title: "Launch email",
      preview: { kind: "none", url: null, poster: null },
      meta: {},
    } as ComposerExploreAttachment;

    expect(buildTalentBriefAttemptFingerprint({ ...baseInput, explore: [chip] })).not.toBe(
      buildTalentBriefAttemptFingerprint(baseInput),
    );
  });
});
