/**
 * Padded standard base64 (RFC 4648 §4): only the base64 alphabet, at most two
 * trailing `=`, and a length that is a multiple of four.
 *
 * One flat character class, never a repeated group: Bun's regex engine returns
 * false — without throwing — for `^(?:[A-Za-z0-9+/]{4})*…$` once the input
 * passes 8,257,528 characters, which a 2048x2048 PNG does. This check has no
 * size limit. It does not prove canonical encoding; callers that need it
 * compare a decode-encode round trip.
 */
export function isPaddedBase64(value: string): boolean {
  return value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}
