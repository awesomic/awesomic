import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
Object.assign(globalThis, { document: dom.document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
const { useExploreTaskTypePin } = await import("../use-explore-task-type-pin");

type Catalog = readonly { id: string; slug: string | null }[] | undefined;
const CATALOG: Catalog = [
  { id: "11", slug: "website-app" },
  { id: "13", slug: "mobile-app" },
];

let root: Root | null = null;
let pins: string[] = [];
const pin = (taskTypeId: string) => {
  pins.push(taskTypeId);
};

function Probe({ slug, taskTypes }: { slug: string | null; taskTypes: Catalog }) {
  useExploreTaskTypePin({ taskTypeSlug: slug, taskTypes, pin });
  return null;
}

async function render(slug: string | null, taskTypes: Catalog) {
  if (!root) root = createRoot(dom.document.getElementById("root") as unknown as HTMLElement);
  await act(async () => root?.render(<Probe slug={slug} taskTypes={taskTypes} />));
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  pins = [];
});

describe("useExploreTaskTypePin", () => {
  test("pins the linked type once the catalog arrives", async () => {
    await render("mobile-app", undefined);
    expect(pins).toEqual([]);
    await render("mobile-app", CATALOG);
    expect(pins).toEqual(["13"]);
  });

  test("pins only once: a later catalog read never overrides the person's choice", async () => {
    await render("mobile-app", CATALOG);
    await render("mobile-app", [...(CATALOG ?? [])]);
    expect(pins).toEqual(["13"]);
  });

  test("a slug the catalog lacks, or no slug, pins nothing", async () => {
    await render("print-packing", CATALOG);
    await render(null, CATALOG);
    expect(pins).toEqual([]);
  });
});
