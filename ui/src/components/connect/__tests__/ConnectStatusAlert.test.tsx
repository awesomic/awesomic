import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { ConnectStatusAlert } from "../use-app-connect";

describe("ConnectStatusAlert", () => {
  test("fits a phone inside the safe areas and can be dismissed", () => {
    const html = renderToString(
      <ConnectStatusAlert status={{ text: "Finish signing in", code: "123456" }} onDismiss={() => undefined} />,
    );

    expect(html).toContain("left-[calc(var(--app-inset-left)+1rem)]");
    expect(html).toContain("right-[calc(var(--app-inset-right)+1rem)]");
    expect(html).toContain("top-[calc(var(--app-inset-top)+0.75rem)]");
    expect(html).toContain("sm:bottom-[calc(var(--app-inset-bottom)+1rem)]");
    expect(html).not.toContain("max-w-sm w-full");
    expect(html).toContain('aria-label="Dismiss"');
    expect(html).toContain("123456");
  });

  test("renders nothing without a status", () => {
    expect(renderToString(<ConnectStatusAlert status={null} onDismiss={() => undefined} />)).toBe("");
  });
});
