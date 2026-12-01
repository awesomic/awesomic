import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Project } from "../../api/projects";
import * as projectsApi from "../../api/projects";
import { useProjectStore } from "../../stores/project-store";
import { useProjectById, useProjectLookup } from "../use-project-by-id";

const originalState = useProjectStore.getState();

function project(id: string, name: string): Project {
  return { id, name, currentUserCanEdit: true } as Project;
}

async function projectFor(projectId: string | null): Promise<Project | null> {
  let result: Project | null = null;
  function Probe() {
    result = useProjectById(projectId);
    return null;
  }
  const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => root.render(<Probe />));
  await act(async () => root.unmount());
  return result;
}

afterEach(() => useProjectStore.setState(originalState, true));

describe("useProjectById", () => {
  test("a project in the team list is used as is, without a request", async () => {
    const getProject = spyOn(projectsApi, "getProject");
    useProjectStore.setState({ projects: [project("p1", "Team project")] });
    try {
      expect((await projectFor("p1"))?.name).toBe("Team project");
      expect(getProject).not.toHaveBeenCalled();
    } finally {
      getProject.mockRestore();
    }
  });

  test("a project shared from another team is read by id", async () => {
    const getProject = spyOn(projectsApi, "getProject").mockResolvedValue({
      project: project("shared", "Client project"),
      stats: {} as never,
      activity: [],
    });
    useProjectStore.setState({ projects: [] });
    try {
      expect((await projectFor("shared"))?.name).toBe("Client project");
      expect(getProject).toHaveBeenCalledWith("shared");
    } finally {
      getProject.mockRestore();
    }
  });

  test("a project the viewer cannot read stays unknown", async () => {
    const getProject = spyOn(projectsApi, "getProject").mockRejectedValue(new Error("project not found"));
    useProjectStore.setState({ projects: [] });
    try {
      expect(await projectFor("gone")).toBeNull();
    } finally {
      getProject.mockRestore();
    }
  });

  test("a failed read is settled, and a new read of the same id starts unsettled", async () => {
    const getProject = spyOn(projectsApi, "getProject").mockRejectedValue(new Error("project not found"));
    useProjectStore.setState({ projects: [] });
    let lookup: ReturnType<typeof useProjectLookup> | null = null;
    function Probe({ projectId }: { projectId: string | null }) {
      lookup = useProjectLookup(projectId);
      return null;
    }
    const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
    const root = createRoot(document.getElementById("root") as unknown as HTMLElement);
    try {
      await act(async () => root.render(<Probe projectId="gone" />));
      expect(lookup).toEqual({ project: null, settled: true });

      getProject.mockImplementation(() => new Promise(() => {}));
      await act(async () => root.render(<Probe projectId={null} />));
      await act(async () => root.render(<Probe projectId="gone" />));
      expect(lookup).toEqual({ project: null, settled: false });
    } finally {
      await act(async () => root.unmount());
      getProject.mockRestore();
    }
  });
});
