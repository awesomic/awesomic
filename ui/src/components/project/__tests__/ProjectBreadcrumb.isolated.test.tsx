import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";

const passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;

mock.module("@/components/ui", () => ({
  Breadcrumb: passthrough,
  BreadcrumbItem: passthrough,
  BreadcrumbLink: passthrough,
  BreadcrumbList: passthrough,
  BreadcrumbPage: ({ children }: { children?: ReactNode }) => <span data-crumb="page">{children}</span>,
  BreadcrumbSeparator: () => <i data-sep="" />,
}));
mock.module("react-router-dom", () => ({
  Link: ({ children, to }: { children?: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));
mock.module("@/components/project/editable-breadcrumb-name", () => ({
  EditableBreadcrumbName: ({ value, href }: { value: string; href?: string }) => (
    <span data-name={value} data-href={href ?? ""} />
  ),
}));

const { ProjectBreadcrumb } = await import("../ProjectBreadcrumb");

type Props = Parameters<typeof ProjectBreadcrumb>[0];

const folder = (label: string) =>
  ({
    kind: "real_folder",
    label,
    location: { projectId: "p1", realFolderId: label, virtualPath: [] },
  }) as unknown as Props["folderCrumbs"][number];

function render(overrides: Partial<Props> = {}): string {
  return renderToString(
    <ProjectBreadcrumb
      projectId="p1"
      projectName="Awesomic prod"
      canRename
      mode="chats"
      folderCrumbs={[]}
      renameRequest={0}
      onRename={() => {}}
      onOpenFilesRoot={() => {}}
      onOpenFolder={() => {}}
      {...overrides}
    />,
  ).replaceAll("<!-- -->", "");
}

describe("ProjectBreadcrumb", () => {
  test("Chats is the project's own page: no view crumb, and the name is the last crumb", () => {
    const html = render();
    expect(html).toContain('data-name="Awesomic prod"');
    expect(html).toContain('data-href=""');
    expect(html).not.toContain('data-crumb="page"');
  });

  test("another view follows the name, and the name leads back to Chats", () => {
    for (const [mode, label] of [
      ["files", "Files"],
      ["settings", "Settings"],
      ["skills", "Skills"],
      ["server", "Server"],
    ] as const) {
      const html = render({ mode });
      expect(html).toContain('data-href="/projects/p1"');
      expect(html).toContain(`<span data-crumb="page">${label}</span>`);
    }
  });

  test("inside Files the view crumb returns to the root and the open folder is the last crumb", () => {
    const html = render({ mode: "files", folderCrumbs: [folder("Brand"), folder("Logos")] });
    expect(html).toContain('<a href="/projects/p1/files">Files</a>');
    expect(html).toContain('<a href="/projects/p1/files">Brand</a>');
    expect(html).toContain('<span data-crumb="page">Logos</span>');
  });

  test("a loading project shows a placeholder, not an editable name", () => {
    const html = render({ projectName: null });
    expect(html).toContain("Loading project…");
    expect(html).not.toContain("data-name");
  });
});
