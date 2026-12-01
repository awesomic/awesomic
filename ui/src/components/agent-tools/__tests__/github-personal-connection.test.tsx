import { afterAll, describe, expect, mock, test } from "bun:test";
import { renderToString } from "react-dom/server";
import * as ui from "../../ui";

mock.module("@/components/ui", () => ui);

afterAll(() => {
  mock.restore();
});

const { GithubConnectionView } = await import("../GithubPersonalConnection");
type ConnectionLoad = import("../GithubPersonalConnection").ConnectionLoad;

const noop = () => {};

function render(load: ConnectionLoad): string {
  return renderToString(<GithubConnectionView load={load} busy={false} onConnect={noop} onDisconnect={noop} />);
}

function ready(status: "connected" | "needs_reconnect", oauthAvailable = true): ConnectionLoad {
  return {
    status: "ready",
    connection: {
      connection: {
        status,
        githubLogin: "octocat",
        connectedAt: "2026-09-28T10:00:00Z",
        updatedAt: "2026-09-28T10:00:00Z",
      },
      oauthAvailable,
      installUrl: "https://github.com/apps/awesomic-studio/installations/new",
    },
  };
}

describe("GithubConnectionView", () => {
  test("a connection that failed to load still offers Connect GitHub and Disconnect", () => {
    const html = render({ status: "error" });
    expect(html).toContain("Could not load your GitHub connection");
    expect(html).toContain("Connect GitHub");
    expect(html).toContain("Disconnect");
  });

  test("a connection whose token no longer opens asks to reconnect and keeps both actions", () => {
    const html = render(ready("needs_reconnect"));
    expect(html).toContain("Reconnect GitHub");
    expect(html).toContain("@<!-- -->octocat");
    expect(html).toContain("Connect GitHub");
    expect(html).toContain("Disconnect");
    expect(html).not.toContain("Connected as");
  });

  test("needing reconnection on a server without the GitHub App still lets the person disconnect", () => {
    const html = render(ready("needs_reconnect", false));
    expect(html).toContain("Disconnect");
    expect(html).not.toContain("Connect GitHub");
  });

  test("a working connection shows who is connected", () => {
    const html = render(ready("connected"));
    expect(html).toContain("Connected as");
    expect(html).not.toContain("Reconnect GitHub");
  });
});
