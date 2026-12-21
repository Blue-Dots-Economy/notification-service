import type { PoolClient, QueryConfig, QueryResultRow } from 'pg';
import type { Job } from 'src/types';
import redis from '../redis';
import { getPool } from '../db/client';
import { maintenanceIntervalMs } from '../db/maintenance';
import { describeDbError } from '../db/errors';
import { maskRecipients, scrubRecipientText } from './recipient';
import { recipientStrings } from './redact';
import { ATTEMPT_RANK } from './status';

export const SCRUB_BATCH_SIZE = 500;
/**
 * Set (no TTL) once a full pass finds nothing to change, at least one
 * maintenance interval after this process booted, so no pod on a build that
 * wrote full recipients can still be running. Every current writer masks at
 * write time, so a clean table stays clean. Deleting the key is safe: it only
 * forces one more pass.
 */
export const SCRUB_DONE_KEY = 'ns:recipient-scrub:done';
const SCRUB_QUERY_TIMEOUT_MS = 60_000;

/**
 * True when `payload.to` still holds a plain recipient: a string or number, as
 * itself or inside an array, or as a value of an object that is not a masked
 * recipient (`{email, phone}`). Lax mode unwraps one array level, so an object
 * inside an array and an array inside an object are covered. It matches
 * exactly what `maskRecipients` rewrites, so a masked row never matches again.
 */
const UNMASKED_TO = `jsonb_path_exists(payload, 'lax $.to ? (@.type() == "string" || @.type() == "number"
  || (@.type() == "object" && !exists(@.hash) && exists(@.* ? (@.type() == "string" || @.type() == "number"))))')`;

type Cursor = { createdAt: string; id: string };
const START: Cursor = { id: '00000000-0000-0000-0000-000000000000', createdAt: '-infinity' };
type Query = <R extends QueryResultRow>(text: string, values: unknown[]) => Promise<{ rows: R[] }>;

/**
 * Removes full recipients from delivery records written before they were
 * masked at write time, and from ended attempts whose stamp failed: masks
 * `notification_event.payload.to` (any event, open or not: sending reads the
 * Redis job, never the payload) and drops `delivery_attempt.job` once the
 * attempt is `sent` or later, scrubbing its error text with the recipients
 * that job held. Open attempts keep their job copy, which recovery re-sends.
 *
 * Runs at boot after recovery and on each partition maintenance tick, until
 * `SCRUB_DONE_KEY` is set. Keyset batches in primary-key order `(id,
 * created_at)`, so each batch reads the partitions' PK indexes in order and
 * stops at its LIMIT instead of scanning and sorting every row. Each batch is
 * its own transaction with `FOR UPDATE SKIP LOCKED`, so a row a live write
 * holds is left for the next run. Idempotent.
 */
export async function scrubEndedRecords(opts: {
  batchSize?: number;
  /** How long this process has been up when the pass starts. */
  sinceBootMs?: number;
  intervalMs?: number;
} = {}): Promise<{ events: number; attempts: number; skipped: boolean }> {
  if ((await redis.exists(SCRUB_DONE_KEY)) === 1) return { events: 0, attempts: 0, skipped: true };
  const batchSize = opts.batchSize ?? SCRUB_BATCH_SIZE;
  const sinceBootMs = opts.sinceBootMs ?? process.uptime() * 1000;
  const intervalMs = opts.intervalMs ?? maintenanceIntervalMs();
  const events = await inBatches(batchSize, maskEventBatch);
  const attempts = await inBatches(batchSize, dropJobBatch);
  if (events === 0 && attempts === 0 && sinceBootMs >= intervalMs) await redis.set(SCRUB_DONE_KEY, '1');
  return { events, attempts, skipped: false };
}

let running = false;

/**
 * Logs and swallows: a failed sweep never stops boot or the maintenance tick.
 * A run still going when the next is due is not overlapped.
 */
export async function scrubEndedRecordsSafely(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const { events, attempts } = await scrubEndedRecords();
    if (events + attempts > 0) console.log(`Recipient scrub: ${events} events masked, ${attempts} job copies dropped`);
  } catch (err) {
    console.error('Recipient scrub failed; the next maintenance run retries:', describeDbError(err));
  } finally {
    running = false;
  }
}

async function inBatches(
  batchSize: number,
  batch: (q: Query, cursor: Cursor, size: number) => Promise<{ seen: number; changed: number; last?: Cursor }>,
): Promise<number> {
  let cursor = START;
  let total = 0;
  for (;;) {
    const r = await inTransaction((q) => batch(q, cursor, batchSize));
    total += r.changed;
    if (r.seen < batchSize || !r.last) return total;
    cursor = r.last;
  }
}

async function maskEventBatch(q: Query, cursor: Cursor, size: number) {
  const { rows } = await q<{ id: string; created_at: string; recipient: unknown }>(
    `SELECT id, created_at::text AS created_at, payload->'to' AS recipient
       FROM notification_event
      WHERE (id, created_at) > ($1::uuid, $2::timestamptz) AND ${UNMASKED_TO}
      ORDER BY id, created_at
      LIMIT $3
      FOR UPDATE SKIP LOCKED`,
    [cursor.id, cursor.createdAt, size],
  );
  if (rows.length > 0) {
    await q(
      `UPDATE notification_event e
          SET payload = jsonb_set(e.payload, '{to}', v.masked_to::jsonb)
         FROM unnest($1::uuid[], $2::timestamptz[], $3::text[]) AS v(id, created_at, masked_to)
        WHERE e.id = v.id AND e.created_at = v.created_at`,
      [rows.map((r) => r.id), rows.map((r) => r.created_at), rows.map((r) => JSON.stringify(maskRecipients(r.recipient)))],
    );
  }
  return { seen: rows.length, changed: rows.length, last: lastOf(rows) };
}

async function dropJobBatch(q: Query, cursor: Cursor, size: number) {
  const { rows } = await q<{ id: string; created_at: string; job: Job; error: string | null }>(
    `SELECT id, created_at::text AS created_at, job, error
       FROM delivery_attempt
      WHERE (id, created_at) > ($1::uuid, $2::timestamptz) AND job IS NOT NULL AND status_rank >= $3
      ORDER BY id, created_at
      LIMIT $4
      FOR UPDATE SKIP LOCKED`,
    [cursor.id, cursor.createdAt, ATTEMPT_RANK.sent, size],
  );
  if (rows.length > 0) {
    await q(
      `UPDATE delivery_attempt a
          SET job = NULL, error = v.error
         FROM unnest($1::uuid[], $2::timestamptz[], $3::text[]) AS v(id, created_at, error)
        WHERE a.id = v.id AND a.created_at = v.created_at`,
      [
        rows.map((r) => r.id),
        rows.map((r) => r.created_at),
        rows.map((r) => (r.error === null ? null : scrubRecipientText(r.error, recipientStrings(r.job)))),
      ],
    );
  }
  return { seen: rows.length, changed: rows.length, last: lastOf(rows) };
}

function lastOf(rows: { id: string; created_at: string }[]): Cursor | undefined {
  const last = rows[rows.length - 1];
  return last ? { createdAt: last.created_at, id: last.id } : undefined;
}

async function inTransaction<T>(fn: (q: Query) => Promise<T>): Promise<T> {
  const client: PoolClient = await getPool().connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL statement_timeout = '60s'`);
    const result = await fn(<R extends QueryResultRow>(text: string, values: unknown[]) =>
      // node-postgres honours a per-query `query_timeout` (not in @types/pg); it
      // lifts the pool's 5s client-side bound to match the SET LOCAL.
      client.query<R>({ text, values, query_timeout: SCRUB_QUERY_TIMEOUT_MS } as QueryConfig));
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      // A connection that cannot roll back is in an unknown state: destroy it.
      broken = rollbackErr as Error;
    }
    throw err;
  } finally {
    client.release(broken);
  }
}
