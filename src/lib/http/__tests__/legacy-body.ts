/**
 * Test helper: the error body as it was before problem+json. Removes the
 * standard fields the problem helper adds (and `message` when it only repeats
 * `error`), so an existing exact assertion still proves nothing else leaked.
 */
const STANDARD = ['type', 'title', 'status', 'detail', 'code', 'request_id'];

export function legacyBody(body: Record<string, unknown>): Record<string, unknown> {
  const out = { ...body };
  for (const k of STANDARD) delete out[k];
  if (out.message === out.error) delete out.message;
  return out;
}
