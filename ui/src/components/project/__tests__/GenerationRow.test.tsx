import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as mira from "../../ui";

mock.module("@/components/ui", () => ({
  ...mira,
  AvatarImage: ({ src, alt }: { src?: string; alt?: string }) => <img src={src} alt={alt} />,
}));
mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));
const realAgentPreviewAssets = await import("@/lib/agent-preview-assets");
mock.module("@/lib/agent-preview-assets", () => ({
  ...realAgentPreviewAssets,
  loadPreparedAgentPreviewHtml: async () => "",
}));
const realAgentPreviewUrlCache = await import("@/lib/agent-preview-url-cache");
mock.module("@/lib/agent-preview-url-cache", () => ({
  ...realAgentPreviewUrlCache,
  cachedAgentPreviewUrl: () => null,
  loadAgentPreviewUrl: async () => null,
}));
const realAgentSessionFileUrl = await import("@/lib/agent-session-file-url");
mock.module("@/lib/agent-session-file-url", () => ({
  ...realAgentSessionFileUrl,
  appendPreviewVersion: (url: string) => url,
}));
const realArtifactPreviewHtml = await import("@/lib/artifact-preview-html");
mock.module("@/lib/artifact-preview-html", () => ({
  ...realArtifactPreviewHtml,
  buildArtifactPreviewFetchInit: () => ({}),
  buildArtifactPreviewSrcDoc: (html: string) => html,
}));

const { GenerationRow } = await import("../GenerationRow");

const { document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');

(globalThis as unknown as { document: Document }).document = document;
(globalThis as unknown as { window: Window }).window = document.defaultView as Window;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
});

describe("GenerationRow", () => {
  test("flag-off Recents actions preserve the main date column DOM", () => {
    const host = document.getElementById("root");
    if (!host) throw new Error("missing test root");
    mountedRoot = createRoot(host);
    const render = (actions?: React.ReactNode) =>
      act(() =>
        mountedRoot?.render(
          <table>
            <tbody>
              <GenerationRow id="legacy" title="Legacy chat" updatedAt="2026-05-30T10:00:00Z" actions={actions} />
            </tbody>
          </table>,
        ),
      );
    render();
    const baseline = host.innerHTML;
    const chatRow = ((): { muted: boolean; state: string | null } | undefined => undefined)();
    const actions = chatRow && (chatRow.muted || chatRow.state === "needs_input") ? <span>marker</span> : undefined;
    render(actions);
    expect(host.innerHTML).toBe(baseline);
    expect(host.querySelector("td:last-child")?.className).toContain("sm:w-32");
    expect(host.querySelector("td:last-child")?.className).not.toContain("sm:w-48");
  });

  test("keeps table rows keyboard-activatable when clickable", () => {
    const host = document.getElementById("root");
    if (!host) throw new Error("missing test root");
    let activations = 0;
    mountedRoot = createRoot(host);

    act(() => {
      mountedRoot?.render(
        <table>
          <tbody>
            <GenerationRow
              id="task-1"
              title="Launch page"
              updatedAt="2026-05-30T10:00:00Z"
              onClick={() => {
                activations += 1;
              }}
            />
          </tbody>
        </table>,
      );
    });

    const row = host.querySelector("tr");
    expect(row?.getAttribute("role")).toBe("button");
    expect(row?.getAttribute("tabindex")).toBe("0");

    act(() => {
      row?.dispatchEvent(keydown("Enter"));
      row?.dispatchEvent(keydown(" "));
    });

    expect(activations).toBe(2);
  });

  test("renders the title slot in place of the title and shows trailing actions", () => {
    const host = document.getElementById("root");
    if (!host) throw new Error("missing test root");
    mountedRoot = createRoot(host);

    act(() => {
      mountedRoot?.render(
        <table>
          <tbody>
            <GenerationRow
              id="task-1"
              title="Launch page"
              updatedAt="2026-05-30T10:00:00Z"
              titleSlot={<input data-testid="rename-input" defaultValue="Launch page" />}
              actions={<button type="button">menu</button>}
            />
          </tbody>
        </table>,
      );
    });

    expect(host.querySelector('[data-testid="rename-input"]')).not.toBeNull();
    expect(host.textContent).not.toContain("Launch page");
    expect(host.querySelector("button")?.textContent).toBe("menu");
  });

  test("trailing actions are always visible (no hover gating)", () => {
    const host = document.getElementById("root");
    if (!host) throw new Error("missing test root");
    mountedRoot = createRoot(host);

    act(() => {
      mountedRoot?.render(
        <table>
          <tbody>
            <GenerationRow
              id="task-1"
              title="Launch page"
              updatedAt="2026-05-30T10:00:00Z"
              actions={<button type="button">menu</button>}
            />
          </tbody>
        </table>,
      );
    });

    const actionWrap = host.querySelector("button")?.parentElement;
    expect(actionWrap?.getAttribute("class")).not.toContain("opacity-0");
    expect(actionWrap?.getAttribute("class")).not.toContain("group-hover");
  });

  test("renders the creator avatar when one is available", () => {
    const host = document.getElementById("root");
    if (!host) throw new Error("missing test root");
    mountedRoot = createRoot(host);

    act(() => {
      mountedRoot?.render(
        <table>
          <tbody>
            <GenerationRow
              id="task-1"
              title="Launch page"
              updatedAt="2026-05-30T10:00:00Z"
              subtitle="Ada Example"
              avatarUrl="/api/users/roman/avatar?v=1"
            />
          </tbody>
        </table>,
      );
    });

    expect(host.querySelector('img[src="/api/users/roman/avatar?v=1"]')).not.toBeNull();
  });

  test("names a talent's client beside the title and keeps the creator as the row's person", () => {
    const host = document.getElementById("root");
    if (!host) throw new Error("missing test root");
    mountedRoot = createRoot(host);

    act(() => {
      mountedRoot?.render(
        <table>
          <tbody>
            <GenerationRow
              id="task-1"
              title="Launch page"
              updatedAt="2026-05-30T10:00:00Z"
              subtitle="Alex Example"
              clientName="Acme"
            />
          </tbody>
        </table>,
      );
    });

    const titleLine = Array.from(host.querySelectorAll("span")).find((span) => span.textContent === "Launch page")
      ?.parentElement as Element;
    expect(titleLine.textContent).toBe("Launch pageClient task · Acme");
    // The person column still names the creator, never the client label.
    expect(host.textContent).toContain("Alex Example");
    expect(host.textContent?.match(/Client task/g)?.length).toBe(1);
  });

  test("previews the last message with readable paths, never a /vercel/ path", () => {
    const host = document.getElementById("root");
    if (!host) throw new Error("missing test root");
    mountedRoot = createRoot(host);
    const root = "/vercel/sandbox/artifacts/projects/3d72c41b-5c04-4b74-ae01-2f541cc4e24d";

    act(() => {
      mountedRoot?.render(
        <table>
          <tbody>
            <GenerationRow
              id="task-1"
              title="Launch page"
              updatedAt="2026-05-30T10:00:00Z"
              lastMessage={`Saved ${root}/site/index.html`}
              lastMessageRole="assistant"
              provider="claude"
            />
          </tbody>
        </table>,
      );
    });

    expect(host.textContent).toContain("Saved ./site/index.html");
    expect(host.textContent).not.toContain("/vercel/");
  });

  test("leads a chat row with whoever spoke last instead of the thumbnail", () => {
    const host = document.getElementById("root");
    if (!host) throw new Error("missing test root");
    mountedRoot = createRoot(host);

    act(() => {
      mountedRoot?.render(
        <table>
          <tbody>
            <GenerationRow
              id="task-1"
              title="Launch page"
              updatedAt="2026-05-30T10:00:00Z"
              thumbnailUrl="/previews/ready.jpg"
              lastMessage="Shipped the draft"
              lastMessageRole="assistant"
              provider="claude"
            />
            <GenerationRow
              id="task-2"
              title="Pricing"
              updatedAt="2026-05-30T10:00:00Z"
              lastMessage="One more pass"
              lastMessageRole="user"
              lastMessageAuthorName="Mira Kovalenko"
              provider="claude"
              running
            />
            <GenerationRow
              id="task-3"
              title="Old file"
              updatedAt="2026-05-30T10:00:00Z"
              thumbnailUrl="/previews/old.jpg"
            />
          </tbody>
        </table>,
      );
    });

    const [agentRow, humanRow, plainRow] = [...host.querySelectorAll("tr")];
    const agentLead = agentRow?.querySelector('[data-slot="avatar"]');
    expect(agentLead?.getAttribute("aria-label")).toBe("Claude chat");
    expect(agentLead?.getAttribute("data-size")).toBe("lg");
    expect(agentRow?.querySelector('img[src="/previews/ready.jpg"]')).toBeNull();
    // The avatar carries the only agent logo: none is repeated beside the title.
    expect(agentRow?.querySelectorAll("svg").length).toBe(1);

    const humanLead = humanRow?.querySelector('[data-slot="avatar"]');
    expect(humanLead?.getAttribute("aria-label")).toBe("Mira Kovalenko wrote last");
    expect(humanLead?.textContent).toBe("MK");
    // With a person leading, the state slot names the work.
    expect(humanRow?.querySelector('[aria-label="Working"]')).not.toBeNull();

    expect(plainRow?.querySelector('[data-slot="avatar"]')).toBeNull();
    expect(plainRow?.querySelector('img[src="/previews/old.jpg"]')).not.toBeNull();
  });

  test("keeps the title column available below the small breakpoint", () => {
    const host = document.getElementById("root");
    if (!host) throw new Error("missing test root");
    mountedRoot = createRoot(host);

    act(() => {
      mountedRoot?.render(
        <table>
          <tbody>
            <GenerationRow
              id="task-1"
              title="Launch page"
              updatedAt="2026-05-30T10:00:00Z"
              subtitle="Designer"
              actions={<button type="button">menu</button>}
            />
          </tbody>
        </table>,
      );
    });

    const cells = host.querySelectorAll("td");
    expect(cells[1]?.getAttribute("class")).toContain("hidden");
    expect(cells[1]?.getAttribute("class")).toContain("sm:table-cell");
    expect(cells[2]?.getAttribute("class")).toContain("w-20");
    expect(cells[2]?.getAttribute("class")).toContain("sm:w-48");
    expect(cells[2]?.firstElementChild?.getAttribute("class")).toContain("gap-2");
    expect(cells[2]?.firstElementChild?.getAttribute("class")).toContain("sm:gap-12");
  });
});

function keydown(key: string): Event {
  const event = new (document.defaultView as Window).Event("keydown", { bubbles: true });
  Object.defineProperty(event, "key", { value: key });
  return event;
}
