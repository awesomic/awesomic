import { afterEach, describe, expect, test } from "bun:test";
import { bindAppSettings } from "@/app-settings/app-settings.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import type { EmailSenderRole } from "../email-layout.ts";
import { createMailtrapEmailSender, getMailtrapBulkConfigFromEnv, getMailtrapConfigFromEnv } from "../email-sender.ts";

afterEach(() => bindAppSettings(null));

/** Captures what one send posts to Mailtrap. */
async function sendOnce(config: ReturnType<typeof getMailtrapConfigFromEnv>, role?: EmailSenderRole) {
  if (!config) throw new Error("expected a Mailtrap config");
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const sender = createMailtrapEmailSender(config, (async (url, init) => {
    requests.push({ url: String(url), init: init ?? {} });
    return new Response("{}", { status: 200 });
  }) as typeof fetch);
  await sender.send({ to: "user@example.com", subject: "Hi", html: "<p>Hi</p>", text: "Hi", sender: role });
  return { url: requests[0]?.url, body: JSON.parse(String(requests[0]?.init.body)) };
}

describe("email sender", () => {
  test("skips a placeholder recipient without calling Mailtrap or throwing", async () => {
    const config = getMailtrapConfigFromEnv({ MAILTRAP_API_KEY: "token" } as NodeJS.ProcessEnv);
    if (!config) throw new Error("expected a Mailtrap config");
    let calls = 0;
    const sender = createMailtrapEmailSender(config, (async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch);
    await sender.send({
      to: "owner@0b7c3a52-5d0e-4f0e-9c1a-0d6f8e2b4a11.invalid",
      subject: "Hi",
      html: "<p>Hi</p>",
      text: "Hi",
    });
    expect(calls).toBe(0);
  });

  test("configures Mailtrap from the API key alone", () => {
    expect(getMailtrapConfigFromEnv({} as NodeJS.ProcessEnv)).toBeNull();
    expect(getMailtrapBulkConfigFromEnv({} as NodeJS.ProcessEnv)).toBeNull();
    expect(getMailtrapConfigFromEnv({ MAILTRAP_API_KEY: "token" } as NodeJS.ProcessEnv)).not.toBeNull();
  });

  test("the old sender env vars are ignored: addresses come from the admin settings", async () => {
    const row = (key: string, value: string) => ({ key, value, updated_by: null, updated_at: new Date() });
    bindAppSettings({
      query: (async () => ({
        rows: [
          row("email.transactional_from", "hello@app.example.com"),
          row("email.transactional_reply_to", "hello@example.com"),
          row("email.marketing_from", "hi@news.example.com"),
          row("email.marketing_reply_to", "hi@example.com"),
        ],
      })) as never,
    });
    const env = {
      MAILTRAP_API_KEY: "token",
      MAILTRAP_FROM_EMAIL: "noreply@awesomic.ai",
      MAILTRAP_REPLY_TO: "old@example.com",
      MAILTRAP_BULK_FROM_EMAIL: "old@news.example.com",
      MAILTRAP_BULK_REPLY_TO: "old-replies@example.com",
    } as NodeJS.ProcessEnv;

    const transactional = await sendOnce(getMailtrapConfigFromEnv(env));
    expect(transactional.url).toBe("https://send.api.mailtrap.io/api/send");
    expect(transactional.body.from.email).toBe("hello@app.example.com");
    expect(transactional.body.reply_to).toEqual({ email: "hello@example.com" });

    const marketing = await sendOnce(getMailtrapBulkConfigFromEnv(env));
    expect(marketing.url).toBe("https://bulk.api.mailtrap.io/api/send");
    expect(marketing.body.from.email).toBe("hi@news.example.com");
    expect(marketing.body.reply_to).toEqual({ email: "hi@example.com" });
  });

  test("account mail uses the account pair, each empty field falling back to the transactional one", async () => {
    const row = (key: string, value: string) => ({ key, value, updated_by: null, updated_at: new Date() });
    const config = getMailtrapConfigFromEnv({ MAILTRAP_API_KEY: "token" } as NodeJS.ProcessEnv);
    const bind = (rows: ReturnType<typeof row>[]) => bindAppSettings({ query: (async () => ({ rows })) as never });
    const transactional = [
      row("email.transactional_from", "team@app.example.com"),
      row("email.transactional_reply_to", "team@example.com"),
    ];

    bind(transactional);
    const unset = await sendOnce(config, "account");
    expect(unset.body.from.email).toBe("team@app.example.com");
    expect(unset.body.reply_to).toEqual({ email: "team@example.com" });

    bind([...transactional, row("email.account_from", "team@mail.example.com")]);
    const fromOnly = await sendOnce(config, "account");
    expect(fromOnly.body.from.email).toBe("team@mail.example.com");
    expect(fromOnly.body.reply_to).toEqual({ email: "team@example.com" });

    bind([
      ...transactional,
      row("email.account_from", "team@mail.example.com"),
      row("email.account_reply_to", "help@example.io"),
    ]);
    const account = await sendOnce(config, "account");
    expect(account.body.from.email).toBe("team@mail.example.com");
    expect(account.body.reply_to).toEqual({ email: "help@example.io" });
    expect(account.body.sender).toBeUndefined();
    const other = await sendOnce(config);
    expect(other.body.from.email).toBe("team@app.example.com");
    expect(other.body.reply_to).toEqual({ email: "team@example.com" });
  });

  test("with no settings row, or no bound pool, sends use the registry default addresses", async () => {
    const config = getMailtrapBulkConfigFromEnv({ MAILTRAP_API_KEY: "token" } as NodeJS.ProcessEnv);
    expect((await sendOnce(config)).body.from.email).toBe(instanceDefaults.emailSenders.marketingFrom);

    bindAppSettings({ query: (async () => ({ rows: [] })) as never });
    const transactional = await sendOnce(getMailtrapConfigFromEnv({ MAILTRAP_API_KEY: "token" } as NodeJS.ProcessEnv));
    expect(transactional.body.from.email).toBe(instanceDefaults.emailSenders.transactionalFrom);
    expect(transactional.body.reply_to).toEqual({ email: instanceDefaults.emailSenders.transactionalReplyTo });
  });

  test("the bulk key, name and URL overrides still apply", () => {
    expect(
      getMailtrapBulkConfigFromEnv({
        MAILTRAP_API_KEY: "token",
        MAILTRAP_BULK_API_KEY: "bulk-token",
        MAILTRAP_BULK_FROM_NAME: "Awesomic News",
        MAILTRAP_BULK_API_URL: "https://bulk.api.mailtrap.test/api/send",
      } as NodeJS.ProcessEnv),
    ).toMatchObject({
      apiKey: "bulk-token",
      fromName: "Awesomic News",
      apiUrl: "https://bulk.api.mailtrap.test/api/send",
    });
  });

  test("refuses to send without a sender address", async () => {
    const sender = createMailtrapEmailSender(
      { apiKey: "token", apiUrl: "https://send.api.mailtrap.test/api/send", address: async () => ({ fromEmail: "" }) },
      (async () => new Response("{}")) as unknown as typeof fetch,
    );
    await expect(sender.send({ to: "user@example.com", subject: "Hi", html: "", text: "" })).rejects.toThrow(
      "no sender address",
    );
  });

  test("sends email through Mailtrap REST API", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const sender = createMailtrapEmailSender(
      {
        apiKey: "token",
        fromName: "Awesomic",
        address: async () => ({ fromEmail: "noreply@example.com", replyTo: "support@example.com" }),
        apiUrl: "https://send.api.mailtrap.test/api/send",
      },
      (async (url, init) => {
        requests.push({ url: String(url), init: init ?? {} });
        return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
      }) as typeof fetch,
    );

    await sender.send({
      to: "user@example.com",
      subject: "Reset your password",
      html: "<p>Reset</p>",
      text: "Reset",
    });

    expect(requests).toHaveLength(1);
    // Every send has a deadline (`EMAIL_SEND_TIMEOUT_MS`), not yet passed.
    expect(requests[0]?.init.signal).toBeInstanceOf(AbortSignal);
    expect(requests[0]?.init.signal?.aborted).toBe(false);
    expect(requests[0]?.url).toBe("https://send.api.mailtrap.test/api/send");
    expect(requests[0]?.init.method).toBe("POST");
    expect((requests[0]?.init.headers as Record<string, string>).Authorization).toBe("Bearer token");
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      from: { email: "noreply@example.com", name: "Awesomic" },
      to: [{ email: "user@example.com" }],
      subject: "Reset your password",
      html: "<p>Reset</p>",
      text: "Reset",
      reply_to: { email: "support@example.com" },
    });
  });

  test("throws when Mailtrap rejects a message", async () => {
    const sender = createMailtrapEmailSender(
      {
        apiKey: "token",
        address: async () => ({ fromEmail: "noreply@example.com" }),
        apiUrl: "https://send.api.mailtrap.test/api/send",
      },
      (async () => new Response("bad sender", { status: 422 })) as unknown as typeof fetch,
    );

    await expect(
      sender.send({
        to: "user@example.com",
        subject: "Reset your password",
        html: "<p>Reset</p>",
        text: "Reset",
      }),
    ).rejects.toThrow("Email send failed with HTTP 422");
  });

  test("passes custom headers through to Mailtrap", async () => {
    const bodies: unknown[] = [];
    const sender = createMailtrapEmailSender(
      {
        apiKey: "token",
        address: async () => ({ fromEmail: "noreply@example.com" }),
        apiUrl: "https://send.api.mailtrap.test/api/send",
      },
      (async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }) as typeof fetch,
    );

    await sender.send({ to: "user@example.com", subject: "Hi", html: "<p>Hi</p>", text: "Hi" });
    await sender.send({
      to: "user@example.com",
      subject: "Hi",
      html: "<p>Hi</p>",
      text: "Hi",
      headers: { "List-Unsubscribe": "<https://studio.example.test/u>" },
    });

    expect(bodies[0]).not.toHaveProperty("headers");
    expect((bodies[1] as { headers?: unknown }).headers).toEqual({
      "List-Unsubscribe": "<https://studio.example.test/u>",
    });
  });
});
