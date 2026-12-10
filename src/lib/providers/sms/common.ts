/** Helpers shared by the SMS vendor adapters. */

/** Bare international digits (`918123456789`), never `+`: what Pinnacle and Muzztech expect. */
export function normalisePhone(to: string): string {
  return to.replace(/[^\d]/g, '');
}

/**
 * Only `EC1xxx` and `HTTP_nnn` become metric labels; anything else collapses to
 * `OTHER`. The code comes from a vendor response: unbounded, it would grow a
 * Redis hash with no TTL and could break the scrape document.
 */
export function errorCodeLabel(code: string): string {
  return /^EC1\d{3}$/.test(code) || /^HTTP_\d{3}$/.test(code) ? code : 'OTHER';
}
