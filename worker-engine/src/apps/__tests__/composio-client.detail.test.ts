import { describe, expect, test } from "bun:test";
import { ComposioError, createComposioClient } from "../composio-client.ts";

function response(items: unknown[]): Response {
  return Response.json({ items, next_cursor: null });
}

describe("Composio catalog detail", () => {
  test("uses fixed filtered paths and returns only capped allowlisted text", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      const toolkit = { slug: "googlecalendar", name: "Google Calendar", secret: "drop" };
      return response(
        Array.from({ length: 60 }, (_, index) => ({
          slug: `SECRET_${index}`,
          name: `Action ${index} by Composio`,
          description: "x".repeat(500),
          toolkit,
          input_parameters: { private: true },
        })),
      );
    }) as typeof fetch;
    const client = createComposioClient({ apiKey: "test", baseUrl: "https://example.test", fetchImpl });

    const actions = await client.listImportantTools("googlecalendar");
    const triggers = await client.listTriggerTypes("googlecalendar");

    expect(urls[0]).toContain("/tools?limit=50&toolkit_slug=googlecalendar&important=true");
    expect(urls[1]).toContain("/triggers_types?limit=50&toolkit_slugs=googlecalendar");
    expect(actions).toHaveLength(50);
    expect(triggers).toHaveLength(50);
    expect(Object.keys(actions[0] ?? {}).sort()).toEqual(["description", "name"]);
    expect(actions[0]?.name).toBe("Action 0 by the integration");
    expect(actions[0]?.description).toHaveLength(400);
  });

  test("rejects a slug before fetch and drops rows from another toolkit", async () => {
    let calls = 0;
    const client = createComposioClient({
      apiKey: "test",
      baseUrl: "https://example.test",
      fetchImpl: (async () => {
        calls += 1;
        return response([
          { name: "Wrong", description: "No", toolkit: { slug: "gmail" } },
          { name: "Right", description: "Yes", toolkit: { slug: "googlecalendar" } },
        ]);
      }) as unknown as typeof fetch,
    });

    await expect(client.listImportantTools("../gmail")).rejects.toBeInstanceOf(ComposioError);
    expect(calls).toBe(0);
    expect(await client.listImportantTools("googlecalendar")).toEqual([{ name: "Right", description: "Yes" }]);
  });
});
