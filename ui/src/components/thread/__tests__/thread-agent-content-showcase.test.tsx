import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { ThreadTimelineMessage } from "../../../api/chat-agent";
import { TooltipProvider } from "../../ui";
import { ThreadAgentContent } from "../ThreadAgentContent";

// linkedom's own DOMParser drops a bare `<body>` fragment, so parse it as a full document.
class FullDocumentParser {
  parseFromString(markup: string): Document {
    return parseHTML(`<!doctype html><html>${markup}</html>`).document as unknown as Document;
  }
}

function renderThreadMessage(source: ThreadTimelineMessage["source"]): string {
  const message = { id: "m1", source, body: "showcase:landing-page showcase:apps" } as unknown as ThreadTimelineMessage;
  const { window } = parseHTML("<!doctype html><html><body></body></html>");
  const previous = { Node: globalThis.Node, Element: globalThis.Element, DOMParser: globalThis.DOMParser };
  Object.assign(globalThis, { Node: window.Node, Element: window.Element, DOMParser: FullDocumentParser });
  try {
    return renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <TooltipProvider>
            <ThreadAgentContent message={message} canEdit={false} />
          </TooltipProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  } finally {
    Object.assign(globalThis, previous);
  }
}

describe("thread showcase examples", () => {
  test("a person's thread message keeps showcase tokens as text", () => {
    const html = renderThreadMessage("person");
    expect(html).not.toContain("data-showcase-row");
    expect(html).toContain("showcase:landing-page");
  });

  test("the agent's thread reply renders the example row", () => {
    const html = renderThreadMessage("agent");
    expect(html).toContain("data-showcase-row");
    expect(html).not.toContain("showcase:landing-page");
  });
});
