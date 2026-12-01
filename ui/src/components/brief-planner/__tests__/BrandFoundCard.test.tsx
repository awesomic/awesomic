import { afterEach, beforeEach, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { BrandFoundCard } from "../BrandFoundCard";

/**
 * The brand card (AWE-244). The card shows the brand the planner found and asks
 * whether to keep it as the team's brand.
 */

const FACTS = {
  name: "Roastery",
  logoUrl: "/api/teams/66666666-6666-4666-8666-666666666666/brand-logo?v=2-bbbbbbbb",
  colors: ["#b45309", "#1c1917"],
  tagline: "Small-batch coffee roasted in Lisbon.",
};

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
  container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

async function render(state: Parameters<typeof BrandFoundCard>[0]["state"]): Promise<void> {
  await act(async () => root?.render(<BrandFoundCard state={state} onConfirm={() => {}} />));
}

test("the found brand shows its name, its logo, its colours and its tagline", async () => {
  await render({ kind: "found", facts: FACTS });

  const text = container?.textContent ?? "";
  expect(text).toContain("Roastery");
  expect(text).toContain("Small-batch coffee roasted in Lisbon.");
  expect(text).toContain("Use this brand");

  // The logo is served from Studio, never from the client's own site.
  const logo = container?.querySelector("img") as HTMLImageElement | null;
  expect(logo?.getAttribute("src")).toBe(FACTS.logoUrl);

  // The colours are shown as swatches.
  const swatches = container?.querySelectorAll("[title]") ?? [];
  expect(swatches.length).toBe(2);
});

test("a saved brand is shown without the action", async () => {
  await render({ kind: "saved", facts: FACTS });
  const text = container?.textContent ?? "";
  expect(text).toContain("Roastery");
  expect(text).toContain("Using your saved brand.");
  expect(text).not.toContain("Use this brand");
});

test("a lookup in flight says so", async () => {
  await render({ kind: "looking" });
  expect(container?.textContent ?? "").toContain("Looking up your site…");
});

test("a site with nothing usable says so, and the planner moved on", async () => {
  await render({ kind: "not_found", reason: null });
  expect(container?.textContent ?? "").toContain("We couldn't find a brand on that site");
});

test("no brand at all shows no card", async () => {
  await render({ kind: "hidden" });
  expect(container?.textContent ?? "").toBe("");
});

test("the card says what happened, so it never says the wrong thing", async () => {
  await render({ kind: "not_found", reason: null });
  expect(container?.textContent ?? "").toContain("We couldn't find a brand on that site");

  await render({ kind: "not_found", reason: "blocked" });
  expect(container?.textContent ?? "").toContain("isn't one we can open");

  await render({ kind: "not_found", reason: "timeout" });
  expect(container?.textContent ?? "").toContain("took too long to answer");

  await render({ kind: "not_found", reason: "error" });
  expect(container?.textContent ?? "").toContain("couldn't reach that site");
});
