import { describe, expect, test } from "bun:test";
import { ValidationError } from "@/shared/index.ts";
import {
  isMcpManifestControlChar,
  isValidMcpToolName,
  keptCustomMcpToolNames,
  MCP_MANIFEST_MAX_TEXT_CHARS,
  MCP_MANIFEST_MAX_TOOLS,
  mcpToolNamesMatch,
  parseMcpToolManifest,
} from "../mcp-manifest.ts";

describe("parseMcpToolManifest", () => {
  test("normalizes snake_case manifest fields from JSONB", () => {
    expect(
      parseMcpToolManifest([
        {
          name: "create_post",
          label: "Create post",
          capability_class: "draft",
          default_policy: "always_allow",
          external_system: "Ordinal",
          data_sensitivity: "medium",
        },
      ]),
    ).toEqual([
      {
        name: "create_post",
        label: "Create post",
        capabilityClass: "draft",
        defaultPolicy: "always_allow",
        externalSystem: "Ordinal",
        dataSensitivity: "medium",
      },
    ]);
  });

  test("parses stringified JSONB returned by alternate drivers", () => {
    expect(
      parseMcpToolManifest(
        JSON.stringify([{ name: "list", label: "List", capabilityClass: "read", defaultPolicy: "always_allow" }]),
      ),
    ).toEqual([{ name: "list", label: "List", capabilityClass: "read", defaultPolicy: "always_allow" }]);
  });

  test("rejects shallow malformed tool entries", () => {
    expect(() => parseMcpToolManifest([{ name: "delete_post", label: "Delete" }])).toThrow(ValidationError);
    expect(() =>
      parseMcpToolManifest([
        { name: "bad name", label: "Bad", capability_class: "read", default_policy: "always_allow" },
      ]),
    ).toThrow("name");
  });

  test("caps how many tools one server may contribute", () => {
    const tool = (index: number) => ({
      name: `tool_${index}`,
      label: `Tool ${index}`,
      capability_class: "read",
      default_policy: "always_allow",
    });
    expect(parseMcpToolManifest(Array.from({ length: MCP_MANIFEST_MAX_TOOLS }, (_, i) => tool(i)))).toHaveLength(
      MCP_MANIFEST_MAX_TOOLS,
    );
    expect(() => parseMcpToolManifest(Array.from({ length: MCP_MANIFEST_MAX_TOOLS + 1 }, (_, i) => tool(i)))).toThrow(
      ValidationError,
    );
  });

  test("truncates long text and strips control characters from provider strings", () => {
    const [parsed] = parseMcpToolManifest([
      {
        name: "create_post",
        label: `Create\u0000 post${"!".repeat(600)}`,
        capability_class: "draft",
        default_policy: "always_allow",
        description: `line one\nline\ttwo\u0007\u009fend${"z".repeat(600)}`,
      },
    ]);

    expect(parsed?.label).toHaveLength(MCP_MANIFEST_MAX_TEXT_CHARS);
    expect(parsed?.label.startsWith("Create  post")).toBe(true);
    expect(parsed?.description).toHaveLength(MCP_MANIFEST_MAX_TEXT_CHARS);
    // Newline and tab survive; the rest of C0/C1 becomes a space.
    expect(parsed?.description?.startsWith("line one\nline\ttwo  end")).toBe(true);
    expect(Array.from(parsed?.description ?? "").some(isMcpManifestControlChar)).toBe(false);
  });

  test("a label that is only control characters is not a label", () => {
    expect(() =>
      parseMcpToolManifest([
        { name: "x", label: "\u0000\u0007", capability_class: "read", default_policy: "always_allow" },
      ]),
    ).toThrow("label");
  });

  test("isValidMcpToolName matches the parser's own name rule", () => {
    expect(isValidMcpToolName("get_file.contents:v2-b")).toBe(true);
    expect(isValidMcpToolName("bad name")).toBe(false);
    expect(isValidMcpToolName(42)).toBe(false);
  });
});

describe("mcpToolNamesMatch", () => {
  test("requires an exact set by default", () => {
    expect(mcpToolNamesMatch(["search_code", "get_file_contents"], ["get_file_contents", "search_code"])).toBe(true);
    expect(mcpToolNamesMatch(["search_code", "extra"], ["search_code"])).toBe(false);
  });

  test("can allow a live remote manifest superset for curated allowlists", () => {
    expect(
      mcpToolNamesMatch(["search_code", "get_file_contents", "new_read_tool"], ["search_code"], {
        allowSuperset: true,
      }),
    ).toBe(true);
    expect(mcpToolNamesMatch(["get_file_contents"], ["search_code"], { allowSuperset: true })).toBe(false);
  });
});

describe("keptCustomMcpToolNames", () => {
  test("keeps every tool up to the cap and the first MCP_MANIFEST_MAX_TOOLS past it", () => {
    const names = (count: number) => Array.from({ length: count }, (_, i) => `tool_${String(i).padStart(3, "0")}`);
    expect(keptCustomMcpToolNames(names(3))).toEqual(names(3));
    expect(keptCustomMcpToolNames(names(MCP_MANIFEST_MAX_TOOLS))).toEqual(names(MCP_MANIFEST_MAX_TOOLS));
    expect(keptCustomMcpToolNames(names(135))).toEqual(names(MCP_MANIFEST_MAX_TOOLS));
  });
});
