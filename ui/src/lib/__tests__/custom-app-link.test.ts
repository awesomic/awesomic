import { describe, expect, test } from "bun:test";
import { CUSTOM_APP_NAME_MAX, readCustomAppLink, stripCustomAppLink } from "../custom-app-link";

const ACME_MCP = "https://api.acme.example/v1/mcp";

function params(query: string): URLSearchParams {
  return new URLSearchParams(query);
}

describe("readCustomAppLink", () => {
  test("reads the name, the URL as spelled, its host and the chat to return to", () => {
    const link = readCustomAppLink(
      params(`type=apps&add_url=${encodeURIComponent(ACME_MCP)}&add_name=Acme&return_to=/tasks/t-1`),
    );
    expect(link).toEqual({ name: "Acme", serverUrl: ACME_MCP, host: "api.acme.example", returnTo: "/tasks/t-1" });
  });

  test("shows an evil host verbatim and never rewrites it", () => {
    const link = readCustomAppLink(params("add_url=https://api.acme.example.evil.example/mcp&add_name=Acme"));
    expect(link?.host).toBe("api.acme.example.evil.example");
    expect(link?.serverUrl).toBe("https://api.acme.example.evil.example/mcp");
    const idn = readCustomAppLink(params("add_url=https://xn--80ak6aa92e.com/mcp"));
    expect(idn?.host).toBe("xn--80ak6aa92e.com");
  });

  test("an http address still prefills (the form's own https rule gates Connect)", () => {
    expect(readCustomAppLink(params("add_url=http://notes.example/mcp"))?.host).toBe("notes.example");
  });

  test.each([
    "javascript:alert(1)",
    "not a url",
    "",
    "   ",
    "mailto:a@b.c",
    "file:///etc/passwd",
    "ftp://evil.example/mcp",
    "ws://evil.example/mcp",
  ])("%s is no link", (raw) => {
    expect(readCustomAppLink(params(`add_url=${encodeURIComponent(raw)}&add_name=Acme`))).toBeNull();
  });

  test("no add_url at all is no link, whatever else the query carries", () => {
    expect(readCustomAppLink(params("add_name=Acme&return_to=/tasks/t-1"))).toBeNull();
  });

  test("return_to is same-origin only; anything else comes back to /apps", () => {
    expect(readCustomAppLink(params(`add_url=${ACME_MCP}&return_to=//evil.com`))?.returnTo).toBe("/apps");
    expect(readCustomAppLink(params(`add_url=${ACME_MCP}&return_to=https://evil.com/x`))?.returnTo).toBe("/apps");
    // The sign-in start route refuses a longer return_to; falling back here keeps Sign in working.
    const longPath = `/tasks/${"a".repeat(600)}`;
    expect(readCustomAppLink(params(`add_url=${ACME_MCP}&return_to=${longPath}`))?.returnTo).toBe("/apps");
    const atCap = `/tasks/${"a".repeat(512 - "/tasks/".length)}`;
    expect(readCustomAppLink(params(`add_url=${ACME_MCP}&return_to=${atCap}`))?.returnTo).toBe(atCap);
    expect(readCustomAppLink(params(`add_url=${ACME_MCP}`))?.returnTo).toBe("/apps");
  });

  test("the name is trimmed and capped at the server's limit; a missing name prefills nothing", () => {
    const long = "n".repeat(CUSTOM_APP_NAME_MAX + 20);
    expect(readCustomAppLink(params(`add_url=${ACME_MCP}&add_name=${long}`))?.name).toBe(
      "n".repeat(CUSTOM_APP_NAME_MAX),
    );
    expect(readCustomAppLink(params(`add_url=${ACME_MCP}&add_name=%20%20Acme%20%20`))?.name).toBe("Acme");
    expect(readCustomAppLink(params(`add_url=${ACME_MCP}`))?.name).toBe("");
  });

  test("other params are ignored, never read into the form", () => {
    const link = readCustomAppLink(params(`add_url=${ACME_MCP}&add_name=Acme&api_key=secret&scope=team`));
    expect(link).toEqual({ name: "Acme", serverUrl: ACME_MCP, host: "api.acme.example", returnTo: "/apps" });
  });
});

describe("stripCustomAppLink", () => {
  test("removes exactly the three link keys and keeps the rest in place", () => {
    const next = stripCustomAppLink(
      params(`type=apps&add_url=${ACME_MCP}&add_name=Acme&return_to=/tasks/t-1&project=p-1`),
    );
    expect(next.toString()).toBe("type=apps&project=p-1");
  });

  test("does not mutate the params it was given", () => {
    const original = params(`add_url=${ACME_MCP}`);
    stripCustomAppLink(original);
    expect(original.get("add_url")).toBe(ACME_MCP);
  });
});
