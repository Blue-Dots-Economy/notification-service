/** Helpers shared by the SMS vendor adapters. */

/** Bare international digits (`918123456789`), never `+`: what Pinnacle and Muzztech expect. */
export function normalisePhone(to: string): string {
  return to.replace(/[^\d]/g, '');
}

// Only `EC1xxx` / `HTTP_nnn` become metric labels, else `OTHER`: vendor codes are
// unbounded and would grow a Redis hash with no TTL or break the scrape.
export function errorCodeLabel(code: string): string {
  return /^EC1\d{3}$/.test(code) || /^HTTP_\d{3}$/.test(code) ? code : 'OTHER';
}
