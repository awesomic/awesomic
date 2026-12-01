import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CAPABILITY_ROWS } from "../catalog.ts";
import { generateUiCatalog, UI_MODEL_CATALOG_RELATIVE_PATH } from "../generate-ui-catalog.ts";
import { buildUiCatalog, serializeUiCatalog } from "../ui-catalog.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const CHECKED_IN_CATALOG = resolve(REPO_ROOT, UI_MODEL_CATALOG_RELATIVE_PATH);

describe("the UI projection is display-safe", () => {
  test("carries no routing, billing, or runtime internals", () => {
    const serialized = serializeUiCatalog(buildUiCatalog());
    for (const secretish of [
      "billingIdentity",
      "cursor_team",
      "harness",
      "cursor_agent",
      "requiresIsolatedRuntime",
      "equivalenceClass",
      "token",
      "tools",
    ]) {
      expect({ field: secretish, present: serialized.includes(secretish) }).toEqual({
        field: secretish,
        present: false,
      });
    }
  });

  test("projects every catalog row exactly once", () => {
    const catalog = buildUiCatalog();
    expect(catalog.models).toHaveLength(CAPABILITY_ROWS.length);
    const ids = catalog.models.map((model) => model.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("is sorted by id so the bytes track content, not append order", () => {
    const ids = buildUiCatalog().models.map((model) => model.id);
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
  });

  test("gives the picker what it needs for a fixed-policy model", () => {
    const kimi = buildUiCatalog().models.find((model) => model.id === "moonshotai/kimi-k3");
    // The effort control must render disabled and explained, which needs both
    // an empty selectable set AND the pinned tier to display.
    expect(kimi).toMatchObject({ efforts: [], fixedEffort: "xhigh" });
  });

  test("marks retired models unselectable rather than dropping them", () => {
    const retired = buildUiCatalog().models.find((model) => model.id === "claude-opus-4-8[1m]");
    expect(retired?.selectable).toBe(false);
  });
});

describe("generator --check", () => {
  test("the checked-in catalog is current", async () => {
    const result = await generateUiCatalog({ check: true, outputPath: CHECKED_IN_CATALOG });
    expect(result.status).toBe("clean");
  });

  test("the checked-in bytes are exactly what the generator produces", async () => {
    expect(await readFile(CHECKED_IN_CATALOG, "utf8")).toBe(serializeUiCatalog(buildUiCatalog()));
  });

  test("reports drift instead of writing when the file is stale", async () => {
    const dir = await mkdtemp(join(tmpdir(), "model-catalog-"));
    const outputPath = join(dir, "model-catalog.json");
    await writeFile(outputPath, "{}\n");
    const checked = await generateUiCatalog({ check: true, outputPath });
    expect(checked.status).toBe("drift");
    // --check must not repair the file behind the author's back.
    expect(await readFile(outputPath, "utf8")).toBe("{}\n");
  });

  test("reports drift when the file does not exist yet", async () => {
    const dir = await mkdtemp(join(tmpdir(), "model-catalog-"));
    const result = await generateUiCatalog({ check: true, outputPath: join(dir, "missing.json") });
    expect(result.status).toBe("drift");
  });

  test("writing produces bytes that then check clean", async () => {
    const dir = await mkdtemp(join(tmpdir(), "model-catalog-"));
    const outputPath = join(dir, "nested", "model-catalog.json");
    expect((await generateUiCatalog({ check: false, outputPath })).status).toBe("written");
    expect((await generateUiCatalog({ check: true, outputPath })).status).toBe("clean");
  });
});
