/**
 * SMS text helpers shared by template rendering/validation and the Pinnacle
 * adapter: message type detection and the per-type length ceiling.
 */

/**
 * Pinnacle's `messagetype`: `TXT` for Latin-1 text, `UNI` for anything else.
 * A wrong type garbles the message on the handset rather than failing the send,
 * and deployments carry Hindi copy, so it is detected from the text.
 *
 * Uses `\u` escapes, not literal characters: a raw high byte would make git
 * treat the file as binary and hide it from diffs.
 */
export function messageType(text: string): 'TXT' | 'UNI' {
  // eslint-disable-next-line no-control-regex
  return /[^\u0000-\u00ff]/.test(text) ? 'UNI' : 'TXT';
}

/** Per-message character ceiling Pinnacle documents, by message type. */
export const MAX_LENGTH: Record<'TXT' | 'UNI', number> = { TXT: 2000, UNI: 750 };
