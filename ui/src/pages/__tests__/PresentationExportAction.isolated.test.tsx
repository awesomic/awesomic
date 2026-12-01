import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ApiError } from "../../api/client";

// Runs in its own process in the per-file UI sweep because Bun's module mocks are
// process-global and these client/UI mocks must not affect unrelated test files.
mock.module("@/api/client", () => ({ ApiError }));
mock.module("@/api/exports", () => ({
  downloadAgentSessionPresentation: async () => ({ filename: "Presentation.pptx", sizeBytes: 1 }),
}));
const { usePresentationExport } = await import("../PresentationExportAction");
type ExportProps = Parameters<typeof usePresentationExport>[0];

// Minimal host for the hook: one button carrying the hook's label and disabled state.
function ExportHost(props: ExportProps) {
  const pptx = usePresentationExport(props);
  if (!pptx.available) return null;
  return <button type="button" aria-label={pptx.label} disabled={pptx.disabled} onClick={() => void pptx.run()} />;
}

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as typeof HTMLElement;
  container = document.getElementById("root") as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
});

function props(overrides: Partial<ExportProps> = {}) {
  return {
    sessionId: SESSION_ID,
    bundleRoot: "decks/launch",
    activeBundleRoot: "decks/launch",
    orderedPaths: ["decks/launch/slides/slide-01/index.html"],
    sourceKey: "source-a",
    fallbackFilename: "Launch.pptx",
    generating: false,
    reorderSaving: false,
    viewingHistory: false,
    viewingArchivedSession: false,
    onAccessLoss: () => false,
    download: async () => ({ filename: "Launch.pptx", sizeBytes: 123 }),
    ...overrides,
  };
}

async function render(overrides: Partial<ExportProps> = {}) {
  await act(async () => root.render(<ExportHost {...props(overrides)} />));
  return container.querySelector("button");
}

describe("usePresentationExport", () => {
  it("stays hidden without an eligible persisted slide bundle", async () => {
    expect(await render({ sessionId: null })).toBeNull();
    expect(await render({ orderedPaths: [] })).toBeNull();
    expect(await render({ activeBundleRoot: "decks/other" })).toBeNull();
  });

  it("locks duplicate clicks immediately and reports success", async () => {
    let resolve!: (value: { filename: string; sizeBytes: number }) => void;
    let calls = 0;
    const download = () => {
      calls += 1;
      return new Promise<{ filename: string; sizeBytes: number }>((done) => (resolve = done));
    };
    const button = await render({ download });
    await act(async () => {
      button?.click();
      button?.click();
    });
    expect(calls).toBe(1);
    expect(button?.getAttribute("aria-label")).toBe("Generating PowerPoint");
    await act(async () => resolve({ filename: "Deck.pptx", sizeBytes: 456 }));
    expect(button?.getAttribute("aria-label")).toContain("Downloaded Deck.pptx");
  });

  it("maps access loss, unavailable source, and retryable failures", async () => {
    let accessLoss = 0;
    const permission = await render({
      onAccessLoss: () => {
        accessLoss += 1;
        return true;
      },
      download: async () => {
        throw new ApiError({ status: 403 });
      },
    });
    await act(async () => permission?.click());
    expect(accessLoss).toBe(1);
    expect(permission?.hasAttribute("disabled")).toBe(true);
    expect(permission?.getAttribute("aria-label")).toContain("permission");

    const unavailable = await render({
      sourceKey: "source-b",
      download: async () => {
        throw new ApiError({ status: 422 });
      },
    });
    await act(async () => unavailable?.click());
    expect(unavailable?.hasAttribute("disabled")).toBe(true);
    expect(unavailable?.getAttribute("aria-label")).toContain("unavailable");

    let retries = 0;
    const retry = await render({
      sourceKey: "source-c",
      download: async () => {
        retries += 1;
        throw new ApiError({ status: 503 });
      },
    });
    await act(async () => retry?.click());
    expect(retry?.hasAttribute("disabled")).toBe(false);
    expect(retry?.getAttribute("aria-label")).toContain("Retry");
    await act(async () => retry?.click());
    expect(retries).toBe(2);
  });

  it("resets stale terminal state when the source changes and disables during unsafe states", async () => {
    const button = await render();
    await act(async () => button?.click());
    expect(button?.getAttribute("aria-label")).toContain("Downloaded");
    await render({ sourceKey: "source-next" });
    expect(container.querySelector("button")?.getAttribute("aria-label")).toBe("Download PowerPoint");
    expect((await render({ generating: true }))?.hasAttribute("disabled")).toBe(true);
    expect((await render({ reorderSaving: true }))?.hasAttribute("disabled")).toBe(true);
    expect((await render({ viewingHistory: true }))?.hasAttribute("disabled")).toBe(true);
    expect((await render({ viewingArchivedSession: true }))?.hasAttribute("disabled")).toBe(true);
  });

  it("aborts an in-flight download when the persisted source changes and ignores its stale result", async () => {
    let resolve!: (value: { filename: string; sizeBytes: number }) => void;
    let observedSignal: AbortSignal | undefined;
    const download = (args: { signal?: AbortSignal }) => {
      observedSignal = args.signal;
      return new Promise<{ filename: string; sizeBytes: number }>((done) => (resolve = done));
    };
    const button = await render({ download });
    await act(async () => button?.click());
    expect(observedSignal?.aborted).toBe(false);

    await render({ sourceKey: "source-next", download });
    expect(observedSignal?.aborted).toBe(true);
    expect(container.querySelector("button")?.getAttribute("aria-label")).toBe("Download PowerPoint");

    await act(async () => resolve({ filename: "Stale.pptx", sizeBytes: 999 }));
    expect(container.querySelector("button")?.getAttribute("aria-label")).toBe("Download PowerPoint");
  });
});
