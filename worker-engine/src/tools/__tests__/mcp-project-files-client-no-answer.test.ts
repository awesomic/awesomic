import { afterAll, expect, mock, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PROJECT_FILE_ORGANIZE_TOOL_NAMES } from "@/project-files/agent-project-file-sync-contract.ts";
import { PROJECT_FILES_SPAWN_ENV } from "./list-mcp-tools.ts";

Object.assign(process.env, PROJECT_FILES_SPAWN_ENV);
const { mcpProjectFilesClientServer, mutateWorkspaceFile } = await import("../mcp-project-files-client.ts");
const originalFetch = globalThis.fetch;

afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(PROJECT_FILES_SPAWN_ENV)) delete process.env[key];
});

async function timedOut(name: string, args: Record<string, unknown>): Promise<unknown> {
  // What `AbortSignal.timeout` rejects with when Studio does not answer in time.
  globalThis.fetch = mock(async () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  }) as unknown as typeof fetch;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await mcpProjectFilesClientServer.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    return JSON.parse((result.content as { type: string; text: string }[])[0]?.text ?? "");
  } finally {
    await client.close();
    await mcpProjectFilesClientServer.close();
  }
}

test("a timed-out change tells the agent it may still be running and how to look first", async () => {
  expect(await timedOut(PROJECT_FILE_ORGANIZE_TOOL_NAMES.createFolder, { name: "Logos" })).toEqual({
    error: "project_files_broker_unavailable",
    message:
      "Studio did not answer within 60 s. The action may still be running. Call list_project_tree to see the project as it is now before retrying.",
  });
});

test("a timed-out listing says it can simply be retried", async () => {
  expect(await timedOut(PROJECT_FILE_ORGANIZE_TOOL_NAMES.listTree, {})).toEqual({
    error: "project_files_broker_unavailable",
    message: "Studio did not answer within 60 s. This call changes nothing, so it can simply be retried.",
  });
});

test("a file delete names the step that got no answer: the preparation changes nothing, the commit may still run", async () => {
  const timeout = new DOMException("The operation timed out.", "TimeoutError");
  const actions: string[] = [];
  const prepared = {
    fileId: "11111111-2222-4333-8444-555555555555",
    workspacePath: null,
    sizeBytes: null,
    sha256: null,
    authorization: { operationId: "66666666-7777-4888-8999-000000000000", receipt: "receipt" },
  };
  let commitAnswers = false;
  globalThis.fetch = mock(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const action = (JSON.parse(String(init?.body)) as { action: string }).action;
    actions.push(action);
    if (action === "prepare_delete_file" && commitAnswers) return Response.json(prepared);
    throw timeout;
  }) as unknown as typeof fetch;

  const preparing = await mutateWorkspaceFile("delete", { file_id: prepared.fileId });
  expect(JSON.parse(preparing.content[0]?.text ?? "").message).toBe(
    "Studio did not answer within 60 s. This call changes nothing, so it can simply be retried.",
  );

  commitAnswers = true;
  const committing = await mutateWorkspaceFile("delete", { file_id: prepared.fileId });
  expect(JSON.parse(committing.content[0]?.text ?? "").message).toBe(
    "Studio did not answer within 60 s. The action may still be running. Call list_project_tree to see the project as it is now before retrying.",
  );
  expect(actions).toEqual(["prepare_delete_file", "prepare_delete_file", "commit_delete_file"]);
});
