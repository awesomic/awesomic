import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { ConnectError, connectInvalidCursor, connectNotFound } from "../errors.ts";
import { createReadToolRegistry, formatToolError, type ReadToolServices } from "./index.ts";

describe("hosted read tool registry", () => {
  const unused = async () => {
    throw new Error("not called");
  };
  const services: ReadToolServices = {
    projects: { listProjects: unused },
    files: { listProjectFiles: unused, readProjectFile: unused },
    chats: { listChats: unused, getChat: unused },
  };
  test("snapshots names, descriptions, schemas and annotations", () => {
    const tools = createReadToolRegistry(services);
    expect(
      tools.map((tool) => {
        const schema = z.toJSONSchema(tool.inputSchema) as {
          properties?: Record<string, { enum?: string[]; minimum?: number; maximum?: number }>;
          required?: string[];
        };
        return {
          name: tool.name,
          title: tool.title,
          description: tool.description,
          requiredScope: tool.requiredScope,
          annotations: tool.annotations,
          fields: Object.keys(schema.properties ?? {}),
          required: schema.required ?? [],
          kindEnum: schema.properties?.kind?.enum,
          encodingEnum: schema.properties?.encoding?.enum,
          limitBounds: schema.properties?.limit
            ? [schema.properties.limit.minimum, schema.properties.limit.maximum]
            : undefined,
        };
      }),
    ).toEqual([
      {
        name: "list_projects",
        title: "Awesomic: List projects",
        description:
          "Awesomic Studio: Lists projects you can view, newest first. Use this to find a project before reading files or chats. Read-only. To change files, use send_chat_message.",
        requiredScope: "read",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        fields: ["limit", "cursor", "query"],
        required: [],
        kindEnum: undefined,
        encodingEnum: undefined,
        limitBounds: [1, 50],
      },
      {
        name: "list_project_files",
        title: "Awesomic: List project files",
        description:
          "Awesomic Studio: Lists visible files in a project, with optional folder, kind, and query filters. Call list_projects first when you do not know the project id. Read-only. To change files, use send_chat_message.",
        requiredScope: "read",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        fields: ["project_id", "limit", "cursor", "folder", "kind", "query"],
        required: ["project_id"],
        kindEnum: ["html", "image", "video", "document", "code", "other"],
        encodingEnum: undefined,
        limitBounds: [1, 50],
      },
      {
        name: "read_project_file",
        title: "Awesomic: Read a project file",
        description:
          "Awesomic Studio: Reads a visible project file by id in character-sized pages (max 20,000 per call); continue with next_offset and file_version when truncated. Read-only. To change files, use send_chat_message.",
        requiredScope: "read",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        fields: ["project_id", "file_id", "encoding", "offset", "limit", "file_version"],
        required: ["project_id", "file_id"],
        kindEnum: undefined,
        encodingEnum: ["text", "base64"],
        limitBounds: [1, 20_000],
      },
      {
        name: "list_chats",
        title: "Awesomic: List chats",
        description:
          "Awesomic Studio: Lists the newest chats in one project, or across all projects when project_id is omitted. Use get_chat to read messages. Read-only. To change files, use send_chat_message.",
        requiredScope: "read",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        fields: ["project_id", "limit", "cursor"],
        required: [],
        kindEnum: undefined,
        encodingEnum: undefined,
        limitBounds: [1, 50],
      },
      {
        name: "get_chat",
        title: "Awesomic: Get a chat",
        description:
          "Awesomic Studio: Returns chat details and the latest messages oldest-to-newest within the requested window; use next_cursor for earlier messages. Read-only. To change files, use send_chat_message.",
        requiredScope: "read",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        fields: ["chat_id", "limit", "cursor"],
        required: ["chat_id"],
        kindEnum: undefined,
        encodingEnum: undefined,
        limitBounds: [1, 50],
      },
    ]);
  });

  test("snapshots server instructions and recoverable read errors", () => {
    const instructions =
      "Awesomic Studio turns requests into designs, decks, sites and code. Typical flow: list_projects → create_chat → get_agent_run (wait_seconds=25) until done → open the changed_files links. Starting chats uses the user's credits; only start one when the user asked for Studio work.";
    expect(instructions.length).toBeLessThanOrEqual(512);
    expect([
      formatToolError(connectNotFound()),
      formatToolError(connectInvalidCursor()),
      formatToolError(new ConnectError("file_version_conflict", "old text")),
      formatToolError(new ConnectError("content_too_large", "The response exceeds the 20,000-character limit.")),
    ]).toEqual([
      {
        code: "not_found",
        message:
          "Resource not found. Refresh the available ids with list_projects, list_project_files, or list_chats, then try again.",
      },
      {
        code: "invalid_cursor",
        message: "Cursor is invalid or expired. Call the same list tool again without a cursor.",
      },
      {
        code: "file_version_conflict",
        message: "File changed while it was being read. Call read_project_file again at offset 0 without file_version.",
      },
      { code: "content_too_large", message: "The response exceeds the 20,000-character limit." },
    ]);
  });
});
