import { describe, expect, test } from "bun:test";
import { connectCodePage, connectContinuePage, connectDeadEndPage } from "./app-connect-page.ts";

async function lede(appNames: string[]): Promise<string> {
  const html = await connectContinuePage({ email: "ann@example.com", appNames, continueHref: "/next" }).text();
  return html.match(/<p>(.*)<\/p>/)?.[1] ?? "";
}

describe("connect continue page", () => {
  test("one app is named in the sentence, not as a list of one", async () => {
    expect(await lede(["Gmail"])).toBe("You'll sign in to Gmail on our connection partner's secure page.");
  });

  test("several apps are listed and signed in to one by one", async () => {
    expect(await lede(["Gmail", "Google Calendar"])).toBe(
      "Gmail, Google Calendar. You'll sign in to each one on our connection partner's secure page.",
    );
  });

  test("app names are escaped", async () => {
    expect(await lede(["<b>X</b>"])).toBe(
      "You'll sign in to &lt;b&gt;X&lt;/b&gt; on our connection partner's secure page.",
    );
  });

  test("names the account in full, never a look-alike mask", async () => {
    const html = await connectContinuePage({
      email: "victim@gmail.com",
      appNames: ["Gmail"],
      continueHref: "/n",
    }).text();
    expect(html).toContain("Awesomic account victim@gmail.com");
    expect(html).not.toContain("***");
  });
});

describe("connect code page", () => {
  test("asks for the app's code in a same-origin form and names the account in full", async () => {
    const response = connectCodePage({
      email: "starter@example.com",
      appNames: ["Gmail"],
      formAction: "/api/apps/connections/go",
      wrongCode: false,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("form-action 'self'");
    const html = await response.text();
    expect(html).toContain('<form method="post" action="/api/apps/connections/go">');
    expect(html).toContain('name="code"');
    expect(html).toContain("starter@example.com");
    expect(html).toContain("If someone sent you this link or a code");
  });

  test("a wrong code re-asks with a 400", async () => {
    const response = connectCodePage({ email: "a@b.co", appNames: ["Gmail"], formAction: "/x", wrongCode: true });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("didn't match");
  });

  test("a locked chain and a flood of visits are dead ends with their own status", () => {
    expect(connectDeadEndPage("code_locked").status).toBe(403);
    expect(connectDeadEndPage("too_many").status).toBe(429);
    expect(connectDeadEndPage("expired").status).toBe(410);
  });
});
