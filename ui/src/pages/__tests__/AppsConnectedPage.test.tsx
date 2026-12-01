import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { AppsConnectedPage } from "../AppsConnectedPage";

function render(search: string): string {
  return renderToString(
    <MemoryRouter initialEntries={[`/apps/connected?${search}`]}>
      <AppsConnectedPage />
    </MemoryRouter>,
  );
}

describe("AppsConnectedPage", () => {
  test("a failed sign-in that started in a chat links back to that chat with the outcome", () => {
    const html = render(`failed=slack&reason=expired&return_to=${encodeURIComponent("/tasks/task-1")}`);

    expect(html).toContain("Nothing was connected");
    expect(html).toContain("Try again in Awesomic.");
    expect(html).toContain("Back to Awesomic");
    expect(html).not.toContain("Back to Apps");
    expect(html).toContain('href="/tasks/task-1?failed=slack&amp;reason=expired"');
  });

  test("a custom app that came back as its installation id is not shown as a humanised UUID", () => {
    const installationId = "d4c75615-c203-4ac5-8b1e-0f6a2b3c4d5e";
    const html = render(`done=${installationId}&return_to=%2Fapps`);

    // Without the person's session the display name is unknown: say what it is, never the id.
    expect(html).toContain("Your custom app is connected");
    expect(html).not.toContain("D4c75615");
    expect(html).toContain(`href="/apps?done=${installationId}"`);
  });
});
