import { type ListProjectsInput, ListProjectsInputSchema } from "../contracts.ts";
import type { ProjectsService } from "../services/projects.ts";
import { type RegisteredReadTool, typedToolRun } from "./index.ts";

export const READ_TOOL_ANNOTATIONS = {
  readOnlyHint: true as const,
  destructiveHint: false as const,
  openWorldHint: false as const,
};

export function projectReadTools(service: Pick<ProjectsService, "listProjects">): RegisteredReadTool[] {
  return [
    {
      name: "list_projects",
      requiredScope: "read",
      title: "Awesomic: List projects",
      description:
        "Awesomic Studio: Lists projects you can view, newest first. Use this to find a project before reading files or chats. Read-only. To change files, use send_chat_message.",
      annotations: READ_TOOL_ANNOTATIONS,
      inputSchema: ListProjectsInputSchema,
      run: typedToolRun(ListProjectsInputSchema, (principal, input: ListProjectsInput) =>
        service.listProjects(principal, input),
      ),
    },
  ];
}
