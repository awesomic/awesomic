import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ChatActivityToast } from "../chat-activity-toast";

let root: Root | null = null;

beforeAll(() => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

function render(title: string, onOpen: () => void, onDismiss: () => void) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(<ChatActivityToast title={title} onOpen={onOpen} onDismiss={onDismiss} />));
  return container;
}

describe("ChatActivityToast", () => {
  test("shows the chat name with 'New activity' on one line, plus Open and dismiss", () => {
    const container = render(
      "Colors",
      () => {},
      () => {},
    );
    const pill = container.querySelector('[data-slot="chat-activity-toast"]');
    expect(pill?.textContent).toContain("Colors · New activity");
    expect(container.querySelector('button[aria-label="Open Colors"]')?.textContent).toBe("Open");
    expect(container.querySelector('button[aria-label="Dismiss notification"]')).not.toBeNull();
  });

  test("Open and dismiss call their own handlers", () => {
    const calls: string[] = [];
    const container = render(
      "Colors",
      () => calls.push("open"),
      () => calls.push("dismiss"),
    );
    act(() => (container.querySelector('button[aria-label="Open Colors"]') as HTMLButtonElement).click());
    act(() => (container.querySelector('button[aria-label="Dismiss notification"]') as HTMLButtonElement).click());
    expect(calls).toEqual(["open", "dismiss"]);
  });

  test("only the chat name truncates; '· New activity' stays whole", () => {
    const container = render(
      "Pricing page redesign",
      () => {},
      () => {},
    );
    const [name, suffix] = Array.from(container.querySelectorAll('[data-slot="chat-activity-toast"] p > span'));
    expect(name?.textContent).toBe("Pricing page redesign");
    expect(name?.className).toContain("truncate");
    expect(suffix?.textContent).toBe(" · New activity");
    expect(suffix?.className).toContain("flex-none");
    expect(suffix?.className).not.toContain("truncate");
  });
});
