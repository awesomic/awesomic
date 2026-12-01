const TOOL_PREVIEW_BEARER_VALUE = /(^|[^A-Za-z0-9])Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const TOOL_PREVIEW_PEM_VALUE =
  /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----[\s\S]*?(?:-----END [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----|$)/g;
const TOOL_PREVIEW_SECRET_ASSIGNMENT =
  /((?:^|[^A-Za-z0-9])["']?(?:[A-Za-z0-9]+[_-])*(?:api[_-]?keys?|access[_-]?tokens?|auth[_-]?tokens?|authorization|client[_-]?secrets?|passwords?|passwds?|private[_-]?keys?|refresh[_-]?tokens?|secret(?:s|[_-]?access[_-]?keys?)?|tokens?)["']?\s*[:=]\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|((?:(?!__|\[REDACTED\b)[^\s,;}\]])+))/gi;

export function redactToolPreviewSecrets(value: string): { text: string; redacted: boolean } {
  const text = value
    .replace(TOOL_PREVIEW_PEM_VALUE, "[REDACTED PEM]")
    .replace(TOOL_PREVIEW_BEARER_VALUE, "$1[REDACTED BEARER TOKEN]")
    .replace(
      TOOL_PREVIEW_SECRET_ASSIGNMENT,
      (_match, prefix: string, doubleQuoted: string | undefined, singleQuoted: string | undefined) => {
        const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
        return `${prefix}${quote}[REDACTED]${quote}`;
      },
    );
  return { text, redacted: text !== value };
}
