import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";

/**
 * Tool input schemas whose refusal tells the model how to call the tool right.
 *
 * A Codex agent does not see an MCP tool's schema up front: Codex lists MCP
 * tools behind `tool_search`, so a model that knows a tool only by the name a
 * prompt gives it calls it with a guessed shape (`plan_create` with
 * `{title, status, details}`; production 28.10). The MCP SDK then refuses the
 * call with zod's raw issue list ("expected string, received undefined at
 * subject"), which names one field and says nothing about the rest, and one of
 * those agents gave up on its plan instead of retrying.
 *
 * `guidedToolInput` keeps the same fields, listing and validation, and only
 * rewrites a refusal into one message: what was wrong, in plain words, and the
 * whole argument shape rendered from the schema itself, so the next call can be
 * right without a schema lookup.
 *
 * The MCP SDK servers (stdio bundles) deliver that message as is. A tool built
 * with the Agent SDK's `createSdkMcpServer` is validated by the SDK's bundled
 * server, which prints zod's issue list as JSON, so there the same message
 * arrives inside `[{"code":"custom","path":[],"message":"…"}]`.
 */

type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  additionalProperties?: boolean | JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  enum?: unknown[];
  const?: unknown;
  format?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
};

type RawIssue = z.core.$ZodRawIssue;

/** How {@link fieldName} names the arguments object itself. */
const ROOT_FIELD = "the arguments";

/** Renders the argument object a tool takes, e.g. `{subject: string (1-200 characters), active_form?: string}`. */
export function describeToolArguments(schema: z.core.$ZodType): string {
  return renderSchema(argumentsJsonSchema(schema));
}

function argumentsJsonSchema(schema: z.core.$ZodType): JsonSchema {
  return z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as JsonSchema;
}

/**
 * The tool's `z.object(shape)` with a refusal that guides the next call. Pass it
 * where a raw shape went: `registerTool`'s `inputSchema`, or through
 * {@link guideSdkTool} for an Agent SDK `tool()`.
 */
export function guidedToolInput<Shape extends z.ZodRawShape>(toolName: string, shape: Shape) {
  return guideObjectSchema(toolName, z.object(shape));
}

/**
 * A Studio stdio tool server: `new McpServer(...)` whose every tool, however it
 * is registered (`tool(name, description, shape, handler)` or `registerTool`),
 * refuses a wrong call with the guided message. Every server under
 * `src/tools/` is built here, so none can register a tool before the guide is
 * on. Servers built without it refused with zod's raw issue list (production
 * 26.10: copy_project_files answered "Invalid UUID at file_ids[3]", and the
 * agent sent the same 20 ids again). The hosted Connect server
 * (`connect/hosted/route.ts`) is not built here: external clients read its
 * error text, so it is a public surface.
 *
 * A later `registered.update({ paramsSchema })` swaps in an unguided schema;
 * no Studio server calls it.
 */
export function createStudioMcpServer(...args: ConstructorParameters<typeof McpServer>): McpServer {
  const server = new McpServer(...args);
  const tool = server.tool.bind(server) as (name: string, ...rest: unknown[]) => RegisteredTool;
  const registerTool = server.registerTool.bind(server) as (...args: unknown[]) => RegisteredTool;
  server.tool = ((name: string, ...rest: unknown[]) =>
    guideRegisteredTool(name, tool(name, ...rest))) as McpServer["tool"];
  server.registerTool = ((name: string, ...rest: unknown[]) =>
    guideRegisteredTool(name, registerTool(name, ...rest))) as McpServer["registerTool"];
  return server;
}

function guideRegisteredTool(toolName: string, registered: RegisteredTool): RegisteredTool {
  const schema = registered.inputSchema as z.core.$ZodType | undefined;
  // The SDK builds a raw shape into a zod-mini `object`; a tool with no input schema has nothing to refuse.
  if (schema?._zod?.def.type === "object") guideObjectSchema(toolName, schema);
  return registered;
}

const guidedSchemas = new WeakSet<z.core.$ZodType>();

/**
 * The rewrite wraps the object's own run step rather than adding a refinement:
 * zod skips every refinement after an aborting issue, and an oversized array
 * (`tool_slugs` with 7 of at most 5) is one. A schema is guided once, so a
 * `guidedToolInput` schema registered on a guided server is not wrapped twice.
 * The object given is changed in place, so pass one built for this tool, never
 * a shared exported `z.object` whose other users would get this tool's refusal.
 */
function guideObjectSchema<Schema extends z.core.$ZodType>(toolName: string, schema: Schema): Schema {
  if (guidedSchemas.has(schema)) return schema;
  guidedSchemas.add(schema);
  let json: JsonSchema | undefined;
  let expected: string | undefined;
  const guide = (payload: z.core.ParsePayload, input: unknown): z.core.ParsePayload => {
    if (payload.issues.length === 0) return payload;
    json ??= argumentsJsonSchema(schema);
    expected ??= renderSchema(json);
    const shape = json;
    const problems = withoutFollowOnIssues([
      ...payload.issues,
      ...strippedKeysIssue(schema, shape, input, payload),
    ]).map((issue) => describeIssue(issue, fieldName(issue.path ?? [], shape)));
    payload.issues = [
      {
        code: "custom",
        path: [],
        input: payload.value,
        message: `${problems.join("; ")}. Call ${toolName} again with these arguments (? marks an optional one): ${expected}`,
      },
    ];
    return payload;
  };
  const run = schema._zod.run;
  schema._zod.run = (payload, ctx) => {
    // The object step replaces `payload.value` with its own output, which has dropped any key it does not declare.
    const input = payload.value;
    const result = run(payload, ctx);
    return result instanceof Promise ? result.then((done) => guide(done, input)) : guide(result, input);
  };
  return schema;
}

/**
 * A plain `z.object` drops a key it does not declare without an issue, so a
 * call that named its arguments wrong (`title` for `subject`, `path` for
 * `file_path`) was refused as "subject is missing" alone, which reads as a
 * forgotten argument rather than a misnamed one (production 04–11.11: seven
 * chats were refused with every required argument of a tool "missing"). When a
 * call is refused anyway, those keys are counted the way a strict object's own
 * `unrecognized_keys` issue counts them, never named. A strict object already
 * reports them, and a loose one takes them, so both are left alone.
 */
function strippedKeysIssue(
  schema: z.core.$ZodType,
  shape: JsonSchema,
  input: unknown,
  payload: z.core.ParsePayload,
): RawIssue[] {
  if (schema._zod.def.type !== "object" || (schema._zod.def as z.core.$ZodObjectDef).catchall !== undefined) return [];
  if (input === null || typeof input !== "object" || Array.isArray(input)) return [];
  if (payload.issues.some((issue) => issue.code === "unrecognized_keys" && (issue.path ?? []).length === 0)) return [];
  const keys = Object.keys(input).filter((key) => !declaredProperty(shape, key));
  return keys.length === 0
    ? []
    : [{ code: "unrecognized_keys", keys, path: [], input: input as Record<string, unknown> }];
}

/**
 * The same guide for a tool built with the Agent SDK's `tool()`. The SDK
 * accepts a zod object where its type names a raw shape, and keeps the tool's
 * listing identical; the cast lives here so call sites keep their arg types.
 */
export function guideSdkTool<Tool extends { name: string; inputSchema: z.ZodRawShape }>(sdkTool: Tool): Tool {
  return {
    ...sdkTool,
    inputSchema: guidedToolInput(sdkTool.name, sdkTool.inputSchema) as unknown as Tool["inputSchema"],
  };
}

/** A value of the wrong type also fails that field's size checks (a string where an array goes); report the type only. */
function withoutFollowOnIssues(issues: readonly RawIssue[]): RawIssue[] {
  const key = (issue: RawIssue) => JSON.stringify(issue.path ?? []);
  const wrongType = new Set(issues.filter((issue) => issue.code === "invalid_type").map(key));
  return issues.filter((issue) => issue.code === "invalid_type" || !wrongType.has(key(issue)));
}

/**
 * One problem in plain words. Nothing the model chose comes back as text: no
 * string value (a credential pasted into the wrong field would come back
 * whole, or shortened past the turn's whole-value secret masking) and no key
 * it made up (`field` names declared properties only). Only numbers, booleans,
 * null, lengths, counts and the schema's own words appear.
 */
function describeIssue(issue: RawIssue, field: string): string {
  switch (issue.code) {
    case "invalid_type":
      if (issue.input === undefined) return `${field} is missing`;
      // zod reports `.int()` on a fraction as a wrong type, though the value is a number.
      if (issue.expected === "int") return `${field} must be a whole number, not ${scalarOrKind(issue.input)}`;
      return `${field} must be ${withArticle(issue.expected)}, not ${kindOf(issue.input)}`;
    case "too_big":
      // `.int()` alone bounds to the safe-integer range, which the rendered shape leaves out as no real limit.
      if (safeBound(Number(issue.maximum)) === undefined)
        return `${field} must be a whole number in the safe integer range`;
      if (issue.inclusive === false)
        return `${field} ${sizeOf(issue.input, issue.origin)}; it must be below ${issue.maximum}`;
      return `${field} ${sizeOf(issue.input, issue.origin)}, over the limit of ${issue.maximum}${unitFor(issue.origin)}`;
    case "too_small":
      if (issue.input === "" || (Array.isArray(issue.input) && issue.input.length === 0)) return `${field} is empty`;
      if (safeBound(Number(issue.minimum)) === undefined)
        return `${field} must be a whole number in the safe integer range`;
      if (issue.inclusive === false)
        return `${field} ${sizeOf(issue.input, issue.origin)}; it must be above ${issue.minimum}`;
      return `${field} ${sizeOf(issue.input, issue.origin)}, under the minimum of ${issue.minimum}${unitFor(issue.origin)}`;
    case "invalid_value":
      if (issue.input === undefined) return `${field} is missing`;
      return `${field} must be one of ${issue.values.map((value) => JSON.stringify(value)).join(", ")}${notValue(issue.input)}`;
    case "invalid_format":
      // A UUID's group lengths still show which of 20 ids is wrong (production 26.10: two ids run
      // together, groups 8-4-4-4-13) without its characters.
      if (issue.format === "uuid")
        return `${field} must be a UUID (8-4-4-4-12 hex digits); ${uuidShapeOf(issue.input)}`;
      // A regex or other format keeps its own words: an authored ".regex(re, 'must be an .html page')"
      // or zod's "must match pattern …".
      return `${field}: ${zodMessage(issue)}`;
    // zod's own text names the keys themselves (`Unrecognized key: "…"`); a count is enough to act on.
    case "unrecognized_keys":
      if (field === ROOT_FIELD)
        return `the call has ${issue.keys.length} argument ${issue.keys.length === 1 ? "name" : "names"} this tool does not take`;
      return `${field} has ${issue.keys.length} unexpected ${issue.keys.length === 1 ? "key" : "keys"}`;
    case "invalid_key":
      return `${field} has a key that is not allowed`;
    case "invalid_element":
      return `${field} has an item that is not allowed`;
    case "invalid_union":
      return `${field} matches none of the shapes it can take`;
    // The rest carry only the schema's own words: a refinement's authored message or zod's
    // English default, which names types and bounds, never the input. An authored refinement
    // message must never include the input either; nothing here can strip it.
    default:
      return `${field}: ${zodMessage(issue)}`;
  }
}

/**
 * The message zod itself would give an issue it has not finalized yet: the
 * schema's own (a `.refine(fn, "message")`), else zod's English default.
 */
function zodMessage(issue: RawIssue): string {
  const fromError = (result: string | { message?: string } | null | undefined) =>
    typeof result === "string" ? result : result?.message;
  return (
    issue.message ??
    fromError(issue.inst?._zod.def.error?.(issue as never)) ??
    fromError(z.config().localeError?.(issue as never)) ??
    issue.code
  );
}

/**
 * A wrong value, named only when it is a number, boolean or null. A string can
 * be a credential the model pasted into the wrong field: echoed whole it would
 * rely on the turn's secret masking, and shortened it would slip past it, so a
 * string comes back as its kind alone. The model still has its own call.
 */
function isScalar(value: unknown): value is number | boolean | null {
  return typeof value === "number" || typeof value === "boolean" || value === null;
}

function scalarOrKind(value: unknown): string {
  return isScalar(value) ? String(value) : kindOf(value);
}

/** `, not <value>` for a number, boolean or null, and nothing for a string or an object. */
function notValue(value: unknown): string {
  return isScalar(value) ? `, not ${String(value)}` : "";
}

/** How a value that is not a UUID is shaped, by the lengths of its dash-separated groups only. */
function uuidShapeOf(value: unknown): string {
  if (typeof value !== "string") return `it is ${kindOf(value)}`;
  if (value === "") return "it is empty";
  const groups = value.split("-").map((group) => group.length);
  if (groups.join("-") === "8-4-4-4-12")
    return "it has the right group lengths but a character outside 0-9a-f, or a version or variant digit a UUID cannot have";
  return groups.length > 1 ? `its groups are ${groups.join("-")}` : `it has ${value.length} characters and no dashes`;
}

/**
 * The path to a field, naming a key only where the schema declares it at that
 * level: a key the model made up (a record key, an extra key) could be a
 * credential, so it reads `[a key]`.
 */
function fieldName(path: readonly PropertyKey[], shape: JsonSchema | undefined): string {
  if (path.length === 0) return ROOT_FIELD;
  let node = shape;
  let name = "";
  for (const key of path) {
    if (typeof key === "number") {
      name += `[${key}]`;
      node = node?.items;
      continue;
    }
    const declared = declaredProperty(node, String(key));
    if (declared) {
      name += `${name === "" ? "" : "."}${String(key)}`;
      node = declared;
    } else {
      name += "[a key]";
      node = typeof node?.additionalProperties === "object" ? node.additionalProperties : undefined;
    }
  }
  return name;
}

function declaredProperty(node: JsonSchema | undefined, key: string): JsonSchema | undefined {
  if (!node) return undefined;
  if (node.properties && Object.hasOwn(node.properties, key)) return node.properties[key];
  for (const member of node.anyOf ?? node.oneOf ?? []) {
    const found = declaredProperty(member, key);
    if (found) return found;
  }
  return undefined;
}

function withArticle(expected: string): string {
  return /^[aeiou]/.test(expected) ? `an ${expected}` : `a ${expected}`;
}

function kindOf(input: unknown): string {
  if (input === null) return "null";
  if (typeof input === "number" && !Number.isFinite(input)) return String(input);
  if (Array.isArray(input)) return "an array";
  return withArticle(typeof input);
}

function sizeOf(input: unknown, origin: string): string {
  if (origin === "string" && typeof input === "string") return `is ${input.length} characters`;
  if (origin === "array" && Array.isArray(input)) return `has ${input.length} items`;
  return `is ${scalarOrKind(input)}`;
}

function unitFor(origin: string): string {
  if (origin === "string") return " characters";
  if (origin === "array") return " items";
  return "";
}

function renderSchema(schema: JsonSchema): string {
  const union = schema.anyOf ?? schema.oneOf;
  if (union) return union.map(renderSchema).join(" | ");
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  const type = Array.isArray(schema.type) ? schema.type.join(" | ") : schema.type;
  switch (type) {
    case "object": {
      const properties = Object.entries(schema.properties ?? {});
      if (properties.length === 0) return "object";
      const required = new Set(schema.required ?? []);
      const fields = properties.map(
        ([name, property]) => `${name}${required.has(name) ? "" : "?"}: ${renderSchema(property)}`,
      );
      return `{${fields.join(", ")}}`;
    }
    case "array":
      return `array of ${schema.items ? renderSchema(schema.items) : "any"}${bounds(schema.minItems, schema.maxItems, " items")}`;
    case "string": {
      if (schema.format === "uuid") return "string (UUID)";
      // A pattern with no named format is a `.regex()`; say it, since a Codex agent never sees the schema keyword.
      const pattern = schema.pattern && !schema.format ? ` matching /${schema.pattern}/` : "";
      return `string${bounds(schema.minLength, schema.maxLength, " characters")}${pattern}`;
    }
    case "number":
    case "integer": {
      const lower = schema.exclusiveMinimum ?? safeBound(schema.minimum);
      const upper = schema.exclusiveMaximum ?? safeBound(schema.maximum);
      const parts = [
        lower === undefined ? "" : `${schema.exclusiveMinimum === undefined ? "at least" : "over"} ${lower}`,
        upper === undefined ? "" : `${schema.exclusiveMaximum === undefined ? "at most" : "under"} ${upper}`,
      ].filter(Boolean);
      return parts.length > 0 ? `${type} (${parts.join(", ")})` : type;
    }
    default:
      return type ?? "any";
  }
}

/** `.int()` alone lists the safe-integer range; that is no bound a caller can hit. */
function safeBound(value: number | undefined): number | undefined {
  return value === undefined || Math.abs(value) >= Number.MAX_SAFE_INTEGER ? undefined : value;
}

function bounds(min: number | undefined, max: number | undefined, unit: string): string {
  if (min !== undefined && max !== undefined) return ` (${min}-${max}${unit})`;
  if (max !== undefined) return ` (at most ${max}${unit})`;
  if (min === 1 && unit) return " (not empty)";
  if (min !== undefined && min > 0) return ` (at least ${min}${unit})`;
  return "";
}
