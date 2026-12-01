import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const { VideoProductionPanel } = await import("../VideoProductionPanel");

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    SVGElement: window.SVGElement,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

describe("VideoProductionPanel", () => {
  let root: Root | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
  });

  function renderPanel() {
    const dom = setupDom();
    root = dom.root;
    act(() => {
      dom.root.render(
        <VideoProductionPanel
          platform="tiktok"
          aspectRatio="16:9"
          durationTargetSeconds={15}
          durationSeconds={45}
          clipCount={3}
          objective={null}
          brandNotes={null}
          persistedReport={null}
        />,
      );
    });
    return dom.container;
  }

  it("renders the generic production phase labels", () => {
    const container = renderPanel();

    expect(container.textContent).toContain("Research");
    expect(container.textContent).toContain("Scriptwriting");
    expect(container.textContent).toContain("Visual direction");
    expect(container.textContent).toContain("Scene generation");
    expect(container.textContent).toContain("Video assembly");
    expect(container.textContent).toContain("Metadata checks");
  });

  it("runs deterministic local checks and exposes checklist findings", () => {
    const container = renderPanel();
    const button = container.querySelector("button");
    expect(button?.textContent).toContain("Run metadata checks");

    act(() => {
      button?.dispatchEvent(new window.Event("click", { bubbles: true }));
    });

    expect(container.textContent).toContain("Needs work");
    expect(container.textContent).toContain("Hook — first 3 sec");
    expect(container.textContent).toContain("Silent clarity");
    expect(container.textContent).toContain("Platform duration/aspect");
    expect(container.textContent).toContain("Safe zones");
    expect(container.textContent).toContain("Local metadata checks");
    expect(container.textContent).toContain("does not inspect rendered frames or motion");
  });

  it("distinguishes a persisted frame-backed visual review from metadata checks", () => {
    const dom = setupDom();
    root = dom.root;
    const ok = { status: "OK" as const, rationale: "Visible in sampled frames." };
    act(() => {
      dom.root.render(
        <VideoProductionPanel
          platform="tiktok"
          aspectRatio="9:16"
          durationTargetSeconds={10}
          durationSeconds={10}
          clipCount={2}
          objective="Show bouncing text"
          brandNotes="Water background"
          persistedReport={{
            hook: ok,
            messageClarity: ok,
            visualConsistency: ok,
            cta: ok,
            platformCompliance: ok,
            safeZones: ok,
            requiredContent: ok,
            requestedMotion: ok,
            continuity: ok,
            confidence: 0.92,
            overallVerdict: "PASS",
            summary: "The requested content is visible across the cut.",
            reviewMode: "visual",
            evidenceFrames: [0, 2.5, 5, 7.5, 9.96].map((atSeconds) => ({ atSeconds })),
          }}
        />,
      );
    });

    expect(dom.container.textContent).toContain("Visual review");
    expect(dom.container.textContent).toContain("Frame-backed visual review");
    expect(dom.container.textContent).toContain("5 rendered frames were compared");
    expect(dom.container.textContent).toContain("Requested content");
    expect(dom.container.textContent).toContain("Requested motion");
    expect(dom.container.textContent).toContain("Shot continuity");
    expect(dom.container.textContent).toContain("92% confidence");
    expect(dom.container.textContent).not.toContain("does not inspect rendered frames or motion");
  });

  it("labels unverified findings without presenting them as needs-work evidence", () => {
    const dom = setupDom();
    root = dom.root;
    const unverified = { status: "UNVERIFIED" as const, rationale: "Pixels were not inspected." };
    act(() => {
      dom.root.render(
        <VideoProductionPanel
          platform="tiktok"
          aspectRatio="9:16"
          durationTargetSeconds={10}
          durationSeconds={10}
          clipCount={1}
          objective="Show bouncing text"
          brandNotes="Water background"
          persistedReport={{
            hook: unverified,
            messageClarity: unverified,
            visualConsistency: unverified,
            cta: unverified,
            platformCompliance: unverified,
            safeZones: unverified,
            requiredContent: unverified,
            requestedMotion: unverified,
            continuity: unverified,
            confidence: 0,
            overallVerdict: "FAILED",
            summary: "Visual review was unavailable.",
            reviewMode: "unverified",
            evidenceFrames: [],
          }}
        />,
      );
    });

    expect(dom.container.textContent).toContain("Review unavailable");
    expect(dom.container.textContent).toContain("Unverified");
    expect(dom.container.textContent).not.toContain("Needs work");
  });
});
