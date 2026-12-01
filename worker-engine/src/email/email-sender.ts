import { marketingSenderAddress, transactionalSenderAddress } from "@/email/sender-settings.ts";
import { ExternalServiceError } from "@/shared/index.ts";

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Extra message headers, e.g. `List-Unsubscribe`; passed to Mailtrap's `headers`. */
  headers?: Record<string, string>;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<void>;
}

interface SenderAddress {
  fromEmail: string;
  replyTo?: string;
}

interface MailtrapConfig {
  apiKey: string;
  fromName?: string;
  apiUrl: string;
  /** Read at send time: the addresses are admin settings (`app-settings/registry.ts`). */
  address: () => Promise<SenderAddress>;
}

type FetchLike = typeof fetch;

/**
 * How long one send may take, the response included. A sign-up that requires its verification
 * email deletes the account it just created when the send fails, so the send must end well inside
 * the ad conversion's hold (`ad-conversions/conversions.ts`) that keeps the account unreported until then.
 */
export const EMAIL_SEND_TIMEOUT_MS = 30_000;

function trimEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

const MAILTRAP_BULK_DEFAULT_API_URL = "https://bulk.api.mailtrap.io/api/send";

/** Env carries only the key, name and URL; the addresses are admin settings. */
export function getMailtrapConfigFromEnv(env: NodeJS.ProcessEnv = process.env): MailtrapConfig | null {
  const apiKey = trimEnv(env.MAILTRAP_API_KEY);
  if (!apiKey) return null;

  return {
    apiKey,
    fromName: trimEnv(env.MAILTRAP_FROM_NAME),
    apiUrl: trimEnv(env.MAILTRAP_API_URL) ?? "https://send.api.mailtrap.io/api/send",
    address: transactionalSenderAddress,
  };
}

/** Marketing (lifecycle) mail goes on Mailtrap's Bulk stream; the key and sender name fall back to the transactional ones. */
export function getMailtrapBulkConfigFromEnv(env: NodeJS.ProcessEnv = process.env): MailtrapConfig | null {
  const apiKey = trimEnv(env.MAILTRAP_BULK_API_KEY) ?? trimEnv(env.MAILTRAP_API_KEY);
  if (!apiKey) return null;

  return {
    apiKey,
    fromName: trimEnv(env.MAILTRAP_BULK_FROM_NAME) ?? trimEnv(env.MAILTRAP_FROM_NAME),
    apiUrl: trimEnv(env.MAILTRAP_BULK_API_URL) ?? MAILTRAP_BULK_DEFAULT_API_URL,
    address: marketingSenderAddress,
  };
}

export function createMailtrapEmailSender(config: MailtrapConfig, fetchImpl: FetchLike = fetch): EmailSender {
  return {
    async send(message) {
      const { fromEmail, replyTo } = await config.address();
      if (!fromEmail) throw new ExternalServiceError("mailtrap", "Email send refused: no sender address is set");
      const headers: Record<string, string> = {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      };

      const response = await fetchImpl(config.apiUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          from: {
            email: fromEmail,
            ...(config.fromName ? { name: config.fromName } : {}),
          },
          to: [{ email: message.to }],
          subject: message.subject,
          html: message.html,
          text: message.text,
          ...(message.headers && Object.keys(message.headers).length > 0 ? { headers: message.headers } : {}),
          ...(replyTo ? { reply_to: { email: replyTo } } : {}),
        }),
        signal: AbortSignal.timeout(EMAIL_SEND_TIMEOUT_MS),
      });

      if (!response.ok) {
        let detail = "";
        try {
          detail = await response.text();
        } catch {
          detail = response.statusText;
        }
        throw new ExternalServiceError("mailtrap", `Email send failed with HTTP ${response.status}: ${detail}`);
      }

      const body = (await response.json().catch(() => null)) as { success?: unknown; errors?: unknown } | null;
      if (body?.success === false) {
        throw new ExternalServiceError("mailtrap", `Email send failed: ${JSON.stringify(body.errors ?? body)}`);
      }
    },
  };
}

export function createEmailSenderFromEnv(): EmailSender | null {
  const config = getMailtrapConfigFromEnv();
  return config ? createMailtrapEmailSender(config) : null;
}

export function createBulkEmailSenderFromEnv(): EmailSender | null {
  const config = getMailtrapBulkConfigFromEnv();
  return config ? createMailtrapEmailSender(config) : null;
}
