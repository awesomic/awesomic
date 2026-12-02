import { type ReactElement, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import type { AgentEventEnvelope, PromptAttachment } from "../../api/agent-session";
import { sendMessage } from "../../api/agent-session";
import { PROVIDER_AUTH_SOURCES } from "../../api/provider-auth-contract";
import {
  getProviderSubscriptionProvenance,
  listProviderSubscriptionAccounts,
  type ProviderSubscriptionProvenance,
} from "../../api/provider-subscriptions";
import { CREDITS_NAME } from "../../lib/credits-name";
import { providerAuthFailureCopy, providerAuthRetryIdempotencyKey } from "../../lib/provider-auth-failure";
import { Button } from "../ui";
import type { AgentErrorRetryContext } from "./agent-error-retry";

interface ProviderAuthRetryPrompt {
  content: string;
  attachments: PromptAttachment[];
}

export function ProviderAuthFailureCard({
  envelope,
  taskId,
  originalPrompt,
  retryContext,
}: {
  envelope: AgentEventEnvelope;
  taskId: string | undefined;
  originalPrompt: ProviderAuthRetryPrompt | undefined;
  retryContext: AgentErrorRetryContext | null | undefined;
}): ReactElement | null {
  const payload = envelope.content;
  const [ownerProvenance, setOwnerProvenance] = useState<ProviderSubscriptionProvenance | null>(null);
  const [retrying, setRetrying] = useState<"personal" | "studio" | null>(null);

  useEffect(() => {
    let active = true;
    setOwnerProvenance(null);
    if (!envelope.parentId || payload.type !== "lifecycle")
      return () => {
        active = false;
      };
    void getProviderSubscriptionProvenance(envelope.sessionId, envelope.parentId)
      .then((provenance) => {
        if (active) setOwnerProvenance(provenance);
      })
      .catch(() => {
        if (active) setOwnerProvenance(null);
      });
    return () => {
      active = false;
    };
  }, [envelope.parentId, envelope.sessionId, payload.type]);

  // A terms refusal names the account it is about by id only. Its owner (the
  // provenance read answers only them) looks the label up in their own account
  // list, so nobody else viewing the chat ever sees it.
  const termsAccountId =
    payload.type === "lifecycle" && payload.errorCode === "risk_ack_required" ? (payload.accountId ?? null) : null;
  const isOwner = ownerProvenance !== null;
  const [ownerAccountLabel, setOwnerAccountLabel] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    setOwnerAccountLabel(null);
    if (!isOwner || !termsAccountId)
      return () => {
        active = false;
      };
    void listProviderSubscriptionAccounts()
      .then((accounts) => {
        if (active) setOwnerAccountLabel(accounts.find((account) => account.id === termsAccountId)?.label ?? null);
      })
      .catch(() => {
        if (active) setOwnerAccountLabel(null);
      });
    return () => {
      active = false;
    };
  }, [isOwner, termsAccountId]);

  if (payload.type !== "lifecycle" || !payload.errorCode) return null;
  const copy = providerAuthFailureCopy(payload.errorCode, payload.provider, isOwner, payload.event, ownerAccountLabel);
  if (!copy) return null;
  const retry = async (source: "personal" | "studio") => {
    if (!taskId || !originalPrompt || !payload.provider || !envelope.parentId) return;
    setRetrying(source);
    const sentAtMs = Date.now();
    const idempotencyKey = providerAuthRetryIdempotencyKey(source, envelope.parentId);
    try {
      const result = await sendMessage(
        {
          taskId,
          content: originalPrompt.content,
          retryOfMessageId: envelope.parentId,
          ...(source === "studio" ? { authSource: PROVIDER_AUTH_SOURCES.studio } : {}),
        },
        { idempotencyKey },
      );
      retryContext?.onRetrySent({
        sessionId: result.sessionId,
        messageId: result.messageId,
        content: originalPrompt.content,
        queued: result.queued,
        attachments: originalPrompt.attachments,
        idempotencyKey,
        sentAtMs,
        freshAttempt: result.freshAttempt,
      });
      toast.success(source === "studio" ? `Retrying with ${CREDITS_NAME}` : "Retry queued");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not retry this turn");
    } finally {
      setRetrying(null);
    }
  };
  const actionsAvailable = Boolean(taskId && originalPrompt && payload.provider && envelope.parentId);
  const retryAvailable = actionsAvailable && (copy.canTryAgain || copy.canRetryWithStudio);
  return (
    <div className="rounded-md border border-warning/30 bg-warning/10 p-3 text-sm" role="alert">
      <p className="font-medium text-foreground">{copy.title}</p>
      <p className="mt-1 text-muted-foreground">{copy.body}</p>
      {retryAvailable || copy.settingsHref ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {retryAvailable && copy.canTryAgain ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={retrying !== null}
              onClick={() => void retry("personal")}
            >
              {retrying === "personal" ? "Retrying…" : "Try again"}
            </Button>
          ) : null}
          {retryAvailable && copy.canRetryWithStudio ? (
            <Button type="button" size="sm" disabled={retrying !== null} onClick={() => void retry("studio")}>
              {retrying === "studio" ? "Retrying…" : `Retry with ${CREDITS_NAME}`}
            </Button>
          ) : null}
          {copy.settingsHref ? (
            <Button asChild size="sm" variant={retryAvailable ? "outline" : "default"}>
              <Link to={copy.settingsHref}>Manage in Models settings</Link>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
