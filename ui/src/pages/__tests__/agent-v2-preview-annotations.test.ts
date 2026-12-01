import { describe, expect, test } from "bun:test";
import { type AgentV2PreviewAnnotationsInput, agentV2PreviewAnnotations } from "../agent-v2-preview-annotations";

const base: AgentV2PreviewAnnotationsInput = {
  taskId: "task-1",
  activePreviewPath: "index.html",
  companionPreviewPath: null,
  isCommentMode: true,
  isEditMode: false,
  readOnly: false,
  ownsEditSession: true,
  artifactVersion: 2,
  canSendToChat: true,
};

describe("agentV2PreviewAnnotations", () => {
  test("an HTML page takes pins and the editor", () => {
    expect(agentV2PreviewAnnotations(base)).toEqual({
      commentable: true,
      comment: {
        taskId: "task-1",
        targetPath: "index.html",
        interactive: true,
        artifactVersion: 2,
        canSendToChat: true,
      },
      edit: null,
      panelTargetPath: "index.html",
    });
    expect(agentV2PreviewAnnotations({ ...base, isEditMode: true })).toMatchObject({
      comment: null,
      edit: { interactive: true },
    });
  });

  test("only the pane that owns the edit session gets the editor", () => {
    expect(agentV2PreviewAnnotations({ ...base, isEditMode: true, ownsEditSession: false })).toMatchObject({
      comment: null,
      edit: null,
    });
  });

  test("a Markdown document takes comments but never the visual editor", () => {
    const markdown = agentV2PreviewAnnotations({ ...base, activePreviewPath: "docs/plan.md", isEditMode: true });
    expect(markdown).toMatchObject({ commentable: true, comment: null, edit: null });
    expect(agentV2PreviewAnnotations({ ...base, activePreviewPath: "docs/plan.md" }).comment).toMatchObject({
      targetPath: "docs/plan.md",
    });
  });

  test("other files, old versions and archived sessions take none", () => {
    expect(agentV2PreviewAnnotations({ ...base, activePreviewPath: "hero.png" })).toMatchObject({
      commentable: false,
      comment: null,
      edit: null,
    });
    expect(agentV2PreviewAnnotations({ ...base, activePreviewPath: null }).commentable).toBe(false);
    expect(agentV2PreviewAnnotations({ ...base, readOnly: true })).toMatchObject({ commentable: true, comment: null });
  });

  test("the Comments panel lists the companion pane's file when one shows", () => {
    expect(agentV2PreviewAnnotations({ ...base, companionPreviewPath: "about.html" }).panelTargetPath).toBe(
      "about.html",
    );
  });
});
