import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "../../ui/tooltip";
import { RightPanelToolbar } from "../RightPanelToolbar";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

async function render(node: ReactNode): Promise<Document> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(<TooltipProvider>{node}</TooltipProvider>);
    await Promise.resolve();
  });
  return document as unknown as Document;
}

describe("RightPanelToolbar as an inner tab of a split", () => {
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
  });

  test("a panel with only a title and a close button draws no bar: the tab names it and closes the split", async () => {
    const document = await render(<RightPanelToolbar title="Settings" onHide={() => {}} inInnerTabs />);
    expect(document.body.textContent).toBe("");
  });

  test("a panel with its own controls keeps them, without the title or the hide button", async () => {
    const document = await render(
      <RightPanelToolbar
        title="Preview"
        onHide={() => {}}
        inInnerTabs
        afterTitle={<button type="button">Desktop</button>}
        actions={<button type="button">Share</button>}
      />,
    );
    expect(document.body.textContent).toContain("Desktop");
    expect(document.body.textContent).toContain("Share");
    expect(document.body.textContent).not.toContain("Preview");
    expect(document.querySelector("[aria-label='Hide panel']")).toBeNull();
  });

  test("a folder trail is navigation, so it stays", async () => {
    const document = await render(
      <RightPanelToolbar title="Files" onHide={() => {}} inInnerTabs titleNode={<span>Files / Email sequence</span>} />,
    );
    expect(document.body.textContent).toContain("Email sequence");
  });

  test("outside a split of inner tabs the title and the hide button are there as before", async () => {
    const document = await render(<RightPanelToolbar title="Settings" onHide={() => {}} />);
    expect(document.body.textContent).toContain("Settings");
    expect(document.querySelector("[aria-label='Hide panel']")).not.toBeNull();
  });
});
