import type { z } from "zod/v4";
import { ConnectError } from "../errors.ts";
import type { ConnectScope, ExternalPrincipal } from "../principal.ts";
import type { ChatsService } from "../services/chats.ts";
import type { ProjectFilesService } from "../services/project-files.ts";
import type { ProjectsService } from "../services/projects.ts";
import type { RunsService } from "../services/runs.ts";
import { chatReadTools } from "./chats.ts";
import { fileReadTools } from "./files.ts";
import { projectReadTools } from "./projects.ts";
import { runTools } from "./runs.ts";

export type ReadToolName = "list_projects" | "list_project_files" | "read_project_file" | "list_chats" | "get_chat";
export type ConnectToolName =
  | ReadToolName
  | "create_chat"
  | "send_chat_message"
  | "get_agent_run"
export type RegisteredConnectTool = {
  name: ConnectToolName;
  requiredScope: ConnectScope;
  title: string;
  description: string;
  annotations:
    | { readOnlyHint: true; destructiveHint: false; openWorldHint: false }
    | { readOnlyHint: false; destructiveHint: true; idempotentHint: false; openWorldHint: false };
  inputSchema: z.ZodType;
  run: (principal: ExternalPrincipal, input: unknown, context: { signal: AbortSignal }) => Promise<unknown>;
};
export type RegisteredReadTool = RegisteredConnectTool & { name: ReadToolName };

export function typedToolRun<Schema extends z.ZodType>(
  schema: Schema,
  run: (principal: ExternalPrincipal, input: z.infer<Schema>) => Promise<unknown>,
): RegisteredReadTool["run"] {
  return (principal, input) => run(principal, schema.parse(input));
}

export type ReadToolServices = {
  projects: Pick<ProjectsService, "listProjects">;
  files: Pick<ProjectFilesService, "listProjectFiles" | "readProjectFile">;
  chats: Pick<ChatsService, "listChats" | "getChat">;
};

export function createReadToolRegistry(services: ReadToolServices): RegisteredReadTool[] {
  return [...projectReadTools(services.projects), ...fileReadTools(services.files), ...chatReadTools(services.chats)];
}

export type ConnectToolServices = ReadToolServices & {
  runs?: Pick<RunsService, "createChat" | "sendChatMessage" | "getAgentRun">;
};

export function createConnectToolRegistry(services: ConnectToolServices): RegisteredConnectTool[] {
  return [
    ...createReadToolRegistry(services),
    ...(services.runs ? runTools(services.runs) : []),
  ];
}

export function formatToolError(error: unknown): { code: string; message: string } {
  if (error instanceof ConnectError) {
    switch (error.code) {
      case "not_found":
        return {
          code: error.code,
          message:
            "Resource not found. Refresh the available ids with list_projects, list_project_files, or list_chats, then try again.",
        };
      case "invalid_cursor":
        return {
          code: error.code,
          message: "Cursor is invalid or expired. Call the same list tool again without a cursor.",
        };
      case "file_version_conflict":
        return {
          code: error.code,
          message:
            "File changed while it was being read. Call read_project_file again at offset 0 without file_version.",
        };
      default:
        return { code: error.code, message: error.message };
    }
  }
  throw error;
}
