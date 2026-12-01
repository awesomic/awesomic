import { describe, expect, test } from "bun:test";
import {
  buildGithubConnectReturnPath,
  readGithubConnectionOutcome,
  stashGithubConnectReturnPath,
  takeGithubConnectReturnPath,
  withoutGithubConnectionOutcome,
} from "../github-connection-return";

describe("readGithubConnectionOutcome", () => {
  test("reads a successful connection", () => {
    expect(readGithubConnectionOutcome(new URLSearchParams("github=connected"))).toEqual({ kind: "connected" });
  });

  const failureMessage = (query: string) => {
    const outcome = readGithubConnectionOutcome(new URLSearchParams(query));
    return outcome?.kind === "failed" ? outcome.message : null;
  };

  test("turns each known failure reason into its own words", () => {
    expect(failureMessage("github=failed&reason=access_denied")).toBe("GitHub connection was cancelled.");
    expect(failureMessage("github=failed&reason=token_expires")).toMatch(
      /^\S.* GitHub App is misconfigured \(its tokens expire\)\. Ask an admin to turn off token expiration\.$/,
    );
    expect(failureMessage("github=failed&reason=not_configured")).toBe(
      "GitHub sign-in isn't set up on this server yet.",
    );
  });

  test("reads an unknown, missing or prototype-named reason as a generic retry", () => {
    const generic = "Could not connect GitHub. Try again.";
    expect(failureMessage("github=failed&reason=token_http_502")).toBe(generic);
    expect(failureMessage("github=failed")).toBe(generic);
    expect(failureMessage("github=failed&reason=constructor")).toBe(generic);
  });

  test("ignores a page with no GitHub outcome or an unknown one", () => {
    expect(readGithubConnectionOutcome(new URLSearchParams("project=p1"))).toBeNull();
    expect(readGithubConnectionOutcome(new URLSearchParams("github=maybe"))).toBeNull();
  });
});

describe("withoutGithubConnectionOutcome", () => {
  test("drops the outcome and its reason, keeping everything else", () => {
    const next = withoutGithubConnectionOutcome(new URLSearchParams("project=p1&github=failed&reason=access_denied"));
    expect(next.toString()).toBe("project=p1");
  });

  test("drops what GitHub appends after the repository picker", () => {
    const next = withoutGithubConnectionOutcome(
      new URLSearchParams("github=connected&installation_id=123&setup_action=install&project=p1"),
    );
    expect(next.toString()).toBe("project=p1");
  });

  test("leaves an unrelated reason alone", () => {
    expect(withoutGithubConnectionOutcome(new URLSearchParams("reason=billing")).toString()).toBe("reason=billing");
  });
});

describe("buildGithubConnectReturnPath", () => {
  test("returns the current page with its own query", () => {
    expect(buildGithubConnectReturnPath("/apps/github", "?project=p1&from=recents")).toBe(
      "/apps/github?project=p1&from=recents",
    );
  });

  test("drops a previous outcome so the next return reports only its own", () => {
    expect(buildGithubConnectReturnPath("/apps", "?github=failed&reason=access_denied")).toBe("/apps");
  });
});

describe("the page a connection started on, across GitHub's App install hop", () => {
  const memory = () => {
    const values = new Map<string, string>();
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    };
  };

  test("sends a connection that ended on the Setup URL back to its starting page, once", () => {
    const storage = memory();
    stashGithubConnectReturnPath("/workshop/demo-event", storage);
    expect(takeGithubConnectReturnPath("/explore/apps/github", storage)).toBe("/workshop/demo-event?github=connected");
    expect(takeGithubConnectReturnPath("/explore/apps/github", storage)).toBeNull();
  });

  test("keeps the starting page's own query", () => {
    const storage = memory();
    stashGithubConnectReturnPath("/explore?type=apps", storage);
    expect(takeGithubConnectReturnPath("/explore/apps/github", storage)).toBe("/explore?type=apps&github=connected");
  });

  test("stays put when GitHub already returned to the starting page", () => {
    const storage = memory();
    stashGithubConnectReturnPath("/workshop/demo-event", storage);
    expect(takeGithubConnectReturnPath("/workshop/demo-event", storage)).toBeNull();
    expect(takeGithubConnectReturnPath("/explore/apps/github", storage)).toBeNull();
  });

  test("never remembers an off-site path", () => {
    const storage = memory();
    stashGithubConnectReturnPath("//evil.example", storage);
    expect(takeGithubConnectReturnPath("/explore/apps/github", storage)).toBeNull();
  });

  test("forgets a starting page after half an hour", () => {
    const storage = memory();
    storage.setItem(
      "somic.github_connect_return",
      JSON.stringify({ path: "/workshop/demo-event", expiresAt: Date.now() - 1 }),
    );
    expect(takeGithubConnectReturnPath("/explore/apps/github", storage)).toBeNull();
  });
});
