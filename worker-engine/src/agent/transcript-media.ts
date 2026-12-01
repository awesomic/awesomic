/**
 * Elide inline base64 image payloads from a tool_result `output` before it is
 * persisted to / replayed from the chat transcript.
 *
 * WHY: the browser MCP tools (`browse_url`, `screenshot_page`) return their
 * screenshot as a `{ type: "image", data: <base64>, mimeType }` block
 * (worker-engine/src/tools/mcp-browser.ts ~330 / ~438) — up to ~1 MB of base64
 * EACH. The Anthropic API shape `{ type: "image", source: { type: "base64",
 * data } }` is handled too. Those blocks get stored verbatim in
 * `agent_messages.content` and re-streamed over SSE on EVERY chat open, so a
 * research/design task's transcript balloons to tens of MB — the dominant cause
 * of slow chat-history replay (the payload is transferred, JSON-parsed,
 * snake→camel deep-cloned and Valibot-validated client-side before anything
 * renders).
 *
 * Dropping the bytes is loss-free for the user: the chat UI never renders a
 * browser screenshot as an image — `ToolUseCard` prints the tool result via
 * `JSON.stringify` inside a collapsed `<pre>` (ui/.../ToolUseCard.tsx), so today
 * the user only ever sees a wall of base64. After elision they see a compact
 * `{ type:"image", elided:true, mimeType, bytes }` placeholder instead.
 *
 * `imagegen` results and user uploads already keep their bytes out-of-band
 * (path/url references), so this only brings the browser tool to the same
 * contract.
 *
 * IMPORTANT: `agent_messages` is the UI transcript only — it is NOT the model's
 * conversation context (that is resumed via `provider_session_id`). Eliding here
 * never removes anything the agent needs on its next turn.
 *
 * Pure + idempotent: content with no heavy inline image data is returned by
 * reference unchanged, so already-small / already-elided rows pay only a shallow
 * walk. Applied at the producer (loop.ts normalizedToEnvelopes) so new rows
 * persist small, AND at read time (session.ts rowToEnvelope) so already-stored
 * heavy rows replay small without a migration.
 */

/** Base64 shorter than this isn't a screenshot (icons, 1px spacers) — leave it. */
const MIN_ELIDE_DATA_CHARS = 1024;

export interface ElidedImage {
  type: "image";
  elided: true;
  mimeType: string | null;
  /** Approximate decoded image size in bytes (base64 length × 3/4). */
  bytes: number;
}

/**
 * Walk a tool_result `output` value and replace any inline base64 image block
 * with a compact placeholder. Returns the same reference when nothing changed.
 */
export function elideInlineImageData(output: unknown): unknown {
  if (Array.isArray(output)) {
    let changed = false;
    const mapped = output.map((item) => {
      const next = elideInlineImageData(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? mapped : output;
  }

  if (output && typeof output === "object") {
    const block = output as Record<string, unknown>;
    const elided = elideImageBlock(block);
    if (elided) return elided;
    // Cursor wraps MCP images as `{ success: { content: [{ image: { data } }] } }`.
    // Preserve the adjacent text receipt while keeping the stored event bounded.
    const cursorImage = block.image;
    if (cursorImage && typeof cursorImage === "object" && !Array.isArray(cursorImage)) {
      const image = cursorImage as Record<string, unknown>;
      if (typeof image.data === "string" && image.data.length >= MIN_ELIDE_DATA_CHARS) {
        return { ...block, image: placeholder(image.data.length, image.mimeType ?? image.media_type) };
      }
    }
    // Some SDK shapes wrap blocks under a nested `content` array.
    if (Array.isArray(block.content)) {
      const nextContent = elideInlineImageData(block.content);
      if (nextContent !== block.content) return { ...block, content: nextContent };
    }
    if (block.success && typeof block.success === "object" && !Array.isArray(block.success)) {
      const nextSuccess = elideInlineImageData(block.success);
      if (nextSuccess !== block.success) return { ...block, success: nextSuccess };
    }
  }

  return output;
}

function elideImageBlock(block: Record<string, unknown>): ElidedImage | null {
  if (block.type !== "image") return null;

  // MCP shape: { type:"image", data:<base64>, mimeType }
  if (typeof block.data === "string" && block.data.length >= MIN_ELIDE_DATA_CHARS) {
    return placeholder(block.data.length, block.mimeType);
  }

  // Anthropic API shape: { type:"image", source:{ type:"base64", media_type, data } }
  const source = block.source;
  if (source && typeof source === "object") {
    const src = source as Record<string, unknown>;
    if (typeof src.data === "string" && src.data.length >= MIN_ELIDE_DATA_CHARS) {
      return placeholder(src.data.length, src.media_type ?? src.mimeType);
    }
  }

  return null;
}

function placeholder(base64Length: number, mimeType: unknown): ElidedImage {
  return {
    type: "image",
    elided: true,
    mimeType: typeof mimeType === "string" ? mimeType : null,
    bytes: Math.floor((base64Length * 3) / 4),
  };
}

/**
 * A single string value inside a tool_use `input` longer than this is elided
 * from the transcript. 64 KB is far above any hand-written tool argument but
 * well below the multi-MB base64 blob a large inlined-image `Write` produces
 * — the payload that both bloats the transcript and, echoed on one
 * stdout line, tears down the sandbox log stream.
 */
const MAX_TOOL_INPUT_STRING_CHARS = 64 * 1024;

/**
 * Walk a tool_use `input` and replace any oversized string value with a compact
 * marker. Returns the same reference when nothing changed (idempotent; small
 * inputs pay only a shallow walk). Loss-free for the user for the same reason as
 * elideInlineImageData: `agent_messages` is the UI transcript, NOT the model's
 * resumed context (see file header), and the file itself is written to the
 * workspace regardless — the transcript never needs its full bytes.
 */
export function truncateLargeToolInput(input: unknown): unknown {
  if (typeof input === "string") {
    return input.length > MAX_TOOL_INPUT_STRING_CHARS
      ? `[elided ${input.length} chars — large tool input omitted from transcript]`
      : input;
  }
  if (Array.isArray(input)) {
    let changed = false;
    const mapped = input.map((item) => {
      const next = truncateLargeToolInput(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? mapped : input;
  }
  if (input && typeof input === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      const next = truncateLargeToolInput(value);
      if (next !== value) changed = true;
      out[key] = next;
    }
    return changed ? out : input;
  }
  return input;
}

/**
 * The NUL control character (code point zero). Built via fromCharCode so this
 * source file never embeds a raw NUL byte (which would make git treat it as
 * binary and break most editors).
 */
const NUL_CHAR = String.fromCharCode(0);

/**
 * Serialize a value for an `agent_messages.content` `::jsonb` bind, first making
 * every string legal for that cast: raw NUL (code point zero) is removed and an
 * unpaired UTF-16 surrogate becomes U+FFFD.
 *
 * WHY: Postgres `jsonb` forbids a NUL inside a text value (it raises "ERROR:
 * unsupported Unicode escape sequence ... cannot be converted to text"). When a
 * tool returns raw binary / PDF bytes (e.g. a file Read), the NUL lands in the
 * tool_result `output`; `JSON.stringify` emits it as a backslash-u-0000 escape
 * and the `::jsonb` cast then rejects the whole INSERT — which fails the
 * agent_message append, fails the turn, and kills the user's run mid-stream
 * (prod incident 2026-06-01).
 *
 * Stripping the NUL is loss-free: it is not text the user needs, and
 * `agent_messages` is the UI transcript only (see file header) — never the
 * model's resumed context. The strip runs inside the `JSON.stringify` replacer
 * so it applies to every string at every depth BEFORE escaping. (Removing the
 * escape from the already-serialized string instead would also corrupt
 * legitimate literal backslash-u-0000 text into invalid JSON, re-triggering the
 * same crash.)
 *
 * An unpaired UTF-16 surrogate is the same kind of write-killer with a different
 * code point. `JSON.stringify` escapes it faithfully (a lone backslash-u-d83d),
 * and Postgres refuses the cast with "invalid input syntax for type json —
 * Unicode low surrogate must follow a high surrogate", dropping the INSERT.
 * This guard is preventive: Production error tracking has never recorded one.
 * Decoding UTF-8 bytes can never produce a lone surrogate, so one only appears
 * when a string is cut by UTF-16 code unit: by a provider CLI that then writes
 * the half emoji as a JSON escape the adapter's `JSON.parse` revives, or by our
 * own code slicing text before it is stored. No such producer is known today.
 * `toWellFormed()` swaps each unpaired code unit for U+FFFD, as every decoder
 * does, and keeps whole emoji and the rest of the text.
 */
export function serializeJsonbContent(content: unknown): string {
  return JSON.stringify(content, (_key, value) => (typeof value === "string" ? sanitizeJsonbText(value) : value));
}

function sanitizeJsonbText(value: string): string {
  const withoutNul = value.includes(NUL_CHAR) ? value.split(NUL_CHAR).join("") : value;
  return withoutNul.toWellFormed();
}
