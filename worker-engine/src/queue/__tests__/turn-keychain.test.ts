import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { KeychainTurnRow } from "@/keychain/repository.ts";
import { chatSandboxName } from "@/sandbox/chat-sandbox-name.ts";
import { projectVmName } from "@/sandbox/project-vm-name.ts";
import { encryptKeychainValue } from "@/secrets/keychain.ts";
import {
  addTurnSecrets,
  emptyKeychain,
  formatKeychainPrompt,
  keychainTurnSandbox,
  type ResolveTurnKeychainInput,
  resolveTurnKeychain,
} from "../turn-keychain.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const TEAM = "22222222-2222-4222-8222-222222222222";
const AUTHOR = "33333333-3333-4333-8333-333333333333";
const TASK = "44444444-4444-4444-8444-444444444444";
const SESSION = "55555555-5555-4555-8555-555555555555";
const MESSAGE = "66666666-6666-4666-8666-666666666666";

let savedKey: string | undefined;
beforeEach(() => {
  savedKey = process.env.SOMIC_SECRET_ENC_KEY;
  process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.SOMIC_SECRET_ENC_KEY;
  else process.env.SOMIC_SECRET_ENC_KEY = savedKey;
});

let nextId = 0;
function entry(
  scope_type: "project" | "user" | "team",
  name: string,
  value: string,
  sealed: { host: string; header: string } | null = null,
): KeychainTurnRow {
  nextId += 1;
  const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(nextId).padStart(12, "0")}`;
  const scope_id = scope_type === "project" ? PROJECT : scope_type === "team" ? TEAM : AUTHOR;
  return {
    id,
    team_id: TEAM,
    scope_type,
    scope_id,
    name,
    ciphertext: encryptKeychainValue({ id, scopeType: scope_type, scopeId: scope_id, name }, value),
    sealed: sealed !== null,
    sealed_host: sealed?.host ?? null,
    sealed_header: sealed?.header ?? null,
  };
}

interface PoolScript {
  author?: string | null;
  member?: boolean;
  /** The project's creator is in a team group that sees only their own work. */
  creatorSeesOwn?: boolean;
  /** The turn's sender is. */
  authorSeesOwn?: boolean;
  rows?: KeychainTurnRow[];
  fail?: boolean;
}

function recordingPool(script: PoolScript) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      if (script.fail) throw new Error("connection refused");
      if (sql.includes("FROM agent_messages")) {
        if (!script.author) return { rows: [] };
        return {
          rows: [
            {
              id: MESSAGE,
              session_id: SESSION,
              task_id: TASK,
              role: "user",
              message_type: "message",
              content: { type: "message", role: "user", author: { id: script.author } },
            },
          ],
        };
      }
      if (sql.includes("FROM projects p")) {
        return {
          rows: [
            {
              team_id: TEAM,
              author_is_member: params[1] !== null && script.member !== false,
              author_sees_own: params[1] !== null && script.authorSeesOwn === true,
              creator_sees_own: script.creatorSeesOwn === true,
            },
          ],
        };
      }
      if (sql.includes("FROM keychain_entries")) {
        const userId = params[2];
        return {
          rows: (script.rows ?? []).filter((row) => row.scope_type !== "user" || row.scope_id === userId),
        };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return { pool: pool as unknown as PgPool, queries };
}

const warnings: string[] = [];
const log = { warn: (message: string, detail?: unknown) => warnings.push(`${message} ${JSON.stringify(detail)}`) };

function input(overrides: Partial<ResolveTurnKeychainInput> = {}): ResolveTurnKeychainInput {
  return {
    taskId: TASK,
    sessionId: SESSION,
    messageId: MESSAGE,
    projectId: PROJECT,
    personalEligible: true,
    sandbox: { name: projectVmName(PROJECT), publicEgress: true },
    ...overrides,
  };
}

const STRIPE = { host: "api.stripe.com", header: "authorization" };

describe("resolveTurnKeychain", () => {
  test("Project > User > Team into one env, with every value in the mask", async () => {
    const { pool } = recordingPool({
      author: AUTHOR,
      rows: [
        entry("team", "SHARED_KEY", "team-fake-value-0001"),
        entry("project", "SHARED_KEY", "project-fake-value-0001"),
        entry("user", "MY_TOKEN", "mine-fake-value-00001"),
        entry("team", "TEAM_ONLY_KEY", "team-only-fake-value-01"),
      ],
    });
    const keychain = await resolveTurnKeychain(pool, input(), log);
    expect(keychain.env).toEqual({
      MY_TOKEN: "mine-fake-value-00001",
      SHARED_KEY: "project-fake-value-0001",
      TEAM_ONLY_KEY: "team-only-fake-value-01",
    });
    expect(keychain.names.map(({ name, scope }) => [name, scope])).toEqual([
      ["MY_TOKEN", "user"],
      ["SHARED_KEY", "project"],
      ["TEAM_ONLY_KEY", "team"],
    ]);
    expect([...keychain.maskValues].sort()).toEqual(Object.values(keychain.env).sort());
    expect([...keychain.chatMaskValues].sort()).toEqual(Object.values(keychain.env).sort());
  });

  test("chat skips a plain setting's value but keeps a short password", async () => {
    const { pool } = recordingPool({
      author: AUTHOR,
      rows: [entry("project", "TEAM_ID", "acmeteam-0001"), entry("project", "DB_PASSWORD", "428193650274")],
    });
    const keychain = await resolveTurnKeychain(pool, input(), log);
    expect([...keychain.maskValues].sort()).toEqual(["428193650274", "acmeteam-0001"]);
    expect(keychain.chatMaskValues).toEqual(["428193650274"]);
  });

  test("the sender's own personal key reaches their turn; another member's personal key never does", async () => {
    const OTHER = "77777777-7777-4777-8777-777777777777";
    const othersKey = { ...entry("user", "THEIR_TOKEN", "theirs-fake-value-0001"), scope_id: OTHER };
    const { pool, queries } = recordingPool({
      author: AUTHOR,
      rows: [entry("user", "MY_TOKEN", "mine-fake-value-00001"), othersKey],
    });
    const keychain = await resolveTurnKeychain(pool, input(), log);
    expect(keychain.env).toEqual({ MY_TOKEN: "mine-fake-value-00001" });
    expect(keychain.names).toEqual([{ name: "MY_TOKEN", scope: "user", delivery: "readable" }]);
    expect(keychain.prompt).not.toContain("withheld");
    const entriesQuery = queries.find(({ sql }) => sql.includes("FROM keychain_entries"));
    expect(entriesQuery?.params[2]).toBe(AUTHOR);
  });

  test("a turn with no resolvable author gets no personal keys", async () => {
    const { pool } = recordingPool({ author: null, rows: [entry("user", "MY_TOKEN", "mine-fake-value-00001")] });
    const keychain = await resolveTurnKeychain(pool, input(), log);
    expect(keychain.env).toEqual({});
  });

  test("a scheduled run (personalEligible=false) gets project and team keys, never personal ones", async () => {
    const { pool, queries } = recordingPool({
      author: AUTHOR,
      rows: [
        entry("user", "MY_TOKEN", "mine-fake-value-00001"),
        entry("team", "TEAM_ONLY_KEY", "team-only-fake-value-01"),
      ],
    });
    const keychain = await resolveTurnKeychain(pool, input({ personalEligible: false }), log);
    expect(Object.keys(keychain.env)).toEqual(["TEAM_ONLY_KEY"]);
    expect(queries.some(({ sql }) => sql.includes("FROM agent_messages"))).toBe(false);
  });

  test("a guest outside the project's team gets project keys only", async () => {
    const { pool } = recordingPool({
      author: AUTHOR,
      member: false,
      rows: [
        entry("project", "PROJECT_KEY", "project-fake-value-0001"),
        entry("team", "TEAM_ONLY_KEY", "team-only-fake-value-01"),
        entry("user", "MY_TOKEN", "mine-fake-value-00001"),
      ],
    });
    const keychain = await resolveTurnKeychain(pool, input(), log);
    expect(Object.keys(keychain.env)).toEqual(["PROJECT_KEY"]);
  });

  test("a project made by someone whose group sees only their own work gets no team keys, sealed ones included", async () => {
    const rows = [
      entry("project", "PROJECT_KEY", "project-fake-value-0001"),
      entry("team", "TEAM_ONLY_KEY", "team-only-fake-value-01"),
      entry("team", "TEAM_SEALED_KEY", "team-sealed-fake-value-1", STRIPE),
      entry("user", "MY_TOKEN", "mine-fake-value-00001"),
    ];
    const keychain = await resolveTurnKeychain(
      recordingPool({ author: AUTHOR, creatorSeesOwn: true, rows }).pool,
      input(),
      log,
    );
    expect(Object.keys(keychain.env).sort()).toEqual(["MY_TOKEN", "PROJECT_KEY"]);
    expect(keychain.sealedRules).toEqual([]);
    // The same project made by anyone else keeps the team's keys.
    const shared = await resolveTurnKeychain(recordingPool({ author: AUTHOR, rows }).pool, input(), log);
    expect(Object.keys(shared.env)).toContain("TEAM_ONLY_KEY");
    expect(shared.sealedRules.length).toBe(1);
  });

  test("a sender whose group sees only their own work gets no team keys in a project shared with them", async () => {
    const rows = [
      entry("project", "PROJECT_KEY", "project-fake-value-0001"),
      entry("team", "TEAM_ONLY_KEY", "team-only-fake-value-01"),
    ];
    const keychain = await resolveTurnKeychain(
      recordingPool({ author: AUTHOR, authorSeesOwn: true, rows }).pool,
      input(),
      log,
    );
    expect(Object.keys(keychain.env)).toEqual(["PROJECT_KEY"]);
  });

  test("a personal key saved in another team never applies", async () => {
    const foreign = {
      ...entry("user", "MY_TOKEN", "mine-fake-value-00001"),
      team_id: "77777777-7777-4777-8777-777777777777",
    };
    const { pool } = recordingPool({ author: AUTHOR, rows: [foreign] });
    expect((await resolveTurnKeychain(pool, input(), log)).env).toEqual({});
  });

  test("an undecryptable entry is skipped with a warning naming its id only", async () => {
    const broken = { ...entry("project", "BROKEN_KEY", "broken-fake-value-0001"), ciphertext: "v1:bad:bad" };
    const { pool } = recordingPool({ rows: [broken, entry("project", "GOOD_KEY", "good-fake-value-00001")] });
    warnings.length = 0;
    const keychain = await resolveTurnKeychain(pool, input(), log);
    expect(Object.keys(keychain.env)).toEqual(["GOOD_KEY"]);
    expect(warnings.join("\n")).toContain(broken.id);
    expect(warnings.join("\n")).not.toContain("broken-fake-value");
  });

  test("a database failure leaves the turn without keys and without a keychain paragraph", async () => {
    const { pool } = recordingPool({ fail: true });
    const keychain = await resolveTurnKeychain(pool, input(), log);
    expect(keychain).toMatchObject({ env: {}, names: [], sealedRules: [], maskValues: [], prompt: null });
  });

  test("a projectless turn has no keychain", async () => {
    const { pool, queries } = recordingPool({});
    expect((await resolveTurnKeychain(pool, input({ projectId: null }), log)).prompt).toBeNull();
    expect(queries).toEqual([]);
  });

  test("an engine-name collision is dropped and reported as shadowed by the engine", async () => {
    const { pool } = recordingPool({ rows: [entry("project", "ANTHROPIC_API_KEY", "fake-anthropic-value-001")] });
    const keychain = await resolveTurnKeychain(pool, input(), log);
    expect(keychain.env).toEqual({});
    expect(keychain.names).toEqual([{ name: "ANTHROPIC_API_KEY", scope: null, delivery: "shadowed_by_engine" }]);
    expect(keychain.prompt).toContain("ANTHROPIC_API_KEY (not available: shadowed by the engine");
  });

  test("a stored shared key whose name the policy refuses is reported unavailable and never delivered", async () => {
    const { pool } = recordingPool({
      rows: [
        entry("project", "XDG_CONFIG_HOME", "/fake/project/cfg-dir"),
        entry("team", "MAX_THINKING_TOKENS", "fake-thinking-budget"),
      ],
    });
    const keychain = await resolveTurnKeychain(pool, input(), log);
    expect(keychain.env).toEqual({});
    expect(keychain.maskValues).toEqual([]);
    expect(keychain.names).toEqual([
      { name: "MAX_THINKING_TOKENS", scope: null, delivery: "name_not_allowed" },
      { name: "XDG_CONFIG_HOME", scope: null, delivery: "name_not_allowed" },
    ]);
    expect(keychain.prompt).toContain("XDG_CONFIG_HOME (not available: this name is not allowed");
  });

  test("sealed on the project VM: placeholder in env, rules from project+team, project wins the host", async () => {
    const { pool } = recordingPool({
      rows: [
        entry("team", "TEAM_STRIPE_KEY", "team-stripe-fake-0001", STRIPE),
        entry("project", "STRIPE_KEY", "project-stripe-fake-01", STRIPE),
        entry("team", "RESEND_KEY", "resend-fake-value-0001", { host: "api.resend.com", header: "x-api-key" }),
      ],
    });
    const keychain = await resolveTurnKeychain(pool, input(), log);
    expect(keychain.env).toEqual({ STRIPE_KEY: "sealed", RESEND_KEY: "sealed" });
    expect(keychain.sealedRules).toEqual([
      { host: "api.stripe.com", headerName: "authorization", headerValue: "Bearer project-stripe-fake-01" },
      { host: "api.resend.com", headerName: "x-api-key", headerValue: "resend-fake-value-0001" },
    ]);
    expect(keychain.names.find(({ name }) => name === "TEAM_STRIPE_KEY")?.delivery).toBe("sealed_unavailable");
    expect(keychain.maskValues).toContain("team-stripe-fake-0001");
    expect(JSON.stringify(keychain)).not.toContain("fake");
  });

  test("a stored sealed key for a model provider host is unavailable, so subscription turns keep their own auth", async () => {
    const { pool } = recordingPool({
      rows: [
        entry("project", "MY_ANTHROPIC_API_KEY", "anthropic-fake-value-01", {
          host: "api.anthropic.com",
          header: "x-api-key",
        }),
        entry("team", "MY_OPENAI_API_KEY", "openai-fake-value-0001", {
          host: "api.openai.com",
          header: "authorization",
        }),
      ],
    });
    const keychain = await resolveTurnKeychain(pool, input(), log);
    expect(keychain.env).toEqual({});
    expect(keychain.sealedRules).toEqual([]);
    expect(keychain.names.map(({ delivery }) => delivery)).toEqual(["sealed_unavailable", "sealed_unavailable"]);
    expect(keychain.prompt).toContain("MY_ANTHROPIC_API_KEY (sealed, unavailable on this runtime)");
  });

  test.each([
    ["a chat-* VM", { name: chatSandboxName(TASK), publicEgress: true }],
    ["restricted egress", { name: projectVmName(PROJECT), publicEgress: false }],
    ["another project's VM", { name: projectVmName("88888888-8888-4888-8888-888888888888"), publicEgress: true }],
    ["DigitalOcean / no sandbox", { name: null, publicEgress: false }],
  ])("sealed is unavailable on %s and never delivered as plaintext", async (_label, sandbox) => {
    const { pool } = recordingPool({ rows: [entry("project", "STRIPE_KEY", "project-stripe-fake-01", STRIPE)] });
    const keychain = await resolveTurnKeychain(pool, input({ sandbox }), log);
    expect(keychain.env).toEqual({});
    expect(keychain.sealedRules).toEqual([]);
    expect(keychain.maskValues).toEqual(["project-stripe-fake-01"]);
    expect(keychain.prompt).toContain("STRIPE_KEY (sealed, unavailable on this runtime)");
  });
});

describe("formatKeychainPrompt", () => {
  test("names, scopes, sealed phrasing and the deep link; never a value", () => {
    const prompt = formatKeychainPrompt(PROJECT, [
      { name: "MY_TOKEN", scope: "user", delivery: "readable" },
      { name: "STRIPE_KEY", scope: "project", delivery: "sealed", host: "api.stripe.com" },
    ]);
    expect(prompt).toContain(
      "Keychain for this turn: MY_TOKEN (personal), STRIPE_KEY (project, sealed for api.stripe.com — call that host normally without adding auth).",
    );
    expect(prompt).toContain("`$NAME_PASSWORD`");
    expect(prompt).toContain("the App preview process does not get them yet");
    expect(prompt).toContain(`\`/projects/${PROJECT}/settings?tab=keychain&add=NAME\``);
    // Cursor named a missing key but dropped the link when it was only suggested: it is a must, with an example.
    expect(prompt).toContain("your reply MUST name it exactly and MUST include this exact link");
    expect(prompt).toContain(`\`/projects/${PROJECT}/settings?tab=keychain&add=FIGMA_TOKEN\``);
  });

  test("an empty keychain still tells the agent how to ask for a missing key", () => {
    expect(formatKeychainPrompt(PROJECT, [])).toContain("Keychain for this turn: none.");
    expect(formatKeychainPrompt(PROJECT, [])).toContain("tab=keychain&add=NAME");
  });
});

describe("addTurnSecrets", () => {
  test("a custom MCP header value is masked in chat, not only in errors and logs", () => {
    const keychain = emptyKeychain();
    addTurnSecrets(keychain, ["mcp-user-bearer-0123"]);
    expect(keychain.maskValues).toEqual(["mcp-user-bearer-0123"]);
    expect(keychain.chatMaskValues).toEqual(["mcp-user-bearer-0123"]);
  });
});

describe("keychainTurnSandbox", () => {
  test("only a Vercel sandbox on the public policy can carry sealed keys", () => {
    expect(keychainTurnSandbox("vercel", projectVmName(PROJECT))).toEqual({
      name: projectVmName(PROJECT),
      publicEgress: true,
    });
    expect(keychainTurnSandbox("digitalocean", "runtime-1").publicEgress).toBe(false);
    expect(keychainTurnSandbox("host", undefined)).toEqual({ name: null, publicEgress: false });
  });
});
