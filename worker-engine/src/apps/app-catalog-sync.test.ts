import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { CURATED_TOOLKITS } from "./app-catalog-curated.ts";
import { CATALOG_CATEGORIES, mapComposioCategories } from "./app-catalog-overlay.ts";
import {
  type AppCatalogSyncResult,
  catalogRows,
  createAppCatalogSyncDaemon,
  deriveConnect,
  missingCuratedToolkits,
} from "./app-catalog-sync.ts";
import type { ComposioClient, ComposioToolkit } from "./composio-client.ts";

function toolkit(slug: string, overrides: Partial<ComposioToolkit> = {}): ComposioToolkit {
  return {
    slug,
    name: slug,
    description: `${slug} app`,
    logoUrl: null,
    categories: [],
    toolsCount: 10,
    authSchemes: [],
    managedAuthSchemes: [],
    noAuth: false,
    deprecated: false,
    authConfigFields: {},
    ...overrides,
  };
}

describe("how a Beta app signs in", () => {
  const table: Array<[string, Partial<ComposioToolkit>, ReturnType<typeof deriveConnect>]> = [
    [
      "Composio-managed OAuth is one-click",
      { authSchemes: ["OAUTH2", "API_KEY"], managedAuthSchemes: ["OAUTH2"] },
      { connectKind: "oauth", authScheme: null, unavailableReason: null },
    ],
    [
      "an API key is typed on the hosted page",
      { authSchemes: ["API_KEY"] },
      { connectKind: "api_key", authScheme: "API_KEY", unavailableReason: null },
    ],
    [
      "a bearer token counts as a key",
      { authSchemes: ["BEARER_TOKEN"] },
      { connectKind: "api_key", authScheme: "BEARER_TOKEN", unavailableReason: null },
    ],
    [
      "BYO OAuth beside a key: the key is used",
      { authSchemes: ["OAUTH2", "BASIC"] },
      { connectKind: "api_key", authScheme: "BASIC", unavailableReason: null },
    ],
    ["no sign-in", { noAuth: true }, { connectKind: "none", authScheme: null, unavailableReason: null }],
    [
      "BYO OAuth only needs our own developer app",
      { authSchemes: ["OAUTH2"] },
      { connectKind: "oauth", authScheme: null, unavailableReason: "byo_oauth_only" },
    ],
    [
      "a key scheme that needs auth-config fields",
      { authSchemes: ["API_KEY"], authConfigFields: { API_KEY: ["base_url"] } },
      { connectKind: "api_key", authScheme: null, unavailableReason: "auth_config_fields" },
    ],
    [
      "a scheme we can't create a config for fails closed",
      { authSchemes: ["GOOGLE_SERVICE_ACCOUNT", "DCR_OAUTH"] },
      { connectKind: "oauth", authScheme: null, unavailableReason: "unsupported_auth" },
    ],
    [
      "deprecated wins over a working sign-in",
      { authSchemes: ["OAUTH2"], managedAuthSchemes: ["OAUTH2"], deprecated: true },
      { connectKind: "oauth", authScheme: null, unavailableReason: "deprecated" },
    ],
  ];
  for (const [name, overrides, expected] of table) {
    test(name, () => {
      expect(deriveConnect(toolkit("someapp", overrides))).toEqual(expected);
    });
  }

  test("the overlay's coming-soon apps and Instant Tools are held back even when they would sign in", () => {
    expect(deriveConnect(toolkit("twitter", { authSchemes: ["OAUTH2"], managedAuthSchemes: ["OAUTH2"] }))).toEqual({
      connectKind: "oauth",
      authScheme: null,
      unavailableReason: "coming_soon",
    });
    expect(deriveConnect(toolkit("composio_search", { noAuth: true })).unavailableReason).toBe("instant_tool");
    expect(deriveConnect(toolkit("codeinterpreter", { noAuth: true })).unavailableReason).toBe("instant_tool");
  });
});

describe("catalog rows", () => {
  test("Verified apps take name, description, categories and trust from the overlay, rank from Composio", () => {
    const rows = catalogRows([
      toolkit("stripe", { authSchemes: ["API_KEY"], categories: ["Finance & Accounting"] }),
      toolkit("gmail", {
        name: "GMAIL (Composio)",
        description: "Composio's words",
        authSchemes: ["OAUTH2"],
        managedAuthSchemes: [],
        deprecated: true,
        toolsCount: 40,
      }),
    ]);
    const gmail = rows.find((row) => row.toolkit === "gmail");
    expect(gmail).toMatchObject({
      name: "Gmail",
      description: "Triage your inbox, summarize threads and draft replies",
      categories: ["Communication"],
      trust: "verified",
      connect_kind: "oauth",
      connectable: true,
      unavailable_reason: null,
      usage_rank: 2,
      tools_count: 40,
    });
    expect(rows.find((row) => row.toolkit === "stripe")).toMatchObject({
      trust: "beta",
      connect_kind: "api_key",
      auth_scheme: "API_KEY",
      categories: ["Finance"],
      usage_rank: 1,
      logo_url: "https://logos.composio.dev/api/stripe",
    });
  });

  test("every Verified app is written even when Composio's list omits it, and duplicates keep the first rank", () => {
    const rows = catalogRows([toolkit("someapp"), toolkit("someapp", { name: "Some app again" })]);
    expect(rows.filter((row) => row.toolkit === "someapp")).toHaveLength(1);
    expect(rows.find((row) => row.toolkit === "someapp")?.name).toBe("someapp");
    for (const toolkitSlug of ["gmail", "slack", "reddit"]) {
      expect(rows.find((row) => row.toolkit === toolkitSlug)?.trust).toBe("verified");
    }
  });

  test("a curated Beta app gets our name, line and categories; the long tail keeps Composio's", () => {
    const rows = catalogRows([
      toolkit("figma", { name: "FIGMA", description: "Composio's words", categories: ["Developer Tools"] }),
      toolkit("someapp", { name: "Some App", description: "Composio's words", categories: ["CRM"] }),
    ]);
    expect(rows.find((row) => row.toolkit === "figma")).toMatchObject({
      name: "Figma",
      description: "Read your Figma files and catch up on comments",
      categories: ["Design"],
      trust: "beta",
    });
    expect(rows.find((row) => row.toolkit === "someapp")).toMatchObject({
      name: "Some App",
      description: "Composio's words",
      categories: ["CRM & sales"],
    });
  });

  test("curated slugs Composio doesn't list are reported", () => {
    const listed = CURATED_TOOLKITS.filter((slug) => slug !== "confluence").map((slug) => toolkit(slug));
    expect(missingCuratedToolkits(listed)).toEqual(["confluence"]);
    expect(missingCuratedToolkits([...listed, toolkit("confluence")])).toEqual([]);
  });

  test("a held-back row is never connectable, a connectable one never has a reason", () => {
    for (const row of catalogRows([
      toolkit("a", { authSchemes: ["OAUTH2"] }),
      toolkit("b", { authSchemes: ["API_KEY"] }),
      toolkit("c", { noAuth: true }),
      toolkit("d", { deprecated: true }),
    ])) {
      expect(row.connectable).toBe(row.unavailable_reason === null);
    }
  });
});

describe("category mapping", () => {
  test("Composio's categories land on ours, several at most three, unknown under More", () => {
    expect(mapComposioCategories(["Collaboration & Communication"])).toEqual(["Communication", "Productivity"]);
    expect(mapComposioCategories(["CRM"])).toEqual(["CRM & sales"]);
    expect(mapComposioCategories(["developer-tools-&-devops"])).toEqual(["Developer"]);
    expect(mapComposioCategories(["Finance & Accounting", "E-commerce"])).toEqual(["Finance"]);
    expect(mapComposioCategories(["AI & Machine Learning"])).toEqual(["AI"]);
    expect(mapComposioCategories(["Scheduling & Booking"])).toEqual(["Calendar"]);
    expect(mapComposioCategories(["Customer Support"])).toEqual(["Support"]);
    expect(mapComposioCategories(["Document & File Management"])).toEqual(["Files & docs"]);
    expect(mapComposioCategories(["Marketing & Social Media"])).toEqual(["Marketing & ads", "Social media"]);
    expect(mapComposioCategories(["HR & Recruiting"])).toEqual(["More"]);
    expect(mapComposioCategories([])).toEqual(["More"]);
    expect(
      mapComposioCategories(["Collaboration & Communication", "CRM", "Customer Support", "Analytics & Data"]),
    ).toHaveLength(3);
  });

  test("every mapped value is one of the chips the Apps page shows", () => {
    for (const input of [["Analytics & Data"], ["Entertainment & Media"], ["Weird category"]]) {
      for (const category of mapComposioCategories(input)) expect(CATALOG_CATEGORIES).toContain(category);
    }
  });
});

describe("catalog sync daemon", () => {
  test("syncs at boot and then on its interval, and a failed sync never stops it", async () => {
    const ticks: Array<() => void> = [];
    let calls = 0;
    let sweeps = 0;
    const daemon = createAppCatalogSyncDaemon(
      { pool: {} as PgPool, client: {} as ComposioClient },
      {
        intervalMs: 1234,
        scheduler: {
          set: (fn, ms) => {
            expect(ms).toBe(1234);
            ticks.push(fn);
            return 1 as unknown as ReturnType<typeof setInterval>;
          },
          clear: () => {
            ticks.length = 0;
          },
        },
        sync: async (): Promise<AppCatalogSyncResult> => {
          calls += 1;
          if (calls === 2) throw new Error("Composio down");
          return { locked: false, written: 1, connectable: 1, retired: 0, skipped: 0 };
        },
        sweep: async () => {
          sweeps += 1;
          return 0;
        },
      },
    );
    daemon.start();
    daemon.start();
    await Bun.sleep(0);
    expect(calls).toBe(1);
    expect(ticks).toHaveLength(1);
    ticks[0]?.();
    await Bun.sleep(0);
    ticks[0]?.();
    await Bun.sleep(0);
    expect(calls).toBe(3);
    expect(sweeps).toBe(3);
    daemon.stop();
    expect(ticks).toHaveLength(0);
  });
});
