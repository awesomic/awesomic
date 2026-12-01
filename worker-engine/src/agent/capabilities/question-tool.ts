import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  type AgentQuestionRuntime,
  createQuestion,
  formatAnswerPrompt,
  QUESTION_HEADER_MAX,
} from "@/agent/questions.ts";
import type { AgentSession } from "@/agent/session.ts";
import {
  CUSTOM_APP_NAME_MAX,
  CUSTOM_APP_URL_MAX,
  suggestCustomApp,
  suggestCustomAppToolResult,
} from "./suggest-custom-app.ts";
import { guideSdkTool } from "./tool-argument-guide.ts";

export const SOMIC_QUESTION_MCP_SERVER = "somic_user";
export const SOMIC_QUESTION_TOOL_NAME = "ask_user_question";
export const SOMIC_QUESTION_TOOL = `mcp__${SOMIC_QUESTION_MCP_SERVER}__${SOMIC_QUESTION_TOOL_NAME}`;
export const SOMIC_SUGGEST_CUSTOM_APP_TOOL_NAME = "suggest_custom_app";
export const SOMIC_SUGGEST_CUSTOM_APP_TOOL = `mcp__${SOMIC_QUESTION_MCP_SERVER}__${SOMIC_SUGGEST_CUSTOM_APP_TOOL_NAME}`;

/** Under 500 characters, keyword convention shared with the ask tool; not a closing question tool. */
export const SUGGEST_CUSTOM_APP_TOOL_DESCRIPTION = [
  "Prepare an MCP server the user wants to add as a custom app: returns a Studio link that opens the Add-app form prefilled.",
  "Keywords: MCP, connector, custom app, add server, integration, plugin.",
  "Use when the user gives you an MCP server URL or asks to set one up; you cannot add it yourself — the user checks the address and clicks Connect in Studio.",
  "Never ask for or pass API keys in chat.",
].join(" ");
/** Longest question text a card carries; the Trends confirmation card stays within it too. */
export const QUESTION_TEXT_MAX = 1000;

const optionSchema = z.object({
  id: z.string().optional(),
  label: z.string().min(1).max(80),
  description: z.string().min(1).max(400),
  preview: z
    .string()
    .max(12_000)
    .optional()
    .describe("optional preview content for this option, at most 12000 characters"),
});

/**
 * How the user's answer reaches the agent.
 * - `live`: the tool call blocks until the answer arrives in this worker
 *   process (the in-process host-SDK lane, which owns the waiter).
 * - `next_turn`: the tool records the question and returns at once; the
 *   answer route finds no live waiter and queues the answer as the chat's next
 *   turn. A sandboxed agent reaches this tool over HTTP, so neither its request
 *   nor its VM can be held open for as long as a person takes to answer.
 */
export type AgentQuestionAnswerDelivery = "live" | "next_turn";

export const QUESTION_NEXT_TURN_TOOL_RESULT = [
  "The question is now shown to the user.",
  "Do not guess the answer and do not call more tools: end your turn now with one short sentence saying you are waiting for their choice.",
  "When this turn ends, background shell commands you started in it are stopped (the App preview is not affected), so restart them after the answer if you still need them.",
  "The user's answer arrives as your next message and starts a new turn.",
].join(" ");

export function createAgentQuestionMcpServer(
  runtime: AgentQuestionRuntime,
  session: AgentSession,
  signal: AbortSignal,
  answerDelivery: AgentQuestionAnswerDelivery = "live",
) {
  return createSdkMcpServer({
    name: SOMIC_QUESTION_MCP_SERVER,
    version: "1.0.0",
    alwaysLoad: true,
    tools: [
      tool(
        SOMIC_QUESTION_TOOL_NAME,
        [
          "Show the user a question card with clickable options when continuing without their choice would risk the wrong result.",
          "Keywords: ask, clarify, choose, pick one, which option, confirm, multiple choice, preference.",
          "Use one question per call with 1-4 concrete options, or free text alone when that fits; do not ask what the request already answers.",
          `Keep \`header\` to ${QUESTION_HEADER_MAX} characters or fewer; it is a short label, not the question.`,
          "The user's selected option labels and notes come back as the tool result or, when the result says so, as their next message.",
        ].join(" "),
        {
          // No schema maximum: a longer header is cut to fit (`fitQuestionHeader`), not refused.
          header: z
            .string()
            .min(1)
            .describe(
              `Short label shown above the question, at most ${QUESTION_HEADER_MAX} characters (a longer one is cut to fit), such as "Text size". Put the full question in \`question\`.`,
            ),
          question: z
            .string()
            .min(1)
            .max(QUESTION_TEXT_MAX)
            .describe(`The full question, at most ${QUESTION_TEXT_MAX} characters.`),
          options: z
            .array(optionSchema)
            .min(0)
            .max(4)
            .describe(
              "0 to 4 choices, each with a label (at most 80 characters) and a one-line description (at most 400 characters). An empty list needs allowFreeText true.",
            ),
          multiSelect: z.boolean().optional().describe("true lets the user pick more than one option"),
          allowFreeText: z.boolean().optional().describe("true lets the user type their own answer"),
        },
        async (args, extra) => {
          const toolUseId =
            extra && typeof extra === "object" && "toolUseId" in extra && typeof extra.toolUseId === "string"
              ? extra.toolUseId
              : null;
          const question = await createQuestion(runtime, {
            sessionId: session.id,
            taskId: session.task_id,
            toolUseId,
            header: args.header,
            question: args.question,
            options: args.options,
            multiSelect: args.multiSelect,
            allowFreeText: args.allowFreeText,
          });
          if (answerDelivery === "next_turn") {
            return { content: [{ type: "text" as const, text: QUESTION_NEXT_TURN_TOOL_RESULT }] };
          }
          const answer = await runtime.answerRegistry.waitForAnswer(session.id, question.id, signal);
          return {
            content: [
              {
                type: "text" as const,
                text: formatAnswerPrompt(question, answer),
              },
            ],
          };
        },
        { alwaysLoad: true },
      ),
      tool(
        SOMIC_SUGGEST_CUSTOM_APP_TOOL_NAME,
        SUGGEST_CUSTOM_APP_TOOL_DESCRIPTION,
        {
          name: z
            .string()
            .min(1)
            .max(CUSTOM_APP_NAME_MAX)
            .describe(
              `What to call the app in Studio, at most ${CUSTOM_APP_NAME_MAX} characters, such as "Acme Wiki". The user can edit it.`,
            ),
          url: z
            .string()
            .min(1)
            .max(CUSTOM_APP_URL_MAX)
            .describe(
              `The server's full https:// address, at most ${CUSTOM_APP_URL_MAX} characters, such as "https://api.example.com/v1/mcp". No API key goes here or anywhere in chat.`,
            ),
        },
        async (args) => {
          const result = suggestCustomApp({
            publicAppUrl: runtime.publicAppUrl,
            taskId: session.task_id,
            name: args.name,
            url: args.url,
          });
          if (!result.ok) {
            return { content: [{ type: "text" as const, text: `Error: ${result.message}` }], isError: true };
          }
          return { content: [{ type: "text" as const, text: suggestCustomAppToolResult(result.link) }] };
        },
        { alwaysLoad: true },
      ),
    ].map(guideSdkTool),
  });
}
