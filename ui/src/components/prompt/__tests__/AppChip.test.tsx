import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { AppChip, appScopeLabel, type ComposerApp, ComposerAppChip } from "../AppChip";

const linear: ComposerApp = {
  installationId: "inst-linear",
  slug: "linear",
  displayName: "Linear",
  scopeType: "project",
};

describe("appScopeLabel", () => {
  test("names every availability scope in plain words", () => {
    expect(appScopeLabel("user")).toBe("Just me");
    expect(appScopeLabel("project")).toBe("Project");
    expect(appScopeLabel("team")).toBe("Team");
    expect(appScopeLabel("task")).toBe("This chat");
    expect(appScopeLabel("prompt")).toBe("This prompt");
    expect(appScopeLabel("agent")).toBe("Agent");
  });
});

describe("ComposerAppChip", () => {
  test("shows the app name, its scope, and a labelled remove control", () => {
    const html = renderToString(<ComposerAppChip app={linear} onRemove={() => {}} />);

    expect(html).toContain("Linear");
    expect(html).toContain("Linear · Project");
    expect(html).toContain('aria-label="Remove Linear"');
  });

  test("removes only the chip that was clicked", async () => {
    const { document, window } = parseHTML('<div id="root"></div>');
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      MouseEvent: window.MouseEvent,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    const root = createRoot(container);
    const removed: string[] = [];

    await act(async () =>
      root.render(
        <>
          <ComposerAppChip app={linear} onRemove={() => removed.push(linear.installationId)} />
          <ComposerAppChip
            app={{ ...linear, installationId: "inst-stripe", slug: "stripe", displayName: "Stripe" }}
            onRemove={() => removed.push("inst-stripe")}
          />
        </>,
      ),
    );
    const removeStripe = container.querySelector<HTMLElement>('[aria-label="Remove Stripe"]');
    if (!removeStripe) throw new Error("missing remove control");
    await act(async () => {
      removeStripe.dispatchEvent(new window.Event("click", { bubbles: true }));
    });

    expect(removed).toEqual(["inst-stripe"]);
    await act(async () => root.unmount());
  });
});

describe("AppChip", () => {
  test("renders the sent-message chip with the slug as its title and no remove control", () => {
    const html = renderToString(<AppChip app={{ slug: "linear", displayName: "Linear" }} />);

    expect(html).toContain("Linear");
    expect(html).toContain('title="/linear"');
    expect(html).not.toContain('aria-label="Remove');
  });
});
