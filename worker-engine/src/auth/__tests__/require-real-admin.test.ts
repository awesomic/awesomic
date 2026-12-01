import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { requireRealAdmin } from "@/auth/require-real-admin.ts";
import { ForbiddenError } from "@/shared/errors.ts";

const REFUSAL = "Impersonated sessions cannot do this";

function refusal(ctx: Parameters<typeof requireRealAdmin>[0]): string | null {
  try {
    requireRealAdmin(ctx, REFUSAL);
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(ForbiddenError);
    return (error as Error).message;
  }
}

describe("requireRealAdmin", () => {
  test("admits a platform admin on their own session", () => {
    expect(refusal({ userRole: "admin" })).toBeNull();
    expect(refusal({ userRole: "admin", impersonatedByUserId: null })).toBeNull();
  });

  test("refuses a plain user and a team admin who is not a platform admin", () => {
    expect(refusal({ userRole: "user" })).toBe("Admin access required");
    // A team admin carries teamRole "admin" but a plain platform role.
    expect(refusal({ userRole: "user", teamRole: "admin" } as Parameters<typeof requireRealAdmin>[0])).toBe(
      "Admin access required",
    );
  });

  test("refuses an impersonated session with the caller's own sentence, even when the role reads admin", () => {
    expect(refusal({ userRole: "admin", impersonatedByUserId: "00000000-0000-4000-8000-000000000001" })).toBe(REFUSAL);
  });
});

/**
 * The shared guard is the only platform-admin check: a local copy can drift to a weaker rule (it
 * already had: the copies never refused an impersonated session). Two rules, one allowlist:
 *
 *   - anywhere under `src/`, a function named like an admin guard that refuses unless `userRole` is
 *     "admin" must be the guard itself, and the bare names a copy would take are reserved outright, so
 *     a team-scoped check says what it checks (`requireTeamSettingsManager`, `requireTeamOwnerOrAdmin`);
 *   - under `api/routes/`, no handler compares `userRole` against "admin" inline, whatever it is named.
 */
describe("platform-admin guard boundary", () => {
  const SRC_ROOT = join(import.meta.dir, "..", "..");
  const ROUTES_PREFIX = "api/routes/";
  const GUARD_NAME = /^(?:require|assert|ensure)\w*Admin$/;
  const RESERVED_NAMES = new Set(["requireAdmin", "requirePlatformAdmin", "assertAdmin", "assertPlatformAdmin"]);
  const REFUSES_UNLESS_ADMIN = /\buserRole\s*!==?\s*["']admin["']/;
  /** Cold runs read and parse the whole tree; the default 5s is not enough on a busy machine. */
  const SCAN_TIMEOUT_MS = 30_000;
  /**
   * `file#function` pairs allowed to keep their own `userRole` check, each for a stated reason.
   */
  const ALLOWED = new Set([
    // The guard itself.
    "auth/require-real-admin.ts#requireRealAdmin",
    // Platform-admin checks with their own sentence, naming what they protect; swapping them would
    // change that response.
    "api/routes/projects.ts#requireWorkspaceModelFlagAdmin",
    "api/routes/projects.ts#requireWorkspaceRolloutAdmin",
    "api/routes/forum.ts#handleUpdatePostStatus",
    "api/routes/team-groups.ts#parseCodexRoute",
    // Owner-or-admin checks: the platform admin is one admitted case beside the resource's owner.
    "api/routes/forum.ts#requirePostOwnerOrAdmin",
    "api/routes/forum.ts#requireCommentOwnerOrAdmin",
    "api/routes/video-comments.ts#requireCommentAuthorOrAdmin",
    "api/routes/gallery-preview-link.ts#handleCreatePreviewLink",
    "api/routes/skills.ts#assertSkillEditor",
  ]);

  function sourceFiles(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== "__tests__" && name !== "node_modules") sourceFiles(path, out);
      } else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")) {
        out.push(path);
      }
    }
    return out;
  }

  /** The name a function-like node is known by: its own, or the binding it is assigned to. */
  function functionName(node: ts.Node): string | null {
    if (
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) &&
      node.name &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
    ) {
      return node.name.text;
    }
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      const parent = node.parent;
      if ((ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) && ts.isIdentifier(parent.name)) {
        return parent.name.text;
      }
    }
    return null;
  }

  interface ParsedFunction {
    name: string;
    body: string;
  }

  interface ParsedSource {
    functions: ParsedFunction[];
    /** The enclosing function name of every inline `userRole` !==/!= "admin" comparison. */
    inlineAdminChecks: string[];
  }

  function parse(path: string, source: string): ParsedSource {
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    const functions: ParsedFunction[] = [];
    const inlineAdminChecks: string[] = [];
    const visit = (node: ts.Node, enclosing: string) => {
      let current = enclosing;
      if (ts.isFunctionLike(node)) {
        const name = functionName(node);
        const body = (node as ts.FunctionLikeDeclaration).body;
        if (name && body) functions.push({ name, body: body.getText(file) });
        if (name) current = name;
      }
      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
      ) {
        const sides = [node.left, node.right];
        const readsRole = sides.some((side) => ts.isPropertyAccessExpression(side) && side.name.text === "userRole");
        const isAdmin = sides.some((side) => ts.isStringLiteralLike(side) && side.text === "admin");
        if (readsRole && isAdmin) inlineAdminChecks.push(current);
      }
      ts.forEachChild(node, (child) => visit(child, current));
    };
    visit(file, "<module>");
    return { functions, inlineAdminChecks };
  }

  /** The `file#function` ids in one source file that hold a platform-admin check of their own. */
  function localGuards(key: string, source: string): string[] {
    const parsed = parse(key, source);
    const named = parsed.functions
      .filter(({ name, body }) => {
        const copy = GUARD_NAME.test(name) && !name.endsWith("OrAdmin") && REFUSES_UNLESS_ADMIN.test(body);
        return copy || RESERVED_NAMES.has(name);
      })
      .map(({ name }) => `${key}#${name}`);
    const inline = key.startsWith(ROUTES_PREFIX) ? parsed.inlineAdminChecks.map((name) => `${key}#${name}`) : [];
    return [...new Set([...named, ...inline])].filter((id) => !ALLOWED.has(id));
  }

  function sourceKey(path: string): string {
    return relative(SRC_ROOT, path).split(sep).join("/");
  }

  let sources: Array<{ key: string; source: string }> | null = null;
  function allSources(): Array<{ key: string; source: string }> {
    sources ??= sourceFiles(SRC_ROOT).map((path) => ({ key: sourceKey(path), source: readFileSync(path, "utf8") }));
    return sources;
  }

  test(
    "no platform-admin check exists outside the shared guard and the allowlist",
    () => {
      const found = allSources().flatMap(({ key, source }) => localGuards(key, source));
      expect(found).toEqual([]);
    },
    SCAN_TIMEOUT_MS,
  );

  test("the scan catches a named copy under any spelling, and a misnamed team check", () => {
    const probe = [
      'function requireAdmin(ctx) { if (ctx.userRole !== "admin") throw new Error("no"); }',
      "const assertSiteAdmin = (ctx) => { if (ctx.userRole != 'admin') throw new Error('no'); };",
      'function requirePlatformAdmin(ctx) { if (ctx.teamRole !== "owner") throw new Error("no"); }',
      // Owner-or-admin checks admit the platform admin as one case; they are not copies.
      'function requireTaskOwnerOrAdmin(ctx) { if (ctx.isOwner !== true) throw new Error("no"); }',
      'function requireTeamOwnerOrAdmin(ctx) { if (ctx.teamRole !== "owner") throw new Error("no"); }',
    ].join("\n");
    expect(localGuards("modules/probe.ts", probe)).toEqual([
      "modules/probe.ts#requireAdmin",
      "modules/probe.ts#assertSiteAdmin",
      "modules/probe.ts#requirePlatformAdmin",
    ]);
  });

  test("the scan catches an inline role check in a route handler, and only under api/routes", () => {
    const probe = [
      "export function createHandlers() {",
      "  return {",
      '    async handleList(req, ctx) { if (ctx.userRole !== "admin") throw new Error("no"); },',
      "    handleOther: async (req, ctx) => { if ('admin' != ctx.userRole) throw new Error('no'); },",
      '    async handleOpen(req, ctx) { if (ctx.userRole === "admin") return; },',
      "  };",
      "}",
    ].join("\n");
    expect(localGuards("api/routes/probe.ts", probe)).toEqual([
      "api/routes/probe.ts#handleList",
      "api/routes/probe.ts#handleOther",
    ]);
    expect(localGuards("modules/probe.ts", probe)).toEqual([]);
  });

  test(
    "every allowed exception still exists and still holds its check",
    () => {
      const present = new Set<string>();
      for (const { key, source } of allSources()) {
        const parsed = parse(key, source);
        for (const { name, body } of parsed.functions) {
          if (REFUSES_UNLESS_ADMIN.test(body) || key.startsWith("auth/")) present.add(`${key}#${name}`);
        }
      }
      expect([...ALLOWED].filter((id) => !present.has(id))).toEqual([]);
    },
    SCAN_TIMEOUT_MS,
  );
});
