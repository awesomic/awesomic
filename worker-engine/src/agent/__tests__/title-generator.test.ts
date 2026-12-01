import { describe, expect, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import {
  type AnthropicLike,
  buildHistoryForPrompt,
  fitsTitleLimits,
  generateTaskTitleFromHistory,
  MAX_TITLE_CHARS,
  MAX_TITLE_WORDS,
  sanitizeTitle,
  type TitleHistoryMessage,
} from "../title-generator.ts";

describe("sanitizeTitle", () => {
  test("strips wrapping quotes (ascii + smart + guillemets)", () => {
    expect(sanitizeTitle('"Generate chat title"')).toBe("Generate chat title");
    expect(sanitizeTitle("«Назва чату»")).toBe("Назва чату");
    expect(sanitizeTitle("“Catchy label”")).toBe("Catchy label");
  });

  test("drops a leading 'Title:' / 'Назва:' prefix", () => {
    expect(sanitizeTitle("Title: Onboarding deck")).toBe("Onboarding deck");
    expect(sanitizeTitle("Назва — Лендінг для SaaS")).toBe("Лендінг для SaaS");
  });

  test("strips trailing punctuation", () => {
    expect(sanitizeTitle("Onboarding deck.")).toBe("Onboarding deck");
    expect(sanitizeTitle("Чи готовий лендінг?")).toBe("Чи готовий лендінг");
  });

  test("strips a leading markdown heading marker (title derived from an H1)", () => {
    // Prod 2026-05-27: a doc task was titled "# Why Month-End Close…" — the H1
    // hash leaked into the chat label.
    expect(sanitizeTitle("### Onboarding deck")).toBe("Onboarding deck");
    expect(sanitizeTitle("# Month-end close")).toBe("Month-end close");
  });

  test("returns null for empty / whitespace", () => {
    expect(sanitizeTitle("")).toBeNull();
    expect(sanitizeTitle("   ")).toBeNull();
    expect(sanitizeTitle('""')).toBeNull();
    expect(sanitizeTitle("🚀")).toBeNull();
  });

  test("last-resort cut keeps the whole words that fit — never a mid-word cut or an ellipsis", () => {
    // The old 3-8 word prompt produced labels like these; a phone row showed "Мобільний застосунок для дост…".
    expect(sanitizeTitle("Мобільний застосунок для доставки їжі з картою кур'єрів")).toBe("Мобільний застосунок");
    expect(sanitizeTitle("Landing page for a small coffee shop in Kyiv")).toBe("Landing page for a small");
    expect(sanitizeTitle("Ідеї логотипу для пекарні в старому місті")).toBe("Ідеї логотипу для пекарні");
    expect(sanitizeTitle("Why Month-End Close Still Takes Finance Teams 10 Days")).toBe(
      "Why Month-End Close Still Takes",
    );
    expect(sanitizeTitle("Brand refresh — logo, palette and typography")).toBe("Brand refresh — logo, palette");
    for (const raw of [
      "Мобільний застосунок для доставки їжі з картою кур'єрів",
      "Redesign the onboarding flow for the enterprise analytics dashboard",
      "Why Month-End Close Still Takes Finance Teams 10 Days",
    ]) {
      const title = sanitizeTitle(raw);
      expect(fitsTitleLimits(title!)).toBe(true);
      expect(title!.length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
      expect(title!.split(" ").length).toBeLessThanOrEqual(MAX_TITLE_WORDS);
      expect(title!.endsWith("…")).toBe(false);
    }
  });

  test("never trims words or punctuation inside a title that fits", () => {
    expect(sanitizeTitle("Designs for AI")).toBe("Designs for AI");
    expect(sanitizeTitle("What to write about")).toBe("What to write about");
    expect(sanitizeTitle("Brand refresh — logo, palette")).toBe("Brand refresh — logo, palette");
  });

  test("counts characters in code points, like the cut", () => {
    // Astral letters take two UTF-16 units each; the limit is on characters.
    const astral = "𝐀".repeat(MAX_TITLE_CHARS - 1);
    expect(astral.length).toBeGreaterThan(MAX_TITLE_CHARS);
    expect(fitsTitleLimits(astral)).toBe(true);
    expect(sanitizeTitle(astral)).toBe(astral);
  });

  test("hard-cuts a single word longer than the cap", () => {
    const title = sanitizeTitle("a".repeat(120));
    expect(title).toBe("a".repeat(MAX_TITLE_CHARS));
    expect(sanitizeTitle(`${"b".repeat(MAX_TITLE_CHARS - 1)}-tail`)).toBe("b".repeat(MAX_TITLE_CHARS - 1));
  });

  test("keeps only the first line and drops emoji and bold markers", () => {
    expect(sanitizeTitle("Logo ideas\nThis title captures the request.")).toBe("Logo ideas");
    expect(sanitizeTitle("🎨 **Logo ideas** ✨")).toBe("Logo ideas");
  });

  test("strips quotes only when they wrap the whole title; a balanced inner quote stays", () => {
    expect(sanitizeTitle('Review "Q3 plan"')).toBe('Review "Q3 plan"');
    expect(sanitizeTitle("Сайт для «Кава»")).toBe("Сайт для «Кава»");
    expect(sanitizeTitle('"Q3" vs "Q4"')).toBe('"Q3" vs "Q4"');
    expect(sanitizeTitle('"Logo ideas".')).toBe("Logo ideas");
    expect(sanitizeTitle("„Ідеї логотипу“")).toBe("Ідеї логотипу");
  });

  test("strips a repeated 'Title:' prefix and a heading marker after it", () => {
    expect(sanitizeTitle("Title: Title: Logo ideas")).toBe("Logo ideas");
    expect(sanitizeTitle("Title: # Foo")).toBe("Foo");
    expect(sanitizeTitle('# Title: "Foo"')).toBe("Foo");
  });

  test("is idempotent on tricky input, so a stored title never looks unsettled to the updater", () => {
    const tricky = [
      'Review "Q3 plan"',
      "Сайт для «Кава»",
      '"Logo ideas".',
      '"Logo ideas."',
      "Title: Title: X",
      "Title: # Foo",
      '"Q3" vs "Q4"',
      'Review "Q3 plan for the marketing team" next quarter',
      "Landing for «Кава» and some more words here today",
      "«Дуже довга назва для сайту кав'ярні у Львові»",
      "Мобільний «застосунок» для доставки їжі з картою",
      "Review “Q3 plan” for the marketing team now",
      "🚀 Launch plan for the new product line 🚀",
      `${"x".repeat(40)}"`,
      "ab😀".repeat(20),
      "Brand refresh — logo, palette and typography",
      "KEEP — same topic",
    ];
    for (const raw of tricky) {
      const once = sanitizeTitle(raw) ?? "";
      expect(once).not.toBe("");
      expect(sanitizeTitle(once)).toBe(once);
      expect(fitsTitleLimits(once)).toBe(true);
    }
  });

  test("leaves a title that already fits unchanged (idempotent)", () => {
    for (const title of ["Pitch deck for investors", "Лендінг для кав'ярні", "Logo ideas", "SaaS pricing page"]) {
      expect(sanitizeTitle(title)).toBe(title);
    }
  });
});

describe("buildHistoryForPrompt", () => {
  test("keeps the last MAX_HISTORY_MESSAGES (30) entries", () => {
    const history: TitleHistoryMessage[] = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      text: `msg-${i}`,
    }));
    const out = buildHistoryForPrompt(history);
    expect(out.length).toBeLessThanOrEqual(30);
    // The latest message is always retained.
    expect(out.at(-1)!.text).toBe("msg-39");
  });

  test("clips overly long single messages", () => {
    const history: TitleHistoryMessage[] = [{ role: "user", text: "x".repeat(5_000) }];
    const out = buildHistoryForPrompt(history);
    expect(out).toHaveLength(1);
    expect(out[0]!.text.endsWith("…")).toBe(true);
    expect(out[0]!.text.length).toBeLessThanOrEqual(2_001);
  });

  test("drops blank entries", () => {
    const history: TitleHistoryMessage[] = [
      { role: "user", text: "  " },
      { role: "assistant", text: "real reply" },
    ];
    const out = buildHistoryForPrompt(history);
    expect(out).toHaveLength(1);
    expect(out[0]!.text).toBe("real reply");
  });
});

describe("generateTaskTitleFromHistory", () => {
  /** Replies in order; the last one repeats. */
  function stubClient(...replies: string[]): AnthropicLike & { calls: Anthropic.MessageCreateParamsNonStreaming[] } {
    const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
    return {
      calls,
      messages: {
        create: async (args: Anthropic.MessageCreateParamsNonStreaming) => {
          calls.push(args);
          const text = replies[Math.min(calls.length - 1, replies.length - 1)];
          return {
            content: [{ type: "text", text }],
          } as unknown as Anthropic.Message;
        },
      },
    };
  }

  test("returns sanitized Haiku output", async () => {
    const client = stubClient('"Onboarding flow for new users."');
    const title = await generateTaskTitleFromHistory(
      [
        { role: "user", text: "Make me an onboarding flow" },
        { role: "assistant", text: "Sure — what audience?" },
        { role: "user", text: "New SaaS signups" },
      ],
      { client },
    );
    expect(title).toBe("Onboarding flow for new users");
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]!.model).toBe("claude-haiku-4-5-20251001");
    const userMsg = client.calls[0]!.messages[0]!;
    expect(typeof userMsg.content === "string" ? userMsg.content : "").toContain("New SaaS signups");
  });

  test("returns null when history collapses to empty", async () => {
    const client = stubClient("ignored");
    const title = await generateTaskTitleFromHistory([{ role: "user", text: "   " }], { client });
    expect(title).toBeNull();
    expect(client.calls).toHaveLength(0);
  });

  test("uses the configured fast-model override", async () => {
    const originalFastModel = process.env.FAST_MODEL;
    process.env.FAST_MODEL = "claude-fast-title-test";
    try {
      const client = stubClient("Configured model title");
      await generateTaskTitleFromHistory([{ role: "user", text: "Name this chat" }], { client });

      expect(client.calls[0]!.model).toBe("claude-fast-title-test");
    } finally {
      if (originalFastModel === undefined) delete process.env.FAST_MODEL;
      else process.env.FAST_MODEL = originalFastModel;
    }
  });

  test("fresh mode asks for a short title in the user's language", async () => {
    const client = stubClient("Logo ideas");
    await generateTaskTitleFromHistory([{ role: "user", text: "Need logo ideas" }], { client });
    const system = String(client.calls[0]!.system);
    expect(system).toContain("2-5 plain words");
    expect(system).toContain(`at most ${MAX_TITLE_CHARS} characters`);
    expect(system).toContain("language of the user's messages");
    expect(system).not.toContain("KEEP");
  });

  test("recheck mode sends the current title and resolves KEEP to null", async () => {
    const history: TitleHistoryMessage[] = [{ role: "user", text: "Make the hero darker" }];
    for (const reply of ["KEEP", "keep.", '"KEEP"', "KEEP — same topic", "Keep the current title"]) {
      const client = stubClient(reply);
      expect(await generateTaskTitleFromHistory(history, { client, currentTitle: "Coffee shop landing" })).toBeNull();
      const userMsg = client.calls[0]!.messages[0]!;
      expect(typeof userMsg.content === "string" ? userMsg.content : "").toContain(
        "Current title: Coffee shop landing",
      );
      expect(String(client.calls[0]!.system)).toContain("Reply with exactly KEEP");
    }
  });

  test("recheck mode: a new title that starts with the word Keep is not read as KEEP", async () => {
    for (const reply of ["Keep-alive settings", "Keep app landing", "Keeping notes app"]) {
      const client = stubClient(reply);
      expect(
        await generateTaskTitleFromHistory([{ role: "user", text: "Now the server" }], {
          client,
          currentTitle: "Coffee shop landing",
        }),
      ).toBe(reply);
    }
  });

  test("recheck mode: KEEP with a separated explanation still keeps the title", async () => {
    for (const reply of ["**KEEP**", "KEEP: same topic", "KEEP (same work)", "KEEP, refinement", "KEEP - same topic"]) {
      const client = stubClient(reply);
      expect(
        await generateTaskTitleFromHistory([{ role: "user", text: "Tweak footer" }], {
          client,
          currentTitle: "Coffee shop landing",
        }),
      ).toBeNull();
    }
  });

  test("fresh mode never reads a title as KEEP: a chat about the Keep app still gets named", async () => {
    const client = stubClient("Keep app landing");
    expect(await generateTaskTitleFromHistory([{ role: "user", text: "Landing for Keep" }], { client })).toBe(
      "Keep app landing",
    );
  });

  test("recheck mode returns null when the model echoes the current title", async () => {
    const client = stubClient("coffee shop landing");
    const title = await generateTaskTitleFromHistory([{ role: "user", text: "Tweak footer" }], {
      client,
      currentTitle: "Coffee shop landing",
    });
    expect(title).toBeNull();
  });

  test("recheck mode returns the new title when the topic changed", async () => {
    const client = stubClient("Investor pitch deck");
    const title = await generateTaskTitleFromHistory([{ role: "user", text: "Now build my pitch deck" }], {
      client,
      currentTitle: "Coffee shop landing",
    });
    expect(title).toBe("Investor pitch deck");
  });

  test("an over-long reply gets one shorten call with the long title as context", async () => {
    const client = stubClient("Why Month-End Close Still Takes Finance Teams 10 Days", "Slow month-end close");
    const title = await generateTaskTitleFromHistory(
      [{ role: "user", text: "Write a post on why month-end close still takes finance teams 10 days" }],
      { client },
    );
    expect(title).toBe("Slow month-end close");
    expect(client.calls).toHaveLength(2);
    expect(String(client.calls[1]!.system)).toContain("You shorten a chat title");
    expect(client.calls[1]!.messages[0]!.content).toBe(
      "Too long: Why Month-End Close Still Takes Finance Teams 10 Days\n\nShorter title:",
    );
  });

  test("Ukrainian: the shorten call keeps the language", async () => {
    const client = stubClient("Мобільний застосунок для доставки їжі з картою кур'єрів", "Застосунок доставки їжі");
    const title = await generateTaskTitleFromHistory(
      [{ role: "user", text: "Зроби мобільний застосунок для доставки їжі з картою кур'єрів" }],
      { client },
    );
    expect(title).toBe("Застосунок доставки їжі");
    expect(client.calls).toHaveLength(2);
  });

  test("a reply that fits makes no shorten call", async () => {
    const client = stubClient("Logo ideas");
    expect(await generateTaskTitleFromHistory([{ role: "user", text: "Need logo ideas" }], { client })).toBe(
      "Logo ideas",
    );
    expect(client.calls).toHaveLength(1);
  });

  test("still too long after the retry → last-resort word cut of the shorter reply", async () => {
    const client = stubClient(
      "Мобільний застосунок для доставки їжі з картою кур'єрів та оплатою",
      "Мобільний застосунок для доставки їжі з картою",
    );
    const title = await generateTaskTitleFromHistory([{ role: "user", text: "Застосунок доставки" }], { client });
    expect(title).toBe("Мобільний застосунок");
    expect(client.calls).toHaveLength(2);
  });

  test("a useless retry reply (empty, KEEP, longer) falls back to cutting the first title", async () => {
    for (const retry of ["", "KEEP", "Why Month-End Close Still Takes Finance Teams 10 Days and Weeks"]) {
      const client = stubClient("Landing page for a small coffee shop in Kyiv", retry);
      const title = await generateTaskTitleFromHistory([{ role: "user", text: "Coffee shop landing" }], { client });
      expect(title).toBe("Landing page for a small");
    }
  });

  test("a failed shorten call still yields the word-cut first title", async () => {
    let calls = 0;
    const client: AnthropicLike = {
      messages: {
        create: async () => {
          calls += 1;
          if (calls > 1) throw new Error("429");
          return {
            content: [{ type: "text", text: "Landing page for a small coffee shop in Kyiv" }],
          } as unknown as Anthropic.Message;
        },
      },
    };
    const title = await generateTaskTitleFromHistory([{ role: "user", text: "Coffee shop landing" }], { client });
    expect(title).toBe("Landing page for a small");
    expect(calls).toBe(2);
  });

  test("recheck mode: an over-long new title is shortened too", async () => {
    const client = stubClient("Investor pitch deck for the seed round with financials", "Seed round pitch deck");
    const title = await generateTaskTitleFromHistory([{ role: "user", text: "Now the pitch deck" }], {
      client,
      currentTitle: "Coffee shop landing",
    });
    expect(title).toBe("Seed round pitch deck");
  });
});
