import {
  type ListProjectFilesInput,
  ListProjectFilesInputSchema,
  type ReadProjectFileInput,
  ReadProjectFileInputSchema,
} from "../contracts.ts";
import type { ProjectFilesService } from "../services/project-files.ts";
import { type RegisteredReadTool, typedToolRun } from "./index.ts";
import { READ_TOOL_ANNOTATIONS } from "./projects.ts";

export function fileReadTools(
  service: Pick<ProjectFilesService, "listProjectFiles" | "readProjectFile">,
): RegisteredReadTool[] {
  return [
    {
      name: "list_project_files",
      requiredScope: "read",
      title: "Awesomic: List project files",
      description:
        "Awesomic Studio: Lists visible files in a project, with optional folder, kind, and query filters. Call list_projects first when you do not know the project id. Read-only. To change files, use send_chat_message.",
      annotations: READ_TOOL_ANNOTATIONS,
      inputSchema: ListProjectFilesInputSchema,
      run: typedToolRun(ListProjectFilesInputSchema, (principal, input: ListProjectFilesInput) =>
        service.listProjectFiles(principal, input),
      ),
    },
    {
      name: "read_project_file",
      requiredScope: "read",
      title: "Awesomic: Read a project file",
      description:
        "Awesomic Studio: Reads a visible project file by id in character-sized pages (max 20,000 per call); continue with next_offset and file_version when truncated. Read-only. To change files, use send_chat_message.",
      annotations: READ_TOOL_ANNOTATIONS,
      inputSchema: ReadProjectFileInputSchema,
      run: typedToolRun(ReadProjectFileInputSchema, (principal, input: ReadProjectFileInput) =>
        service.readProjectFile(principal, input),
      ),
    },
  ];
}
