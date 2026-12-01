/**
 * Snapshot redaction. agent-browser masks password values but prints one-time
 * codes and card numbers as typed (spike 2), so before a snapshot or read
 * leaves the host, the values of sensitive fields on the page are replaced.
 * The host reads those fields itself (in an isolated world), then strips them
 * from the text by accessible name and by value.
 */

export const REDACTED = "[redacted]";

/** `autocomplete` tokens whose values never leave the host. */
export const SENSITIVE_AUTOCOMPLETE = [
  "one-time-code",
  "cc-number",
  "cc-csc",
  "cc-exp",
  "cc-exp-month",
  "cc-exp-year",
  "current-password",
  "new-password",
] as const;

export interface SensitiveField {
  /** Accessible-name candidates: aria-label, label text, placeholder, title, name. */
  names: string[];
  value: string;
}

/** Values shorter than this are redacted only on their own field's line. */
const MIN_GLOBAL_VALUE = 4;
const FIELD_LINE_RE = /^(\s*-\s+(?:textbox|searchbox|combobox|spinbutton)\s+"((?:[^"\\]|\\.)*)"[^\n]*?:\s)(.*)$/;

function normalizeName(name: string): string {
  return name.replace(/\s+/g, " ").trim().toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactSnapshot(text: string, fields: readonly SensitiveField[]): string {
  const live = fields.filter((field) => field.value.length > 0);
  if (live.length === 0) return text;
  const names = new Set(live.flatMap((field) => field.names.map(normalizeName)).filter(Boolean));
  const values = new Set(live.map((field) => field.value));
  const lines = text.split("\n").map((line) => {
    const match = FIELD_LINE_RE.exec(line);
    if (!match?.[1] || match[3] === undefined) return line;
    const name = normalizeName((match[2] ?? "").replace(/\\"/g, '"'));
    if (values.has(match[3]) || names.has(name)) return `${match[1]}${REDACTED}`;
    return line;
  });
  let out = lines.join("\n");
  const globalValues = [...values]
    .filter((value) => value.length >= MIN_GLOBAL_VALUE)
    .sort((a, b) => b.length - a.length);
  for (const value of globalValues) out = out.replace(new RegExp(escapeRegExp(value), "g"), REDACTED);
  return out;
}

/**
 * Runs in the page (isolated world) and returns the sensitive fields of the
 * document, its same-origin frames and open shadow roots. Cross-origin frames
 * are out of its reach; `collectSensitiveFields` runs it in each of them too.
 */
export const SENSITIVE_FIELDS_SCRIPT = `(() => {
  const tokens = ${JSON.stringify(SENSITIVE_AUTOCOMPLETE)};
  const out = [];
  const text = (node) => (node && node.textContent ? node.textContent : "").replace(/\\s+/g, " ").trim();
  const visit = (root, depth) => {
    if (!root || depth > 4 || out.length >= 200) return;
    for (const el of root.querySelectorAll("input, textarea")) {
      const type = (el.getAttribute("type") || "").toLowerCase();
      const auto = (el.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/);
      if (type !== "password" && !auto.some((t) => tokens.includes(t))) continue;
      const names = [];
      const push = (v) => { if (typeof v === "string" && v.trim()) names.push(v.trim().slice(0, 200)); };
      push(el.getAttribute("aria-label"));
      const by = el.getAttribute("aria-labelledby");
      if (by) push(by.split(/\\s+/).map((id) => text(el.ownerDocument.getElementById(id))).join(" "));
      if (el.labels) for (const label of el.labels) push(text(label));
      push(el.getAttribute("placeholder"));
      push(el.getAttribute("title"));
      push(el.getAttribute("name"));
      out.push({ names, value: String(el.value || "").slice(0, 256) });
    }
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot) visit(el.shadowRoot, depth + 1);
    for (const frame of root.querySelectorAll("iframe, frame")) {
      let doc = null;
      try { doc = frame.contentDocument; } catch (_) { doc = null; }
      if (doc) visit(doc, depth + 1);
    }
  };
  visit(document, 0);
  return out;
})()`;

/** Validates what the page script returned; anything else counts as no fields. */
export function parseSensitiveFields(value: unknown): SensitiveField[] {
  if (!Array.isArray(value)) return [];
  const fields: SensitiveField[] = [];
  for (const item of value.slice(0, 200)) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as { names?: unknown; value?: unknown };
    if (typeof record.value !== "string") continue;
    const names = Array.isArray(record.names) ? record.names.filter((n): n is string => typeof n === "string") : [];
    fields.push({ names, value: record.value });
  }
  return fields;
}
