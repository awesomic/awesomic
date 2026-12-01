import { describe, expect, test } from "bun:test";
import { AGENT_BROWSER_PATH, cliText, parseCliOutput } from "../agent-cli.ts";
import { HostError } from "../errors.ts";

describe("agent-browser output", () => {
  test("the image's binary path", () => {
    expect(AGENT_BROWSER_PATH).toBe("/opt/awesomic-browser/agent-browser/bin/agent-browser-linux-x64");
  });

  test("success returns data; snapshot text is found", () => {
    const { data } = parseCliOutput('{"success":true,"data":{"snapshot":"- button \\"Go\\" [ref=e1]"},"error":null}\n');
    expect(cliText(data)).toBe('- button "Go" [ref=e1]');
  });

  test("failures become typed errors", () => {
    try {
      parseCliOutput('{"success":false,"data":null,"error":"Unknown ref: e9"}');
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(HostError);
      expect((error as HostError).code).toBe("browser_stale_ref");
    }
    expect(() => parseCliOutput("not json")).toThrow(HostError);
  });
});
