import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppEntry } from "../../api/apps";
import { APP_ACTION_COST_COPY, connectSheetCopy } from "../../components/apps/connect-sheet-copy";

/**
 * Connected apps feel native: no text a person can read names the connection
 * partner. Internal ids keep the name (`composio:call:…` usage ids, the
 * `composio` meta-toolkit slug), so a lowercase slug-shaped literal is allowed;
 * prose is not. Admin profitability screens are out of scope on purpose.
 */
const SRC = join(import.meta.dir, "../..");
const USER_FACING_FILES = [
  ...readdirSync(join(SRC, "components/apps"))
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => `components/apps/${name}`),
  "components/chat/UsedAppIcons.tsx",
  "components/chat/ToolUseCard.tsx",
  "components/chat/UserMessageContent.tsx",
  "lib/apps-connect.ts",
  "lib/connected-app-tools.ts",
  "lib/tool-activity.ts",
  "lib/usage-charts.ts",
  "components/explore/ExploreApps.tsx",
  "pages/AppsConnectedPage.tsx",
  "pages/UsageSettingsPage.tsx",
  "api/apps.ts",
];

/** String literals and JSX text of a source file, comments removed. */
function userVisibleText(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  const literals = [...code.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*?)\1/g)].map((match) => match[2] ?? "");
  const jsxText = [...code.matchAll(/>([^<>{}]+)</g)].map((match) => match[1] ?? "");
  const imports = new Set([...code.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]));
  return [...literals.filter((literal) => !imports.has(literal)), ...jsxText];
}

/** `composio`, `composio:call:${toolkit}`, `composio_` — an id, never prose. */
const INTERNAL_ID = /^(?:[a-z0-9_:]*composio[a-z0-9_:]*|[A-Z0-9_]*COMPOSIO[A-Z0-9_]*)$/;

function namesPartner(text: string): boolean {
  return /composio/i.test(text) && !INTERNAL_ID.test(text.replace(/\$\{[^}]*\}/g, "").trim());
}

describe("user-facing apps copy never names the connection partner", () => {
  test.each(USER_FACING_FILES)("%s", (file) => {
    const offending = userVisibleText(readFileSync(join(SRC, file), "utf8")).filter(namesPartner);
    expect(offending).toEqual([]);
  });

  test("every connect-sheet variant reads without the partner's name", () => {
    const base: AppEntry = {
      toolkit: "gmail",
      name: "Gmail",
      description: "",
      logoUrl: "",
      categories: [],
      trust: "verified",
      connectKind: "oauth",
      signInLabel: "Sign in with Google",
      capabilities: [{ label: "Read email" }],
      spendsMoney: false,
    };
    for (const connectKind of ["oauth", "api_key", "none"] as const) {
      for (const shell of ["browser", "desktop", "native"] as const) {
        const copy = connectSheetCopy({ ...base, connectKind, trust: "beta" }, shell, "Free", true);
        expect(JSON.stringify(copy)).not.toMatch(/composio/i);
      }
    }
  });

  test("app spend reads as cost, never credits, and nothing says an action waits for the user's OK", () => {
    const appFiles = USER_FACING_FILES.filter((file) => file !== "pages/UsageSettingsPage.tsx");
    for (const file of appFiles) {
      const texts = userVisibleText(readFileSync(join(SRC, file), "utf8"));
      expect([file, texts.filter((text) => /credit/i.test(text))]).toEqual([file, []]);
      expect([
        file,
        texts.filter((text) => /asks? you first|you approve|approval|waiting for your ok/i.test(text)),
      ]).toEqual([file, []]);
    }
    expect(APP_ACTION_COST_COPY).toBe("About $0.001 per action");
    const usage = readFileSync(join(SRC, "pages/UsageSettingsPage.tsx"), "utf8");
    expect(usage).toContain('label="Apps cost"');
    expect(usage).not.toMatch(/Apps credit/);
  });

  test("every spend label on the Usage page reads as cost, never credit", () => {
    const source = readFileSync(join(SRC, "pages/UsageSettingsPage.tsx"), "utf8");
    expect(userVisibleText(source).filter((text) => /credit/i.test(text))).toEqual([]);
    for (const label of ["Daily cost", "Cost by model", "Total cost {", 'label="Cost"']) {
      expect([label, source.includes(label)]).toEqual([label, true]);
    }
  });

  test("the scanner catches partner prose and lets internal ids through", () => {
    const sample = `
      // Composio in a comment is fine
      const id = "composio";
      const usage = \`composio:call:\${toolkit}\`;
      const copy = "Secured by Composio";
      const el = <p>Stored by Composio</p>;
    `;
    const found = userVisibleText(sample).filter(namesPartner);
    expect(found).toEqual(["Secured by Composio", "Stored by Composio"]);
  });
});
