// Public-only: the hidden runner hub stays unavailable, but ordinary worker boot keeps its
// switched-off tunnel composition so the open-source worker can start.
import { describe, expect, test } from "bun:test";
import { createRuntimeRunnerRole, runsAgentTurns } from "../runner-role.ts";
import { RuntimeRunnerTunnelBroker } from "../runner-tunnel.ts";

const pool = {} as never;
const tokenStore = {} as never;

describe("open-source runtime runner role", () => {
  test("composes the ordinary worker role when runner hub settings are disabled", async () => {
    expect(runsAgentTurns({ runnerHubInternalPort: null })).toBe(true);
    const role = createRuntimeRunnerRole({ hubUrl: null, hubInternalPort: null, pool, tokenStore });

    expect(role.tunnelBroker).toBeInstanceOf(RuntimeRunnerTunnelBroker);
    expect(role.previewTunnel).toBe(role.tunnelBroker);
    expect(role.transport.fetch).toBeFunction();
    expect(role.startHubListener()).toBeUndefined();
    await expect(role.stopHubListener()).resolves.toBeUndefined();
  });

  test("refuses either private runner hub role", () => {
    expect(runsAgentTurns({ runnerHubInternalPort: 3001 })).toBe(false);
    expect(() =>
      createRuntimeRunnerRole({ hubUrl: "http://runner-hub:3001", hubInternalPort: null, pool, tokenStore }),
    ).toThrow("Runner hub is not available in the open-source edition");
    expect(() => createRuntimeRunnerRole({ hubUrl: null, hubInternalPort: 3001, pool, tokenStore })).toThrow(
      "Runner hub is not available in the open-source edition",
    );
  });
});
