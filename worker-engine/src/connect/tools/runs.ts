import { z } from "zod/v4";
import { CONNECT_COST_COPY } from "@/ee/connect-cost-copy.ts";
import type { RunsService } from "../services/runs.ts";
import type { RegisteredConnectTool } from "./index.ts";
import { READ_TOOL_ANNOTATIONS } from "./projects.ts";

const uuid = z.string().uuid();
export const message = z.string().min(1).max(20_000);
export const idempotencyKey = z.string().trim().min(1).max(500).optional();

const CreateChatInputSchema = z
  .object({ project_id: uuid.optional(), message, idempotency_key: idempotencyKey })
  .strict();
const SendChatMessageInputSchema = z.object({ chat_id: uuid, message, idempotency_key: idempotencyKey }).strict();
const GetAgentRunInputSchema = z
  .object({ agent_run_id: uuid, wait_seconds: z.number().int().min(0).max(45).optional() })
  .strict();

export const WRITE_TOOL_ANNOTATIONS = {
  readOnlyHint: false as const,
  destructiveHint: true as const,
  idempotentHint: false as const,
  openWorldHint: false as const,
};

const START_GUIDANCE = `${CONNECT_COST_COPY.startRun} Only call when the user asked Studio to do work. The Studio agent cannot see your local files or this conversation — write a self-contained brief. It can edit project files and publish sites for that project. If that chat is already running, the new run is queued behind the current run; poll its returned agent_run_id.`;

export function runTools(
  service: Pick<RunsService, "createChat" | "sendChatMessage" | "getAgentRun">,
): RegisteredConnectTool[] {
  return [
    {
      name: "create_chat",
      requiredScope: "chat",
      title: `Awesomic: Create a chat${CONNECT_COST_COPY.titleSuffix}`,
      description: [
        `Awesomic Studio: ${START_GUIDANCE} If the user did not name a project, ask which project they want — don't guess.`,
        "project_id may be omitted only to use the existing Studio home-composer inbox chat path.",
      ].join(" "),
      annotations: WRITE_TOOL_ANNOTATIONS,
      inputSchema: CreateChatInputSchema,
      run: (principal, input, context) => service.createChat(principal, input as never, context),
    },
    {
      name: "send_chat_message",
      requiredScope: "chat",
      title: `Awesomic: Send a chat message${CONNECT_COST_COPY.titleSuffix}`,
      description: `Awesomic Studio: ${START_GUIDANCE} Continues one authorized chat. A mid-run message is queued behind the current run, not rejected. Use a unique idempotency_key per distinct request; reusing a key returns the earlier run.`,
      annotations: WRITE_TOOL_ANNOTATIONS,
      inputSchema: SendChatMessageInputSchema,
      run: (principal, input, context) => service.sendChatMessage(principal, input as never, context),
    },
    {
      name: "get_agent_run",
      requiredScope: "read",
      title: "Awesomic: Get an agent run",
      description:
        "Awesomic Studio: Waits up to 45 seconds for one Studio agent run and returns honest status, latest activity, final text, and recently changed project files. Read-only. Do not poll terminal states again.",
      annotations: READ_TOOL_ANNOTATIONS,
      inputSchema: GetAgentRunInputSchema,
      run: (principal, input, context) => service.getAgentRun(principal, input as never, context),
    },
  ];
}
