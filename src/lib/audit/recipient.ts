import { createHmac } from 'node:crypto';
import { maskEmail } from '../mask';

/**
 * Delivery records keep a recipient only as a keyed hash plus a short display
 * form. The hash lets support find every send to one address without the
 * address being stored; the key (`NS_RECIPIENT_HASH_KEY`) is never logged.
 */
export type MaskedRecipient = { hash: string; last4: string } | { hash: string; masked: string };

const HASH_PREFIX = 'hmac-sha256:';
const MIN_KEY_LENGTH = 32;

/** `NS_RECIPIENT_HASH_KEY`: required, at least 32 characters. Errors never echo the value. */
export function recipientHashKey(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.NS_RECIPIENT_HASH_KEY;
  if (raw === undefined || raw === '') throw new Error('NS_RECIPIENT_HASH_KEY is required');
  if (raw.length < MIN_KEY_LENGTH) {
    throw new Error(`NS_RECIPIENT_HASH_KEY must be at least ${MIN_KEY_LENGTH} characters`);
  }
  return raw;
}

let cachedKey: string | undefined;

function key(): string {
  cachedKey ??= recipientHashKey();
  return cachedKey;
}

/** Test seam: use this key instead of the environment; `undefined` re-reads the environment. */
export function setRecipientHashKeyForTests(k: string | undefined): void {
  cachedKey = k;
}

const isEmail = (value: string) => value.includes('@');

function normalise(value: string): string {
  const v = value.trim();
  return isEmail(v) ? v.toLowerCase() : v.replace(/[^+\d]/g, '');
}

function displayForm(normalised: string): string {
  if (isEmail(normalised)) return maskEmail(normalised);
  const digits = normalised.replace(/\D/g, '');
  return digits.length >= 4 ? `***${digits.slice(-4)}` : '***';
}

export function maskRecipient(value: string): MaskedRecipient {
  const n = normalise(value);
  const hash = HASH_PREFIX + createHmac('sha256', key()).update(n).digest('hex');
  return isEmail(n) ? { hash, masked: displayForm(n) } : { hash, last4: displayForm(n) };
}

export function isMaskedRecipient(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.hash === 'string' &&
    o.hash.startsWith(HASH_PREFIX) &&
    (typeof o.last4 === 'string' || typeof o.masked === 'string')
  );
}

function maskOne(v: unknown): unknown {
  if (typeof v === 'string') return maskRecipient(v);
  if (typeof v === 'number') return maskRecipient(String(v));
  return v;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** An object's string/number values, and those inside an array value, are masked. */
function maskObject(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(o).map(([k, v]) => [k, Array.isArray(v) ? v.map(maskOne) : maskOne(v)]),
  );
}

/**
 * Masks an event payload's `to` keeping its outer shape: v1 `{email?, phone?}`
 * maps each value, a legacy string becomes one masked object, an array maps
 * each element. Already-masked values pass through unchanged, so running this
 * twice never hashes a hash. What it rewrites is exactly what the sweep's
 * `UNMASKED_TO` selects (`scrub.ts`): change the two together.
 */
export function maskRecipients(to: unknown): unknown {
  if (to === null || to === undefined) return to;
  if (isMaskedRecipient(to)) return to;
  if (Array.isArray(to)) {
    return to.map((v) => (isMaskedRecipient(v) ? v : isPlainObject(v) ? maskObject(v) : maskOne(v)));
  }
  if (isPlainObject(to)) return maskObject(to);
  return maskOne(to);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Replaces every recipient in `text` (a provider error, say) with its display
 * form. A phone also matches without its `+`, as vendors often echo it.
 */
export function scrubRecipientText(text: string, recipients: string[]): string {
  const variants = new Map<string, string>();
  for (const r of recipients) {
    if (typeof r !== 'string' || r.trim() === '') continue;
    const n = normalise(r);
    const display = displayForm(n);
    // Short fragments are skipped: they would match unrelated text.
    for (const v of isEmail(n) ? [r.trim(), n] : [r.trim(), n, n.replace(/\D/g, '')]) {
      if (v.length >= 6) variants.set(v, display);
    }
  }
  // Longest first, so `+91…` is replaced whole before its bare digits are tried.
  let out = text;
  for (const [v, display] of [...variants].sort((a, b) => b[0].length - a[0].length)) {
    out = out.replace(new RegExp(escapeRegExp(v), 'gi'), display);
  }
  return out;
}
