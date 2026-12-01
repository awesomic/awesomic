import { describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToString } from "react-dom/server";
import type { Project } from "../../../api/projects";
import * as mira from "../../ui";

mock.module("@/components/ui", () => ({
  ...mira,
  AvatarImage: ({ src, alt }: { src?: string; alt?: string }) => <img data-slot="avatar-image" src={src} alt={alt} />,
}));

const { ProjectSharePanel } = await import("../ProjectSharePanel");

const project: Project = {
  id: "00000000-0000-4000-8000-000000000001",
  teamId: "00000000-0000-4000-8000-000000000002",
  name: "Launch",
  slug: "launch",
  description: null,
  visibility: "private",
  defaultAccess: "edit",
  kind: "standard",
  status: "active",
  coverImagePath: null,
  workspaceModelEnabled: true,
  createdBy: "00000000-0000-4000-8000-000000000003",
  createdByName: "Saved Avatar",
  createdAt: "2026-08-18T00:00:00.000Z",
  updatedAt: "2026-08-18T00:00:00.000Z",
  archivedAt: null,
  currentUserRole: "owner",
  currentUserCanEdit: true,
  isFavorite: false,
  collaborators: [
    {
      projectId: "00000000-0000-4000-8000-000000000001",
      userId: "00000000-0000-4000-8000-000000000003",
      name: "Saved Avatar",
      email: "saved@example.test",
      avatarUrl: "/api/users/00000000-0000-4000-8000-000000000003/avatar?v=1",
      role: "owner",
      accessReason: "owner",
    },
    {
      projectId: "00000000-0000-4000-8000-000000000001",
      userId: "00000000-0000-4000-8000-000000000004",
      name: "No Avatar",
      email: "fallback@example.test",
      avatarUrl: null,
      role: "editor",
      accessReason: "direct",
    },
  ],
};

function renderPanel(): Document {
  const html = renderToString(
    <ProjectSharePanel
      mode="chat"
      project={project}
      teamName="Studio"
      teamMembers={[]}
      shareUrl="https://studio.example.test/projects/launch"
      onCopyLink={() => undefined}
      onChangeVisibility={() => undefined}
      onChangeDefaultAccess={() => undefined}
      onAddCollaborator={() => undefined}
      onUpdateCollaborator={() => undefined}
      onDeleteCollaborator={() => undefined}
    />,
  );
  return parseHTML(html).document;
}

describe("ProjectSharePanel collaborator avatars", () => {
  test("renders a saved avatar image with decorative alt text", () => {
    const document = renderPanel();
    const image = document.querySelector('img[src="/api/users/00000000-0000-4000-8000-000000000003/avatar?v=1"]');

    expect(image).not.toBeNull();
    expect(image?.getAttribute("alt")).toBe("");
  });

  test("falls back to collaborator initials when there is no avatar", () => {
    const document = renderPanel();
    const fallbacks = Array.from(document.querySelectorAll('[data-slot="avatar-fallback"]'));

    expect(fallbacks.some((fallback) => fallback.textContent === "NA")).toBe(true);
  });
});
