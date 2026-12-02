import { getAppSetting } from "@/app-settings/app-settings.ts";

export interface EmailSenderAddress {
  fromEmail: string;
  replyTo: string;
}

/** Every mail the transactional stream sends without a role: admin settings `email.transactional_*`. */
export async function transactionalSenderAddress(): Promise<EmailSenderAddress> {
  return {
    fromEmail: await getAppSetting("email.transactional_from"),
    replyTo: await getAppSetting("email.transactional_reply_to"),
  };
}

/**
 * Account mail (sign-up verification, password reset, verify access, teammate invite, Facebook email
 * confirmation): admin settings `email.account_*`, each falling back to its transactional value while empty,
 * so an unset pair changes nothing.
 */
export async function accountSenderAddress(): Promise<EmailSenderAddress> {
  const [transactional, fromEmail, replyTo] = await Promise.all([
    transactionalSenderAddress(),
    getAppSetting("email.account_from"),
    getAppSetting("email.account_reply_to"),
  ]);
  return { fromEmail: fromEmail || transactional.fromEmail, replyTo: replyTo || transactional.replyTo };
}

/** Marketing (lifecycle) mail: admin settings `email.marketing_*`. */
export async function marketingSenderAddress(): Promise<EmailSenderAddress> {
  return {
    fromEmail: await getAppSetting("email.marketing_from"),
    replyTo: await getAppSetting("email.marketing_reply_to"),
  };
}
