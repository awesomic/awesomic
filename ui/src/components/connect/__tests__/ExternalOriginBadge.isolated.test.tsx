import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TooltipProvider } from "@/components/ui";
import { ExternalMessageVia, type ExternalOrigin, ExternalOriginBadge } from "../ExternalOriginBadge";

function badge(origin: ExternalOrigin | null, ringed = false): string {
  return renderToStaticMarkup(
    <TooltipProvider>
      <ExternalOriginBadge origin={origin} ringed={ringed} />
    </TooltipProvider>,
  );
}

describe("external client attribution", () => {
  test("shows only a muted plug, naming the client without its workspace suffix for assistive tech", () => {
    const html = badge({ clientLabel: "Claude Code (awesomic)" });

    expect(html).toContain('aria-label="Started from Claude Code"');
    expect(html).toContain("text-muted-foreground");
    expect(html).not.toContain(">Claude Code<");
    expect(html).not.toContain("awesomic");
    expect(html).not.toContain(">Started from<");
    // Inside a list row the plug is not a stop of its own.
    expect(html).not.toContain("tabindex");
  });

  test("rings the header plug on desktop only and lets a keyboard reach its tooltip", () => {
    const html = badge({ clientLabel: "Claude Code (awesomic)" }, true);

    expect(html).toContain("rounded-full");
    expect(html).toContain("phone:rounded-none");
    expect(html).toContain('tabindex="0"');
  });

  test("escapes an unknown client's label", () => {
    const html = badge({ clientLabel: "Desktop <helper>" });

    expect(html).toContain('aria-label="Started from Desktop &lt;helper&gt;"');
    expect(html).not.toContain("<helper>");
  });

  test("renders nothing without an origin", () => {
    expect(badge(null)).toBe("");
    expect(renderToStaticMarkup(<ExternalMessageVia origin={null} />)).toBe("");
  });

  test("renders the muted per-message via line without the workspace suffix", () => {
    const html = renderToStaticMarkup(<ExternalMessageVia origin={{ clientLabel: "Claude Code (awesomic)" }} />);

    expect(html).toContain("text-muted-foreground");
    expect(html).toContain(">via<");
    expect(html).toContain(">Claude Code<");
    expect(html).not.toContain("awesomic");
  });
});
