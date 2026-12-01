import { describe, expect, test } from "bun:test";
import { isValidElement, type ReactElement } from "react";
import { AgentServerView } from "../agent-server-view";

interface PanelProps {
  projectId: string;
  projectName: string;
  purchases: boolean;
}

/**
 * The chat's Server panel, read off the element tree: no DOM is needed, and
 * the lazy panel chunk is never fetched.
 */
describe("AgentServerView", () => {
  test("renders nothing outside the Server view", () => {
    expect(AgentServerView({ mode: "chat", projectId: "p1", projectName: "Launch", hasServer: true })).toBeNull();
  });

  test("renders nothing for a chat with no project", () => {
    expect(AgentServerView({ mode: "server", projectId: null, projectName: undefined, hasServer: true })).toBeNull();
  });

  test("renders nothing while the project is known to have no server", () => {
    expect(AgentServerView({ mode: "server", projectId: "p1", projectName: "Launch", hasServer: false })).toBeNull();
  });

  test("renders the project's own server, without the purchase path", () => {
    const element = AgentServerView({
      mode: "server",
      projectId: "p1",
      projectName: "Launch",
      hasServer: true,
    });
    expect(isValidElement(element)).toBe(true);
    const props = (element as ReactElement<PanelProps>).props;
    expect(props.projectId).toBe("p1");
    expect(props.projectName).toBe("Launch");
    expect(props.purchases).toBe(false);
  });

  test("names the project when the chat does not know it yet", () => {
    const element = AgentServerView({
      mode: "server",
      projectId: "p1",
      projectName: undefined,
      hasServer: null,
    });
    const props = (element as ReactElement<PanelProps>).props;
    expect(props.projectName).toBe("this project");
  });
});
