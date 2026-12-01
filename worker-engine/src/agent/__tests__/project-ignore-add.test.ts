import { describe, expect, test } from "bun:test";
import { parseRuntimeIgnoreSetting } from "../dev-server-config.ts";
import { addedIgnoreEntriesMessage, addIgnoreEntriesToConfig, addIgnoreEntriesToFile } from "../project-ignore-add.ts";
import {
  MAX_RUNTIME_CONFIG_BYTES,
  MAX_WORKSPACE_IGNORE_ENTRIES,
  MAX_WORKSPACE_IGNORE_FILE_BYTES,
} from "../workspace-ignore-rules.ts";

const text = (value: unknown) => JSON.stringify(value, null, 2);

describe("addIgnoreEntriesToConfig", () => {
  test("appends missing entries to an existing list and keeps every other field", () => {
    const edit = addIgnoreEntriesToConfig(text({ dev_command: "bun dev", ignore: ["dist-cache/"] }), [
      "node_modules/",
      ".git/",
    ]);

    expect(edit).toEqual({
      kind: "config",
      added: ["node_modules/", ".git/"],
      text: `${text({ dev_command: "bun dev", ignore: ["dist-cache/", "node_modules/", ".git/"] })}\n`,
    });
  });

  test("adds an ignore list to a config that has none, readable by the parser", () => {
    const edit = addIgnoreEntriesToConfig(text({ app: { dev_command: "bun dev" } }), ["node_modules/"]);

    expect(edit?.kind).toBe("config");
    const written = edit?.kind === "config" ? edit.text : "";
    expect(JSON.parse(written)).toEqual({ app: { dev_command: "bun dev" }, ignore: ["node_modules/"] });
    expect(parseRuntimeIgnoreSetting(written).setting).toEqual({ kind: "list", entries: ["node_modules/"] });
  });

  test("edits the nested list when the parser reads ignore there", () => {
    const edit = addIgnoreEntriesToConfig(text({ runtime: { ignore: ["tmp/"] } }), ["node_modules/"]);

    const written = edit?.kind === "config" ? edit.text : "";
    expect(JSON.parse(written)).toEqual({ runtime: { ignore: ["tmp/", "node_modules/"] } });
  });

  test("a new config holds only the entries Studio reports", () => {
    const edit = addIgnoreEntriesToConfig(null, ["node_modules/", ".git/"]);

    expect(edit?.kind === "config" && edit.added).toEqual(["node_modules/", ".git/"]);
    const written = edit?.kind === "config" ? edit.text : "";
    expect(JSON.parse(written)).toEqual({ ignore: ["node_modules/", ".git/"] });
  });

  test("never adds an entry any of the user's `!` lines could override", () => {
    // `**/.venv/` with one project re-included: `.venv/` appended last would hide it again.
    expect(addIgnoreEntriesToConfig(text({ ignore: ["**/.venv/", "!apps/api/.venv/"] }), [".venv/"])).toBeNull();
    expect(addIgnoreEntriesToConfig(text({ ignore: ["!data.db-wal"] }), ["*-wal"])).toBeNull();
    expect(addIgnoreEntriesToFile("!packages/local/node_modules/\n", ["node_modules/"])).toBeNull();
    // A re-included folder inside it: excluding the parent would hide it again.
    expect(addIgnoreEntriesToConfig(text({ ignore: ["!node_modules/custom/"] }), ["node_modules/"])).toBeNull();
    expect(addIgnoreEntriesToFile("!web/.next/keep/\n", [".next/"])).toBeNull();
    // A negated name matches at any depth, so it may sit inside the folder: it blocks the add.
    expect(addIgnoreEntriesToConfig(text({ ignore: ["!custom/"] }), ["node_modules/"])).toBeNull();
    expect(addIgnoreEntriesToConfig(text({ ignore: ["!*.json"] }), ["node_modules/"])).toBeNull();
    expect(addIgnoreEntriesToFile("!*.json\n", ["node_modules/"])).toBeNull();
    // A negated path outside the folder does not.
    const edit = addIgnoreEntriesToConfig(text({ ignore: ["!docs/keep.md"] }), ["node_modules/"]);
    expect(edit?.kind === "config" && edit.added).toEqual(["node_modules/"]);
  });

  test("never pushes a file past what the loader reads", () => {
    const nearlyFull = text({ ignore: [], notes: "x".repeat(MAX_RUNTIME_CONFIG_BYTES - 40) });
    expect(addIgnoreEntriesToConfig(nearlyFull, ["node_modules/"])).toBeNull();
    expect(addIgnoreEntriesToFile("x".repeat(MAX_WORKSPACE_IGNORE_FILE_BYTES - 4), ["node_modules/"])).toBeNull();
  });

  test("never adds back an entry the user negated or already lists in another spelling", () => {
    const config = text({ ignore: ["!node_modules/", ".next"] });

    expect(addIgnoreEntriesToConfig(config, ["node_modules/", ".next/"])).toBeNull();
  });

  test("a root-only entry does not cover the same folder deeper in a monorepo", () => {
    const edit = addIgnoreEntriesToConfig(text({ ignore: ["/node_modules/"] }), ["node_modules/"]);

    expect(edit?.kind === "config" && edit.added).toEqual(["node_modules/"]);
  });

  test("leaves a config it cannot read untouched", () => {
    expect(addIgnoreEntriesToConfig("{ not json", ["node_modules/"])).toBeNull();
    expect(addIgnoreEntriesToConfig(text({ ignore: 42 }), ["node_modules/"])).toBeNull();
    expect(addIgnoreEntriesToConfig(text(["node_modules/"]), ["node_modules/"])).toBeNull();
  });

  test("stops at the entry cap, past which no rule would apply", () => {
    const full = Array.from({ length: MAX_WORKSPACE_IGNORE_ENTRIES - 1 }, (_, index) => `tmp-${index}/`);
    const edit = addIgnoreEntriesToConfig(text({ ignore: full }), ["node_modules/", ".git/"]);

    expect(edit?.kind === "config" && edit.added).toEqual(["node_modules/"]);
  });

  test("hands an ignore file back to the caller", () => {
    expect(addIgnoreEntriesToConfig(text({ ignore: ".studioignore" }), ["node_modules/"])).toEqual({
      kind: "file",
      path: ".studioignore",
    });
  });
});

describe("addIgnoreEntriesToFile", () => {
  test("appends missing entries on their own lines", () => {
    expect(addIgnoreEntriesToFile("# deps\n.cache/", ["node_modules/", ".cache/"])).toEqual({
      text: "# deps\n.cache/\nnode_modules/\n",
      added: ["node_modules/"],
    });
  });

  test("returns null when every entry is already there", () => {
    expect(addIgnoreEntriesToFile("node_modules/\n", ["node_modules/"])).toBeNull();
  });
});

test("the chat line says what was added and where, without asking for anything", () => {
  expect(addedIgnoreEntriesMessage({ file: ".studioignore", entries: [".git/"] })).toBe(
    "Studio added `.git/` to `.studioignore`, so Files stops copying it.",
  );
  expect(addedIgnoreEntriesMessage({ file: "somic.runtime.json", entries: ["node_modules/", ".git/"] })).toBe(
    "Studio added `node_modules/`, `.git/` to `ignore` in somic.runtime.json, so Files stops copying them.",
  );
});
