import { describe, expect, mock, test } from "bun:test";
import type { ComponentProps, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("@/components/ui", () => ({
  Button: ({ children, ...props }: ComponentProps<"button">) => <button {...props}>{children}</button>,
  Item: ({ children, ...props }: ComponentProps<"section">) => <section {...props}>{children}</section>,
  ItemActions: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ItemContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ItemDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  ItemGroup: ({ children, ...props }: ComponentProps<"ul">) => <ul {...props}>{children}</ul>,
  ItemMedia: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ItemTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Skeleton: () => <div />,
}));

const { ConnectedList, connectionDate, connectionDetail } = await import("../ConnectedList");
const base = {
  kind: "oauth" as const,
  label: "Cursor",
  scopes: ["read"] as Array<"read" | "chat">,
  resource: "https://studio.example/mcp",
  lastUsedAt: null,
  redirectHost: "anysphere.cursor-mcp",
};

describe("ConnectedList", () => {
  test("shows branded connection tiles and a key mark for personal keys", () => {
    const entries = [
      { ...base, id: "cursor", label: "Cursor", createdAt: "2026-10-08T10:15:00Z" },
      { ...base, id: "unknown", label: "Acme desktop", createdAt: "2026-10-08T10:16:00Z" },
      {
        ...base,
        id: "key",
        kind: "personal_key" as const,
        label: "Build server",
        last4: "beef",
        createdAt: "2026-10-08T10:17:00Z",
      },
    ];
    const html = renderToStaticMarkup(
      <ConnectedList entries={entries} loading={false} onDisconnect={() => undefined} />,
    );

    expect(html).toContain('data-client-logo="Cursor"');
    expect(html).toContain('data-client-logo="Any MCP client"');
    expect(html).toContain("lucide-key-round");
  });

  test("renders nothing when no client is connected, so the client tiles stay the only way to connect", () => {
    expect(renderToStaticMarkup(<ConnectedList entries={[]} loading={false} onDisconnect={() => undefined} />)).toBe(
      "",
    );
  });

  test("labels the connection list so screen readers can jump to it", () => {
    const entry = { ...base, id: "cursor", createdAt: "2026-10-08T10:15:00Z" };
    const html = renderToStaticMarkup(
      <ConnectedList entries={[entry]} loading={false} onDisconnect={() => undefined} />,
    );

    expect(html).toContain('<h3 id="connected-agents-label"');
    expect(html).toContain('<ul aria-labelledby="connected-agents-label"');
    expect(html).toContain('<section role="listitem"');
  });

  test("keeps the rows on screen while a refresh is loading", () => {
    const entry = { ...base, id: "cursor", createdAt: "2026-10-08T10:15:00Z" };
    const html = renderToStaticMarkup(<ConnectedList entries={[entry]} loading onDisconnect={() => undefined} />);

    expect(html).toContain("Disconnect Cursor");
    expect(html).not.toContain("Loading connected agents");
  });

  test("distinguishes same-name OAuth grants by minute and redirect host", () => {
    const first = { ...base, id: "grant-1", createdAt: "2026-10-08T10:15:00Z" };
    const second = { ...base, id: "grant-2", createdAt: "2026-10-08T11:45:00Z" };
    const html = renderToStaticMarkup(
      <ConnectedList entries={[first, second]} loading={false} onDisconnect={() => undefined} />,
    );

    expect(connectionDate(first.createdAt)).not.toBe(connectionDate(second.createdAt));
    expect(html).toContain(connectionDate(first.createdAt));
    expect(html).toContain(connectionDate(second.createdAt));
    expect(html.match(/Returns to anysphere\.cursor-mcp/g)?.length).toBe(2);
    expect(connectionDetail(first)).toBe("Returns to anysphere.cursor-mcp");
  });
});
