import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { ContextCompactionReceipt } from "../ContextCompactionReceipt";

const receipt = {
  boundarySeq: 10,
  summary: "Decisions: keep the current architecture. Next: validate the UI.",
  trigger: "manual" as const,
  requestId: null,
  createdAt: "2026-07-27T08:00:00.000Z",
  historicalBeforeTokens: 18_400,
  historicalBeforeLabel: "18.4k",
  historicalAfterTokens: 4_200,
  historicalAfterLabel: "4.2k",
  metrics: null,
};

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
});

describe("ContextCompactionReceipt", () => {
  test("renders immutable estimates, trigger, time, and a native collapsed disclosure", () => {
    const html = renderToString(<ContextCompactionReceipt receipt={receipt} />);

    expect(html).toContain("Context compacted");
    expect(html).toContain("≈18.4k");
    expect(html).toContain("≈4.2k");
    expect(html).toContain("Manual");
    expect(html).toContain('dateTime="2026-07-27T08:00:00.000Z"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("View recap");
    expect(html).not.toContain(receipt.summary);
    expect(html).not.toContain("Usage budget");
  });

  test("names a measured context size and how it was measured", () => {
    const render = (triggerSource: "observed" | "transcript_estimate") =>
      renderToString(
        <ContextCompactionReceipt
          receipt={{
            ...receipt,
            trigger: "auto",
            metrics: {
              triggerTokens: 912_345,
              triggerSource,
              thresholdTokens: 900_000,
              contextWindowTokens: 1_000_000,
              model: "claude-opus-5-5",
            },
          }}
        />,
      );

    expect(render("observed")).toContain(
      "Context 912.3k crossed the 900.0k threshold of a 1.0M window on claude-opus-5-5.",
    );
    expect(render("transcript_estimate")).toContain("Context ≈912.3k (estimated from the chat) crossed the 900.0k");
    expect(render("observed")).not.toContain("Usage budget");
  });

  test("keeps the usage-budget label on a legacy boundary that has no trigger source", () => {
    const html = renderToString(
      <ContextCompactionReceipt
        receipt={{
          ...receipt,
          trigger: "auto",
          metrics: {
            triggerTokens: 912_345,
            thresholdTokens: 900_000,
            contextWindowTokens: 1_000_000,
            model: "claude-fable-5",
          },
        }}
      />,
    );

    expect(html).toContain("Automatic");
    expect(html).toContain("Usage budget 912.3k crossed the 900.0k threshold of a 1.0M window on claude-fable-5.");
  });

  test("opens a labeled recap region from the keyboard-accessible button", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing test root");
    root = createRoot(container);

    await act(async () => {
      root?.render(<ContextCompactionReceipt receipt={receipt} />);
    });
    const trigger = container.querySelector<HTMLButtonElement>("button");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");

    await act(async () => {
      trigger?.click();
    });

    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    const region = container.querySelector('section[aria-label="Context compaction recap"]');
    expect(region?.textContent).toContain(receipt.summary);
    expect(trigger?.textContent).toContain("Hide recap");
  });

  test("labels a deferred receipt as scheduled without exposing its opaque request id", () => {
    const requestId = "2026-07-27T08:09:10.123456Z";
    const html = renderToString(
      <ContextCompactionReceipt
        receipt={{
          ...receipt,
          trigger: "deferred",
          requestId,
        }}
      />,
    );

    expect(html).toContain("Scheduled");
    expect(html).not.toContain("Automatic");
    expect(html).not.toContain(requestId);
  });
});
