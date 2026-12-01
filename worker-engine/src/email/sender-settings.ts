import { getAppSetting } from "@/app-settings/app-settings.ts";

export interface EmailSenderAddress {
  fromEmail: string;
  replyTo: string;
}

/** Account mail (verification, password reset): admin settings `email.transactional_*`. */
export async function transactionalSenderAddress(): Promise<EmailSenderAddress> {
  return {
    fromEmail: await getAppSetting("email.transactional_from"),
    replyTo: await getAppSetting("email.transactional_reply_to"),
  };
}

/** Marketing (lifecycle) mail: admin settings `email.marketing_*`. */
export async function marketingSenderAddress(): Promise<EmailSenderAddress> {
  return {
    fromEmail: await getAppSetting("email.marketing_from"),
    replyTo: await getAppSetting("email.marketing_reply_to"),
  };
}
