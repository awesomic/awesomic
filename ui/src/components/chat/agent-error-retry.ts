import type { PromptAttachment } from "../../api/agent-session";

export interface AgentErrorRetrySent {
  sessionId: string;
  messageId: string;
  content: string;
  queued: boolean;
  attachments: PromptAttachment[];
  idempotencyKey: string;
  sentAtMs: number;
  freshAttempt: boolean;
}

export interface AgentErrorRetryContext {
  onRetrySent: (result: AgentErrorRetrySent) => void;
}
