import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

const requestedModels: string[] = [];
const worksByModel: Record<string, Array<{ id: string; title: string; thumbnailUrl: string | null }>> = {
  "agent-with-works": [
    { id: "t-1", title: "Landing one", thumbnailUrl: null },
    { id: "t-2", title: "Landing two", thumbnailUrl: null },
    { id: "t-3", title: "Landing three", thumbnailUrl: null },
  ],
};

mock.module("@/api/gallery", () => ({
  fetchPublished: async ({ model }: { model: string }) => {
    requestedModels.push(model);
    const items = worksByModel[model] ?? [];
    return { items, total: items.length };
  },
}));
mock.module("@/lib/explore-agents", () => ({
  buildExploreAgentGroups: () => [
    {
      provider: "claude",
      label: "Claude",
      agents: [
        {
          id: "agent-with-works",
          title: "Works Agent",
          description: "Builds landing pages",
          provider: "claude",
          providerLabel: "Claude",
          href: "/explore/agents/agent-with-works",
        },
        {
          id: "agent-empty",
          title: "Empty Agent",
          description: "Nothing shared yet",
          provider: "claude",
          providerLabel: "Claude",
          href: "/explore/agents/agent-empty",
        },
      ],
    },
  ],
}));
mock.module("@/hooks/use-team-model-allowlist", () => ({ useTeamModelAllowlist: () => null }));

const { ExploreAgents } = await import("../ExploreAgents");

let root: Root | null = null;
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
});

async function renderAgents(query = ""): Promise<HTMLElement> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/explore?type=agents"]}>
        <ExploreAgents query={query} />
      </MemoryRouter>,
    );
    for (let tick = 0; tick < 4; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

function block(container: HTMLElement, title: string): Element {
  const found = [...container.querySelectorAll("[data-testid='explore-model-block']")].find((element) =>
    element.textContent?.includes(title),
  );
  if (!found) throw new Error(`missing block ${title}`);
  return found;
}

describe("ExploreAgents", () => {
  test("an agent block shows up to three trends made with it, each opening the trend", async () => {
    const container = await renderAgents();
    const links = [...block(container, "Works Agent").querySelectorAll("a")].map((link) => link.getAttribute("href"));

    expect(requestedModels).toContain("agent-with-works");
    expect(links).toEqual(["/explore/p/t-1", "/explore/p/t-2", "/explore/p/t-3"]);
  });

  test("an agent with no works keeps its block without thumbnails", async () => {
    const container = await renderAgents();
    const empty = block(container, "Empty Agent");

    expect(empty.querySelectorAll("a")).toHaveLength(0);
    expect(empty.querySelector("[role='status']")).toBeNull();
    expect(empty.textContent).toContain("Details");
  });

  test("image and video models are listed under Models and filtered by search", async () => {
    const container = await renderAgents();
    expect(container.querySelector("#explore-agent-models")?.textContent).toBe("Models");

    const filtered = await renderAgents("works agent");
    expect(filtered.querySelector("#explore-agent-models")).toBeNull();
    expect(filtered.textContent).toContain("Works Agent");
  });
});
