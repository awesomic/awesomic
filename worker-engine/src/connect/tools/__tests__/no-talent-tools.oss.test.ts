import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONNECT_ERROR_CODES } from "../../errors.ts";
import { type ConnectToolServices, createConnectToolRegistry } from "../index.ts";

// Public-only (open-source edition): Talent requests need the Marketplace, which this edition does not
// ship, so an MCP client sees only the project, file, chat and run tools and no Talent wording.
const unused = async () => {
  throw new Error("not called");
};
const services: ConnectToolServices = {
  projects: { listProjects: unused },
  files: { listProjectFiles: unused, readProjectFile: unused },
  chats: { listChats: unused, getChat: unused },
  runs: { createChat: unused, sendChatMessage: unused, getAgentRun: unused },
};

describe("Connect in the open-source edition", () => {
  test("registers exactly the project, file, chat and run tools", () => {
    expect(createConnectToolRegistry(services).map((tool) => tool.name)).toEqual([
      "list_projects",
      "list_project_files",
      "read_project_file",
      "list_chats",
      "get_chat",
      "create_chat",
      "send_chat_message",
      "get_agent_run",
    ]);
  });

  test("no tool name, title or description mentions Talent", () => {
    for (const tool of createConnectToolRegistry(services)) {
      expect(`${tool.name} ${tool.title} ${tool.description}`).not.toMatch(/talent/i);
    }
  });

  test("no error code mentions Talent", () => {
    expect(CONNECT_ERROR_CODES.filter((code) => /talent/i.test(code))).toEqual([]);
  });

  test("no Connect source names Talent tools, instructions or errors", () => {
    const root = join(import.meta.dir, "../..");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
          // The shared chat-visibility predicate and its owning module are core access rules.
          const source = readFileSync(path, "utf8")
            .replaceAll("externalTalentChatScopeSql", "")
            .replaceAll("@/projects/external-talent-access.ts", "");
          if (/talent/i.test(source)) offenders.push(path.slice(root.length + 1));
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
