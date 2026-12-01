import { describe, expect, test } from "bun:test";
import { launcherWebTarget } from "../../tabs/BrowserLauncherGroups";
import {
  displayHost,
  editableAddress,
  hostOf,
  isInsecureUrl,
  resolveAddressInput,
  WEB_SEARCH_URL,
} from "../browser-address";
import { browserTabsShown } from "../browser-tabs";

describe("address input", () => {
  test.each([
    ["github.com", "https://github.com/", "github.com"],
    ["  github.com/awesomic  ", "https://github.com/awesomic", "github.com"],
    ["https://example.com/a?b=1", "https://example.com/a?b=1", "example.com"],
    ["http://intranet.example.org", "http://intranet.example.org/", "intranet.example.org"],
    ["localhost:3000", "http://localhost:3000/", "localhost:3000"],
    ["10.0.0.5:8080/x", "http://10.0.0.5:8080/x", "10.0.0.5:8080"],
    ["news.example.com", "https://news.example.com/", "news.example.com"],
  ])("%s opens as an address", (input, url, host) => {
    expect(resolveAddressInput(input)).toEqual({ kind: "url", url, host });
  });

  test.each([
    ["how to center a div", "how to center a div"],
    ["awesomic", "awesomic"],
    ["javascript:alert(1)", "javascript:alert(1)"],
    ["file:///etc/passwd", "file:///etc/passwd"],
    ["https://user:pw@example.com", "https://user:pw@example.com"],
  ])("%s searches the web", (input, query) => {
    expect(resolveAddressInput(input)).toEqual({
      kind: "search",
      url: `${WEB_SEARCH_URL}${encodeURIComponent(query)}`,
      query,
    });
  });

  test.each([
    "10.com",
    "127.example.com",
    "192.168.evil.org",
    "localhost.evil.com",
  ])("public hosts that merely start like a local one stay https: %s", (input) => {
    expect(resolveAddressInput(input)).toMatchObject({ kind: "url", url: `https://${input}/` });
  });

  test.each([
    ["127.0.0.1:3000", "http://127.0.0.1:3000/"],
    ["10.1.2.3", "http://10.1.2.3/"],
    ["localhost", "http://localhost/"],
    ["192.168.1.20/admin", "http://192.168.1.20/admin"],
  ])("local hosts open over http: %s", (input, url) => {
    expect(resolveAddressInput(input)).toMatchObject({ kind: "url", url });
  });

  test("blank text is nothing", () => {
    expect(resolveAddressInput("   ")).toBeNull();
  });

  test("the launcher only offers the web inside a project", () => {
    expect(launcherWebTarget("github.com", null, true)).toBeNull();
    expect(launcherWebTarget("github.com", "p", true)).toMatchObject({ kind: "url", host: "github.com" });
    expect(launcherWebTarget("best pizza", "p", true)).toMatchObject({ kind: "search", query: "best pizza" });
  });

  test("an app without browser tabs offers no web row and no browser entry", () => {
    expect(launcherWebTarget("github.com", "p", false)).toBeNull();
    expect(launcherWebTarget("best pizza", "p", false)).toBeNull();
    expect(browserTabsShown("p", false)).toBe(false);
    expect(browserTabsShown(null, true)).toBe(false);
    expect(browserTabsShown("p", true)).toBe(true);
  });
});

describe("address display", () => {
  test("host without www, blank for a new tab", () => {
    expect(displayHost("https://www.github.com/x")).toBe("github.com");
    expect(displayHost("about:blank")).toBe("");
    expect(editableAddress("about:blank")).toBe("");
    expect(editableAddress("https://a.dev/x")).toBe("https://a.dev/x");
  });

  test("plain http is not secure", () => {
    expect(isInsecureUrl("http://a.dev")).toBe(true);
    expect(isInsecureUrl("https://a.dev")).toBe(false);
  });
});

describe("exact host", () => {
  test("keeps www. and the port, and is empty for anything that is not a URL", () => {
    expect(hostOf("https://www.example.com:8443/a?b=1")).toBe("www.example.com:8443");
    expect(hostOf("http://demo.sites.example.com/")).toBe("demo.sites.example.com");
    expect(hostOf("not a url")).toBe("");
    expect(hostOf("")).toBe("");
  });
});
