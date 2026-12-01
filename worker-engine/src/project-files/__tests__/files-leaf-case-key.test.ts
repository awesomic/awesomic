import { describe, expect, test } from "bun:test";
import { foldProjectPath } from "@/workspace-rollout/workspace-project-files-projection.ts";
import { filesLeafCaseKey, filesLeafCaseKeyQuery } from "../files-leaf-case-key.ts";

/** Postgres `translate(s, from, to)`: per code point; a `from` char past `to`'s length is dropped. */
function translate(s: string, from: string, to: string): string {
  const source = [...from];
  const target = [...to];
  return [...s]
    .map((char) => {
      const at = source.indexOf(char);
      return at === -1 ? char : (target[at] ?? "");
    })
    .join("");
}

describe("filesLeafCaseKey", () => {
  test("every code point keys the same as its en-US lowercase", () => {
    for (let code = 0; code <= 0x10ffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const char = String.fromCodePoint(code);
      const lowered = char.toLocaleLowerCase("en-US");
      if (filesLeafCaseKey(char) !== filesLeafCaseKey(lowered)) throw new Error(`U+${code.toString(16)}`);
    }
  });

  test("the context-dependent lowercases key the same: final sigma and dotted capital I", () => {
    expect(filesLeafCaseKey("ΟΔΟΣ.md")).toBe(filesLeafCaseKey("ΟΔΟΣ.md".toLocaleLowerCase("en-US")));
    expect(filesLeafCaseKey("İSTANBUL.txt")).toBe(filesLeafCaseKey("İSTANBUL.txt".toLocaleLowerCase("en-US")));
  });
});

describe("filesLeafCaseKeyQuery", () => {
  // Includes a supplementary-plane case pair (Deseret, U+10400 / U+10428).
  const names = [
    "ОТЧЁТ.md",
    "Отчёт.md",
    "CAFÉ.TXT",
    "Café.txt",
    "İSTANBUL.txt",
    "ΟΔΟΣ.md",
    "Kelvin.txt",
    "\u{10400}\u{10401}.txt",
  ];

  test("the Postgres-side translate of any name whose fold matches gives that name's key", () => {
    const wanted = names.map((name) => foldProjectPath(name));
    const query = filesLeafCaseKeyQuery(wanted);
    for (const name of names) {
      expect(query.keys).toContain(translate(name.normalize("NFC"), query.from, query.to));
    }
  });

  test("a name with another spelling does not match, and the table holds only what the keys need", () => {
    const query = filesLeafCaseKeyQuery([foldProjectPath("Отчёт.md")]);
    expect(query.keys).not.toContain(translate("Отчет.md", query.from, query.to));
    expect(query.keys).not.toContain(translate("Договор.md", query.from, query.to));
    expect([...query.from].length).toBeLessThan(40);
  });

  test("an upper-case supplementary-plane name matches its lower-case request", () => {
    const query = filesLeafCaseKeyQuery([foldProjectPath("\u{10428}\u{10429}.txt")]);
    expect(query.keys).toContain(translate("\u{10400}\u{10401}.txt", query.from, query.to));
  });
});
