import { describe, expect, test } from "bun:test";
import {
  isToolOfUnavailableServer,
  runtimeUnavailableMcpServers,
  runtimeUnavailableToolsNotice,
  withoutToolsOfUnavailableServers,
} from "../runtime-mcp-availability.ts";

const SERVERS = ["app_runtime", "studio_docs", "imagegen", "browser", "memory"] as const;

describe("runtimeUnavailableMcpServers", () => {
  test("a Droplet cannot start a server outside its bundle set", () => {
    expect([...runtimeUnavailableMcpServers("digitalocean", SERVERS)].sort()).toEqual(["browser", "memory"]);
  });

  test.each(["vercel", "host", undefined] as const)("%s starts every Studio server", (runtime) => {
    expect([...runtimeUnavailableMcpServers(runtime, SERVERS)]).toEqual([]);
  });
});

describe("isToolOfUnavailableServer", () => {
  const unavailable = new Set(["project_files"]);

  test("matches only the exact server namespace", () => {
    expect(isToolOfUnavailableServer("mcp__project_files__list_project_tree", unavailable)).toBe(true);
    expect(isToolOfUnavailableServer("mcp__project_files_archive__list", unavailable)).toBe(false);
    expect(isToolOfUnavailableServer("Read", unavailable)).toBe(false);
  });
});

describe("runtimeUnavailableToolsNotice", () => {
  test("is absent when nothing is unavailable", () => {
    expect(runtimeUnavailableToolsNotice([])).toBeUndefined();
  });

  test("names every unavailable server's tools in a stable order", () => {
    const notice = runtimeUnavailableToolsNotice(["memory", "imagegen"]);
    expect(notice).toStartWith(
      "These Studio tools are not available on this runtime: `mcp__imagegen__*`, `mcp__memory__*`.",
    );
    // A withheld Studio tool is reported, not replaced by a shell workaround.
    expect(notice).toContain("tell the user rather than working around it");
    expect(notice).not.toContain("do what you can");
  });
});

describe("withoutToolsOfUnavailableServers", () => {
  test("keeps built-in and available-server tools", () => {
    expect(
      withoutToolsOfUnavailableServers(
        ["Read", "mcp__imagegen__generate_image", "mcp__app_runtime__app_runtime_start"],
        new Set(["imagegen"]),
      ),
    ).toEqual(["Read", "mcp__app_runtime__app_runtime_start"]);
  });
});
