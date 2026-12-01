/**
 * The tiny server pages of the connect chain, shown in the system browser
 * between the app and Composio: "Connecting apps to <account> — Continue",
 * "Enter the code shown in the Awesomic app" (a chain handed to the system
 * browser), and the dead-end page for an expired or refused link. No app
 * chrome, no script, nothing loaded from elsewhere; the only form posts back to
 * this same origin.
 */

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#fafafa;color:#111}
main{max-width:420px;padding:32px 24px;text-align:center}
h1{font-size:20px;font-weight:600;margin:0 0 12px}
p{font-size:15px;line-height:1.5;color:#444;margin:0 0 24px}
form{display:flex;flex-direction:column;gap:12px;align-items:center}
input{font-size:24px;letter-spacing:6px;text-align:center;width:8em;padding:10px;border:1px solid #bbb;border-radius:10px}
button{font:inherit;border:0;cursor:pointer;background:#111;color:#fff;padding:12px 28px;border-radius:10px;font-weight:600}
p.warn{font-size:13px;color:#a33}
a.button{display:inline-block;background:#111;color:#fff;text-decoration:none;padding:12px 28px;border-radius:10px;font-weight:600}
@media (prefers-color-scheme:dark){body{background:#111;color:#f5f5f5}p{color:#bbb}a.button,button{background:#f5f5f5;color:#111}}
</style></head><body><main>${body}</main></body></html>`;
}

/**
 * A custom app's sign-in happens at that app's own authorization server, not at
 * our connection partner: the page names the app and the host it is about to open.
 */
export interface CustomAppSignIn {
  app: string;
  host: string;
}

function lede(appNames: string[], signIn?: CustomAppSignIn): string {
  if (signIn) return `You'll sign in to ${escapeHtml(signIn.app)} on ${escapeHtml(signIn.host)}'s sign-in page.`;
  const names = appNames.map(escapeHtml);
  return names.length === 1
    ? `You'll sign in to ${names[0]} on our connection partner's secure page.`
    : `${names.join(", ")}. You'll sign in to each one on our connection partner's secure page.`;
}

/** The account is named in full: a look-alike masked address is too easy to accept by mistake. */
function heading(email: string): string {
  return `<h1>Connecting apps to Awesomic account ${escapeHtml(email)}</h1>`;
}

export function connectContinuePage(input: {
  email: string;
  appNames: string[];
  continueHref: string;
  signIn?: CustomAppSignIn;
}): Response {
  const html = page(
    "Connect apps to Awesomic",
    `${heading(input.email)}
<p>${lede(input.appNames, input.signIn)}</p>
<a class="button" href="${escapeHtml(input.continueHref)}">Continue</a>`,
  );
  return new Response(html, { status: 200, headers: PAGE_HEADERS });
}

/**
 * A chain handed to the system browser: the person types the code the Awesomic
 * app showed them when they pressed Connect. Someone who only sent them this
 * link cannot make that code appear in their app.
 */
export function connectCodePage(input: {
  email: string;
  appNames: string[];
  formAction: string;
  wrongCode: boolean;
  signIn?: CustomAppSignIn;
}): Response {
  const html = page(
    "Connect apps to Awesomic",
    `${heading(input.email)}
<p>${lede(input.appNames, input.signIn)}</p>
<form method="post" action="${escapeHtml(input.formAction)}">
<label for="code">Enter the 6-digit code shown in the Awesomic app</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required autofocus>
<button type="submit">Continue</button>
</form>
${input.wrongCode ? "<p>That code didn't match. Check the code in the Awesomic app and try again.</p>" : ""}
<p class="warn">Only continue if you pressed Connect in your own Awesomic app and this is your account. If someone sent you this link or a code, close this page.</p>`,
  );
  return new Response(html, { status: input.wrongCode ? 400 : 200, headers: PAGE_HEADERS });
}

type ConnectDeadEnd = "expired" | "other_account" | "signed_out" | "code_locked" | "too_many" | "busy";

const DEAD_ENDS: Record<ConnectDeadEnd, { title: string; body: string }> = {
  expired: {
    title: "This link has expired",
    body: "Go back to Awesomic and choose the apps to connect again.",
  },
  other_account: {
    title: "This link is for a different Awesomic account",
    body: "You're signed in to another account in this browser. Start connecting from the account you want the apps on.",
  },
  signed_out: {
    title: "Sign in to connect apps",
    body: "This link only works in the browser where you're signed in to Awesomic. Sign in, then choose the apps to connect again.",
  },
  code_locked: {
    title: "Too many wrong codes",
    body: "This link is closed. Go back to Awesomic and choose the apps to connect again.",
  },
  too_many: {
    title: "Slow down a little",
    body: "This link was opened too many times. Go back to Awesomic and choose the apps to connect again.",
  },
  busy: {
    title: "Still getting your sign-in ready",
    body: "This sign-in is being prepared in another tab. Wait a moment, then reload this page.",
  },
};

const DEAD_END_STATUS: Record<ConnectDeadEnd, number> = {
  expired: 410,
  other_account: 403,
  signed_out: 403,
  code_locked: 403,
  too_many: 429,
  busy: 409,
};

export function connectDeadEndPage(kind: ConnectDeadEnd, extraHeaders: Record<string, string> = {}): Response {
  const copy = DEAD_ENDS[kind];
  return new Response(page(copy.title, `<h1>${escapeHtml(copy.title)}</h1><p>${escapeHtml(copy.body)}</p>`), {
    status: DEAD_END_STATUS[kind],
    headers: { ...PAGE_HEADERS, ...extraHeaders },
  });
}
