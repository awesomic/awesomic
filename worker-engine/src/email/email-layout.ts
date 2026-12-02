/**
 * The shared Awesomic email frame: a full HTML document with a table layout, the logo, one white card and a
 * footer. Lifecycle emails (`lifecycle-email-template.ts`) and the account and alert emails
 * (`buildFramedEmail`) all render through `renderEmailHtml`. Pure: the logo URL is the caller's.
 */

/** Which admin sender pair a message goes out from; unset = the mailer's own pair (`email-sender.ts`). */
export type EmailSenderRole = "account";

export interface EmailBody {
  subject: string;
  html: string;
  text: string;
  sender?: EmailSenderRole;
}

export const EMAIL_POSTAL_ADDRESS = "Awesomic Inc. · 156 2nd St, Office 416, San Francisco, CA 94105, US";

/** The Awesomic symbol served by the app (`ui/public/icons/icon-192.png`); a PNG, since mail clients drop SVG. */
const EMAIL_LOGO_PATH = "/icons/icon-192.png";

export const EMAIL_FONT = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

/** The logo on `origin`, or null unless it is HTTPS: a local `http://` origin would mail a broken image. */
export function emailLogoUrl(origin: string | null): string | null {
  if (!origin?.startsWith("https://")) return null;
  return new URL(EMAIL_LOGO_PATH, origin).toString();
}

export function emailParagraphHtml(innerHtml: string): string {
  return `<p style="margin:0 0 16px;${EMAIL_FONT}font-size:16px;line-height:24px;color:#18181b;">${innerHtml}</p>`;
}

/** The call-to-action button, then the same link as plain text for clients that hide or break buttons. */
export function emailButtonHtml(label: string, url: string): string {
  const href = escapeHtml(url);
  return [
    `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 16px;"><tr>`,
    `<td style="background:#18181b;border-radius:8px;"><a href="${href}" style="display:inline-block;padding:12px 20px;${EMAIL_FONT}font-size:16px;font-weight:600;color:#ffffff;text-decoration:none;">${escapeHtml(label)}</a></td>`,
    `</tr></table>`,
    `<p style="margin:0 0 24px;${EMAIL_FONT}font-size:13px;line-height:20px;color:#71717a;word-break:break-all;">Or copy this link: <a href="${href}" style="color:#71717a;text-decoration:underline;">${href}</a></p>`,
  ].join("");
}

interface EmailFrame {
  subject: string;
  /** Inbox preview line; hidden in the body. */
  preheader?: string;
  logoUrl: string | null;
  /** The card's content, already HTML. */
  contentHtml: readonly string[];
  /** Footer lines, already HTML, each its own paragraph. */
  footerHtml: readonly string[];
}

export function renderEmailHtml(frame: EmailFrame): string {
  const footer = frame.footerHtml.map(
    (line, index) => `<p style="margin:0${index < frame.footerHtml.length - 1 ? " 0 8px" : ""};">${line}</p>`,
  );
  return [
    "<!DOCTYPE html>",
    `<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<title>${escapeHtml(frame.subject)}</title></head>`,
    `<body style="margin:0;padding:0;background:#f4f4f5;">`,
    frame.preheader
      ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(frame.preheader)}</div>`
      : "",
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;">`,
    `<tr><td align="center" style="padding:32px 16px;">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">`,
    frame.logoUrl
      ? `<tr><td style="padding:0 8px 16px;"><img src="${escapeHtml(frame.logoUrl)}" width="40" height="40" alt="Awesomic" style="display:block;width:40px;height:40px;border:0;"></td></tr>`
      : "",
    `<tr><td style="background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:32px;">`,
    ...frame.contentHtml,
    `</td></tr>`,
    `<tr><td style="padding:24px 8px 0;${EMAIL_FONT}font-size:12px;line-height:18px;color:#71717a;text-align:center;">`,
    ...footer,
    `</td></tr></table></td></tr></table></body></html>`,
  ].join("");
}

/** A body block of a framed email: a paragraph, a paragraph led by a bold sentence, or a bare link. */
type FramedEmailBlock = string | { bold: string; text: string } | { link: string };

interface FramedEmailInput {
  subject: string;
  logoUrl: string | null;
  /** Before the button. */
  intro: readonly FramedEmailBlock[];
  button: { label: string; url: string };
  /** After the button: expiry notes, "ignore this email". */
  outro: readonly FramedEmailBlock[];
}

function framedBlockHtml(block: FramedEmailBlock): string {
  if (typeof block === "string") return emailParagraphHtml(escapeHtml(block));
  if ("bold" in block)
    return emailParagraphHtml(`<strong>${escapeHtml(block.bold)}</strong> ${escapeHtml(block.text)}`);
  const href = escapeHtml(block.link);
  return emailParagraphHtml(
    `<a href="${href}" style="color:#18181b;text-decoration:underline;word-break:break-all;">${href}</a>`,
  );
}

function framedBlockText(block: FramedEmailBlock): string {
  if (typeof block === "string") return block;
  if ("bold" in block) return `${block.bold} ${block.text}`;
  return block.link;
}

/**
 * An account or alert email in the shared frame: the intro, one button with its plain-text link, the outro and
 * the postal-address footer. The text part keeps the link as `Label: url` and ends with the same footer.
 */
export function buildFramedEmail(input: FramedEmailInput): EmailBody {
  const html = renderEmailHtml({
    subject: input.subject,
    logoUrl: input.logoUrl,
    contentHtml: [
      ...input.intro.map(framedBlockHtml),
      emailButtonHtml(input.button.label, input.button.url),
      ...input.outro.map(framedBlockHtml),
    ],
    footerHtml: [escapeHtml(EMAIL_POSTAL_ADDRESS)],
  });
  const paragraphs = (blocks: readonly FramedEmailBlock[]) => blocks.flatMap((block) => [framedBlockText(block), ""]);
  const text = [
    ...paragraphs(input.intro),
    `${input.button.label}: ${input.button.url}`,
    "",
    ...paragraphs(input.outro),
    "--",
    EMAIL_POSTAL_ADDRESS,
  ].join("\n");
  return { subject: input.subject, html, text };
}
