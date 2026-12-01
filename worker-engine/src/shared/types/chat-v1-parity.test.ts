import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

function canonical(path: string, convertKeys: boolean): string {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const result = ts.transform(source, [
    (context) => (root) => {
      const visit: ts.Visitor = (node) => {
        if (convertKeys && ts.isPropertySignature(node) && ts.isIdentifier(node.name)) {
          const key = node.name.text.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
          return ts.visitEachChild(
            ts.factory.updatePropertySignature(
              node,
              node.modifiers,
              ts.factory.createIdentifier(key),
              node.questionToken,
              node.type,
            ),
            visit,
            context,
          );
        }
        return ts.visitEachChild(node, visit, context);
      };
      return ts.visitNode(root, visit) as ts.SourceFile;
    },
  ]);
  try {
    const transformed = result.transformed[0];
    if (!transformed) throw new Error("Missing transformed contract source");
    return ts.createPrinter({ removeComments: true }).printFile(transformed);
  } finally {
    result.dispose();
  }
}
describe("Chat v1 worker/UI contract parity", () => {
  it("mirrors every export, property, optional marker, value and nested type", () => {
    expect(canonical(resolve(import.meta.dir, "chat-v1.ts"), true)).toBe(
      canonical(resolve(import.meta.dir, "../../../../ui/src/api/chat-v1-types.ts"), false),
    );
  });
});
